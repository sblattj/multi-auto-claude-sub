/** Shared scripted-connection stubs for cdp tests (never touches a network). */
import type { CdpSender } from "../src/cdp/connection.js";
import type { CallbackHandle } from "../src/cdp/agent.js";

export interface ScriptedOpts {
  /** queue of Runtime.evaluate return VALUES (consumed in order) */
  script?: unknown[];
  /** when the queue empties, keep returning the last value */
  repeatLast?: boolean;
  /** reject any send whose method matches */
  throwOn?: Record<string, Error>;
  onSend?: (method: string, params: Record<string, unknown>) => void;
  /** answer to Network.getCookies (default: no cookies). Use throwOn to make it fail. */
  cookies?: Array<{ name: string; value: string; domain?: string }>;
}

export class ScriptedConn implements CdpSender {
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly evals: string[] = [];
  private readonly script: unknown[];
  private last: unknown;

  constructor(private readonly opts: ScriptedOpts = {}) {
    this.script = [...(opts.script ?? [])];
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ method, params });
    this.opts.onSend?.(method, params);
    const boom = this.opts.throwOn?.[method];
    if (boom) return Promise.reject(boom);
    if (method === "Runtime.evaluate") {
      this.evals.push(String(params.expression));
      const next = this.script.length > 0 ? this.script.shift() : this.opts.repeatLast ? this.last : undefined;
      this.last = next;
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve({ result: { value: next } } as T);
    }
    if (method === "Network.getCookies") return Promise.resolve({ cookies: this.opts.cookies ?? [] } as T);
    return Promise.resolve({} as T);
  }

  sendsOf(method: string): Array<Record<string, unknown>> {
    return this.calls.filter((c) => c.method === method).map((c) => c.params);
  }

  focusToggles(): Array<boolean | undefined> {
    return this.sendsOf("Emulation.setFocusEmulationEnabled").map((p) => p.enabled as boolean);
  }
}

export class ScriptedAgentConn extends ScriptedConn {
  readonly newTabs: string[] = [];
  readonly closedTabs: string[] = [];
  /** every useTab call, in order */
  readonly usedTabs: string[] = [];
  /** the tab page commands currently go to (newTab switches, like CdpConnection) */
  active: string | null = null;
  /** which tab each Runtime.evaluate went to */
  readonly evalTabs: string[] = [];
  private readonly side: unknown[];
  private sideLast: unknown;

  /** `side`: Runtime.evaluate values for any tab after the first (the magic-link tab); repeats its last value */
  constructor(opts: ScriptedOpts & { side?: unknown[] } = {}) {
    super(opts);
    this.side = [...(opts.side ?? [])];
  }

  override send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (method === "Runtime.evaluate") this.evalTabs.push(this.active ?? "");
    if (method === "Runtime.evaluate" && this.active !== null && this.active !== "T1") {
      this.calls.push({ method, params });
      this.evals.push(String(params.expression));
      const next = this.side.length > 0 ? this.side.shift() : this.sideLast;
      this.sideLast = next;
      return Promise.resolve({ result: { value: next } } as T);
    }
    return super.send<T>(method, params);
  }

  async newTab(url: string): Promise<{ targetId: string }> {
    this.newTabs.push(url);
    this.tabContexts.push(this.ctx);
    const targetId = `T${this.newTabs.length}`;
    this.active = targetId;
    return { targetId };
  }

  async closeTab(targetId: string): Promise<void> {
    this.closedTabs.push(targetId);
    if (this.active === targetId) this.active = null;
  }

  useTab(targetId: string): void {
    this.usedTabs.push(targetId);
    this.active = targetId;
  }

  /** isolate() / disposeIsolation() calls, in order ("isolate" | "dispose") */
  readonly isolation: string[] = [];
  /** the context each newTab opened in (null = profile) */
  readonly tabContexts: (string | null)[] = [];
  isolateError: Error | null = null;
  private ctx: string | null = null;

  async isolate(): Promise<void> {
    this.isolation.push("isolate");
    if (this.isolateError) throw this.isolateError;
    this.ctx = "CTX1";
  }

  async disposeIsolation(): Promise<void> {
    this.isolation.push("dispose");
    this.ctx = null;
  }

  close(): void {
    /* noop */
  }
}

export function deferredCallback(): {
  handle: CallbackHandle;
  resolve: (v: { code: string; state: string }) => void;
  isClosed: () => boolean;
} {
  let resolve!: (v: { code: string; state: string }) => void;
  let closed = false;
  const done = new Promise<{ code: string; state: string }>((r) => {
    resolve = r;
  });
  return { handle: { done, close: () => (closed = true) }, resolve, isClosed: () => closed };
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
