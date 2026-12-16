/**
 * Minimal zero-dependency CDP client for the macsub login agent (SPEC §6).
 * Adapted from sblattj/cdp-toolkit (src/client.ts + src/tools/focus-emulation.ts):
 * id-correlated JSON commands over Node's global WebSocket (Node ≥22) with
 * per-command timeouts so a wedged renderer can never hang the agent. Tabs are
 * opened with Target.createTarget and driven over a flat attach session on the
 * browser socket. Differences from the reference: no lease machinery and a
 * minimal event hook (macsub only drives a tab it created, using
 * Runtime/Input/Emulation), plus multi-port discovery.
 * Reference implementation: https://github.com/sblattj/cdp-toolkit
 */

const DEFAULT_TIMEOUT_MS = 15_000;

/** Probe order from SPEC §6 - never assume 9222 silently. */
const PROBE_PORTS = [9222, 9223, 9224] as const;

export class CdpError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "CdpError";
  }
}

/** Anything that can send CDP commands - CdpConnection or a test stub. */
export interface CdpSender {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
}

async function fetchJson<T>(base: string, path: string, timeoutMs: number): Promise<T> {
  const res = await fetch(base + path, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new CdpError(`${base}${path} -> HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** The CDP browser's app name from $CDP_BROWSER_APP (e.g. Vivaldi, Helium), or null when unset. */
export function cdpBrowserApp(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env.CDP_BROWSER_APP?.trim();
  return v ? v : null;
}

/** "CDP browser (Vivaldi)" when $CDP_BROWSER_APP names one, else "CDP browser". Never "Chrome". */
export function cdpBrowserLabel(env: NodeJS.ProcessEnv = process.env): string {
  const app = cdpBrowserApp(env);
  return app ? `CDP browser (${app})` : "CDP browser";
}

/** Why discovery found nothing, naming the browser and whether $CDP_BASE was set. */
export function describeNoEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.CDP_BASE?.trim().replace(/\/+$/, "");
  const probed = PROBE_PORTS.join(",");
  return `no ${cdpBrowserLabel(env)} DevTools endpoint (CDP_BASE ${base ? `${base} not answering` : "unset"}; probed 127.0.0.1:${probed})`;
}

/** How to start the CDP browser with a debug port, for doctor's not-found warning. */
export function startBrowserHint(env: NodeJS.ProcessEnv = process.env): string {
  const app = cdpBrowserApp(env);
  return app
    ? `start ${app} with --remote-debugging-port`
    : "start a Chromium-based browser (set $CDP_BROWSER_APP to name it) with --remote-debugging-port";
}

/** $CDP_BASE when it answers /json/version, else first probing port that does; null if none. */
export async function discoverBase(): Promise<string | null> {
  const candidates: string[] = [];
  if (process.env.CDP_BASE) candidates.push(process.env.CDP_BASE.replace(/\/+$/, ""));
  for (const port of PROBE_PORTS) candidates.push(`http://127.0.0.1:${port}`);
  for (const base of candidates) {
    try {
      await fetchJson(base, "/json/version", 1500);
      return base;
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

interface CdpResponse {
  result?: unknown;
  error?: { message: string; code?: number; data?: unknown };
}

interface Pending {
  resolve: (r: CdpResponse) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Upper bound on waiting for a new tab to settle before attaching (see newTab). */
export const NEW_TARGET_SETTLE_MS = 2000;

type EventHandler = (params: Record<string, unknown>, sessionId?: string) => void;

/**
 * One connection to a Chromium browser's debug endpoint: a single browser-level WebSocket.
 * Tabs we open are reached through a flat `Target.attachToTarget` session on
 * that socket (every message carries its sessionId). `send` routes page
 * commands (Runtime/Input/Emulation/Page) to the active session set by newTab,
 * so they land in OUR tab, never a pre-existing one; `Target.*` commands always
 * go to the browser itself.
 */
export class CdpConnection implements CdpSender {
  /** the isolated browser context new tabs open in (isolate()), or null for the profile */
  private contextId: string | null = null;
  private browserWs?: WebSocket;
  private readonly sessions = new Map<string, string>(); // targetId -> sessionId
  private activeSessionId: string | null = null;
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<EventHandler>>();
  private closed = false;
  private readonly timeoutMs: number;

  private constructor(readonly base: string, timeoutMs: number) {
    this.timeoutMs = timeoutMs;
  }

  /** Validate the base via /json/version and connect the browser-level WebSocket. */
  static async open(base: string): Promise<CdpConnection> {
    const norm = base.replace(/\/+$/, "");
    const ver = await fetchJson<{ webSocketDebuggerUrl?: string }>(norm, "/json/version", 5000);
    if (!ver.webSocketDebuggerUrl) {
      throw new CdpError(`${norm}: /json/version returned no webSocketDebuggerUrl`);
    }
    const conn = new CdpConnection(norm, Number(process.env.CDP_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS));
    conn.browserWs = await conn.connectSocket(ver.webSocketDebuggerUrl, "browser");
    return conn;
  }

  private connectSocket(url: string, label: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(
        () => reject(new CdpError(`connect timeout (${label}): ${url}`)),
        this.timeoutMs,
      );
      ws.onopen = () => {
        clearTimeout(timer);
        resolve(ws);
      };
      ws.onerror = (ev) => {
        clearTimeout(timer);
        const msg = (ev as { message?: string }).message ?? "websocket error";
        this.failAll(new CdpError(msg));
        reject(new CdpError(msg));
      };
      ws.onclose = () => this.failAll(new CdpError("connection closed"));
      ws.onmessage = (ev) => this.onMessage(String(ev.data));
    });
  }

  private onMessage(raw: string): void {
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string } & CdpResponse;
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.id !== "number") {
      if (msg.method) for (const h of this.listeners.get(msg.method) ?? []) h(msg.params ?? {}, msg.sessionId);
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(msg.id);
    if (msg.error) {
      p.reject(new CdpError(`command #${msg.id}: ${msg.error.message}`, msg.error.code, msg.error.data));
    } else {
      p.resolve({ result: msg.result });
    }
  }

  private failAll(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  /** Subscribe to a CDP event; returns the unsubscribe function. */
  on(method: string, handler: EventHandler): () => void {
    let set = this.listeners.get(method);
    if (!set) this.listeners.set(method, (set = new Set()));
    set.add(handler);
    return () => void set.delete(handler);
  }

  /** Send a CDP command and await its result. Rejects on CDP error or timeout. */
  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const sessionId = method.startsWith("Target.") ? undefined : (this.activeSessionId ?? undefined);
    return this.sendOn<T>(method, params, sessionId);
  }

  private sendOn<T>(method: string, params: Record<string, unknown>, sessionId: string | undefined): Promise<T> {
    if (this.closed) return Promise.reject(new CdpError("connection not open"));
    const ws = this.browserWs;
    if (!ws) return Promise.reject(new CdpError("connection not open"));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError(`'${method}' timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, {
        resolve: (r) => {
          if (r.error) reject(new CdpError(`${method}: ${r.error.message}`, r.error.code, r.error.data));
          else resolve((r.result ?? {}) as T);
        },
        reject,
        timer,
      });
      try {
        ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new CdpError(`send failed (${method}): ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  }

  /**
   * Open our OWN background tab at `url` and make it the active route for send().
   * Never touches pre-existing tabs.
   *
   * Vivaldi wedges a tab that anything attaches to in the first milliseconds
   * after it is created: its renderer never answers again, so the login agent's
   * first command (Emulation.setFocusEmulationEnabled) timed out. That hit the
   * old /json/new + immediate per-tab WebSocket path every time, and a
   * Target.createTarget + immediate attach wedges the same way; attaching after
   * the tab's first Target.targetInfoChanged works. So, following
   * cdp-toolkit's createSettledTarget (src/cdp/driver.ts, sblattj/cdp-toolkit
   * 16bfd59): listen for targetInfoChanged BEFORE creating (the event can beat
   * the command's response), Target.createTarget {background:true}, wait for
   * that event capped at NEW_TARGET_SETTLE_MS, then Target.attachToTarget
   * {flatten:true}.
   */
  async newTab(url: string, settleMs = NEW_TARGET_SETTLE_MS): Promise<{ targetId: string; sessionId: string }> {
    const changed = new Set<string>();
    let id = "";
    let wake: (() => void) | undefined;
    const off = this.on("Target.targetInfoChanged", (params) => {
      const t = (params as { targetInfo?: { targetId?: string } }).targetInfo?.targetId;
      if (!t) return;
      changed.add(t);
      if (t === id) wake?.();
    });
    try {
      await this.sendOn("Target.setDiscoverTargets", { discover: true }, undefined).catch(() => undefined);
      const { targetId } = await this.sendOn<{ targetId?: string }>(
        "Target.createTarget",
        { url, background: true, ...(this.contextId !== null ? { browserContextId: this.contextId } : {}) },
        undefined,
      );
      if (!targetId) throw new CdpError("Target.createTarget returned no targetId");
      id = targetId;
      if (!changed.has(targetId)) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, settleMs);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      let sessionId: string | undefined;
      try {
        ({ sessionId } = await this.sendOn<{ sessionId?: string }>(
          "Target.attachToTarget",
          { targetId, flatten: true },
          undefined,
        ));
        if (!sessionId) throw new CdpError("Target.attachToTarget returned no sessionId");
      } catch (e) {
        await this.closeTarget(targetId).catch(() => {});
        throw e;
      }
      this.sessions.set(targetId, sessionId);
      this.activeSessionId = sessionId;
      return { targetId, sessionId };
    } finally {
      off();
    }
  }

  /**
   * Open every later tab in a fresh, cookie-less browser context (an incognito-like
   * Target.createBrowserContext): the profile's cookies are neither read nor
   * changed. disposeOnDetach makes the browser drop it if this connection dies.
   */
  async isolate(): Promise<void> {
    if (this.contextId !== null) return;
    const { browserContextId } = await this.sendOn<{ browserContextId?: string }>(
      "Target.createBrowserContext",
      { disposeOnDetach: true },
      undefined,
    );
    if (!browserContextId) throw new CdpError("Target.createBrowserContext returned no browserContextId");
    this.contextId = browserContextId;
  }

  /** Dispose the isolated context (closing its tabs and cookies). No-op without one. */
  async disposeIsolation(): Promise<void> {
    const id = this.contextId;
    if (id === null) return;
    this.contextId = null;
    await this.sendOn("Target.disposeBrowserContext", { browserContextId: id }, undefined);
  }

  /**
   * Route page commands to a tab this connection opened (newTab makes the newest
   * tab active; the login agent switches back after a side tab). Unknown ids throw.
   */
  useTab(targetId: string): void {
    const sessionId = this.sessions.get(targetId);
    if (!sessionId) throw new CdpError(`no session for tab ${targetId}`);
    this.activeSessionId = sessionId;
  }

  /** Target.closeTarget, falling back to HTTP /json/close when the command fails. */
  private async closeTarget(targetId: string): Promise<void> {
    try {
      const r = await this.sendOn<{ success?: boolean }>("Target.closeTarget", { targetId }, undefined);
      if (r.success !== false) return;
    } catch {
      /* fall through to the HTTP endpoint */
    }
    const res = await fetch(`${this.base}/json/close/${encodeURIComponent(targetId)}`, {
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new CdpError(`/json/close/${targetId} -> HTTP ${res.status}`);
  }

  /** Drop the tab's session, then close the tab itself. */
  async closeTab(targetId: string): Promise<void> {
    const sessionId = this.sessions.get(targetId);
    this.sessions.delete(targetId);
    if (sessionId && this.activeSessionId === sessionId) this.activeSessionId = null;
    await this.closeTarget(targetId);
  }

  close(): void {
    this.closed = true;
    this.failAll(new CdpError("closed by caller"));
    try {
      this.browserWs?.close();
    } catch {
      /* best effort */
    }
    this.sessions.clear();
    this.listeners.clear();
  }
}

/**
 * Evaluate a self-contained expression in the active page (returnByValue:true)
 * and return its JSON value. Throws CdpError if the page threw.
 */
export async function evalInPage(ws: CdpSender, expression: string): Promise<unknown> {
  const res = await ws.send<{
    result?: { value?: unknown };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>("Runtime.evaluate", { expression, returnByValue: true });
  const ex = res.exceptionDetails;
  if (ex) {
    throw new CdpError(`Runtime.evaluate threw: ${ex.exception?.description ?? ex.text ?? "unknown page error"}`);
  }
  return res.result?.value;
}
