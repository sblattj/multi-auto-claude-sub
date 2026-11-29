/**
 * newTab against a mock CDP endpoint that models Vivaldi's early-attach wedge:
 * a tab that anything attaches to (flat session or per-tab WebSocket) before its
 * first Target.targetInfoChanged never answers a page command again. The old
 * /json/new + immediate WebSocket path hung at Emulation.setFocusEmulationEnabled
 * here exactly as it did live; the settle-then-attach path must answer.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { CdpConnection } from "../src/cdp/connection.js";

const BASE = "http://mock-cdp";
const SETTLE_MS = 40;

interface MockTarget {
  settled: boolean;
  wedged: boolean;
  closed: boolean;
}

class MockBrowser {
  targets = new Map<string, MockTarget>();
  sessions = new Map<string, string>(); // sessionId -> targetId
  sockets = new Set<FakeWS>();
  methods: string[] = [];
  eventBeforeResponse = false;
  failCloseTarget = false;
  httpCloses: string[] = [];
  private n = 0;

  create(): string {
    const id = `T${++this.n}`;
    this.targets.set(id, { settled: false, wedged: false, closed: false });
    return id;
  }

  settle(id: string): void {
    const t = this.targets.get(id);
    if (!t || t.closed) return;
    t.settled = true;
    for (const ws of this.sockets) {
      if (ws.url.includes("/devtools/browser/")) ws.emit({ method: "Target.targetInfoChanged", params: { targetInfo: { targetId: id } } });
    }
  }

  attach(id: string): void {
    const t = this.targets.get(id);
    if (t && !t.settled) t.wedged = true;
  }
}

let browser: MockBrowser;

class FakeWS {
  onopen: (() => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  private readonly pageId: string | null;

  constructor(readonly url: string) {
    browser.sockets.add(this);
    const m = /\/devtools\/page\/(\w+)/.exec(url);
    this.pageId = m ? m[1]! : null;
    if (this.pageId) browser.attach(this.pageId);
    setTimeout(() => this.onopen?.(), 0);
  }

  emit(msg: unknown): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  close(): void {
    browser.sockets.delete(this);
  }

  send(raw: string): void {
    const { id, method, params, sessionId } = JSON.parse(raw) as {
      id: number;
      method: string;
      params: Record<string, unknown>;
      sessionId?: string;
    };
    browser.methods.push(method);
    const reply = (result: unknown): void => void setTimeout(() => this.emit({ id, result }), 0);
    const targetId = this.pageId ?? (sessionId ? browser.sessions.get(sessionId) : undefined);
    if (!method.startsWith("Target.")) {
      const t = targetId ? browser.targets.get(targetId) : undefined;
      if (!t || t.wedged || t.closed) return; // a wedged renderer never answers
      return reply({});
    }
    switch (method) {
      case "Target.setDiscoverTargets":
        return reply({});
      case "Target.createTarget": {
        const tid = browser.create();
        if (browser.eventBeforeResponse) {
          browser.settle(tid);
          return reply({ targetId: tid });
        }
        setTimeout(() => browser.settle(tid), SETTLE_MS);
        return reply({ targetId: tid });
      }
      case "Target.attachToTarget": {
        const tid = String(params.targetId);
        browser.attach(tid);
        const sid = `S-${tid}`;
        browser.sessions.set(sid, tid);
        return reply({ sessionId: sid });
      }
      case "Target.closeTarget": {
        if (browser.failCloseTarget) return void setTimeout(() => this.emit({ id, error: { message: "boom" } }), 0);
        const t = browser.targets.get(String(params.targetId));
        if (t) t.closed = true;
        return reply({ success: true });
      }
      default:
        return reply({});
    }
  }
}

const realWS = globalThis.WebSocket;
const realFetch = globalThis.fetch;
const realTimeout = process.env.CDP_TIMEOUT_MS;

beforeEach(() => {
  browser = new MockBrowser();
  process.env.CDP_TIMEOUT_MS = "400";
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWS;
  globalThis.fetch = (async (input: string | URL) => {
    const u = new URL(String(input));
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (u.pathname === "/json/version") return json({ webSocketDebuggerUrl: "ws://mock-cdp/devtools/browser/B" });
    if (u.pathname === "/json/new") {
      const id = browser.create();
      setTimeout(() => browser.settle(id), SETTLE_MS);
      return json({ id, webSocketDebuggerUrl: `ws://mock-cdp/devtools/page/${id}` });
    }
    if (u.pathname.startsWith("/json/close/")) {
      const id = decodeURIComponent(u.pathname.slice("/json/close/".length));
      browser.httpCloses.push(id);
      const t = browser.targets.get(id);
      if (t) t.closed = true;
      return new Response("Target is closing", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
});

afterEach(() => {
  (globalThis as { WebSocket: unknown }).WebSocket = realWS;
  globalThis.fetch = realFetch;
  if (realTimeout === undefined) delete process.env.CDP_TIMEOUT_MS;
  else process.env.CDP_TIMEOUT_MS = realTimeout;
});

test("newTab: focus emulation answers on the new tab (no early-attach wedge)", async () => {
  const conn = await CdpConnection.open(BASE);
  try {
    const { targetId } = await conn.newTab("https://claude.com/cai/oauth/authorize?x=1");
    assert.equal(browser.targets.get(targetId)?.wedged, false, "tab was attached before it settled");
    await conn.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await conn.closeTab(targetId);
    assert.equal(browser.targets.get(targetId)?.closed, true, "tab not closed");
  } finally {
    conn.close();
  }
});

test("newTab: a targetInfoChanged that beats the createTarget response still counts", async () => {
  browser.eventBeforeResponse = true;
  const conn = await CdpConnection.open(BASE);
  try {
    const t0 = Date.now();
    const { targetId } = await (conn as unknown as {
      newTab(url: string, settleMs?: number): Promise<{ targetId: string }>;
    }).newTab("about:blank", 5000);
    assert.ok(Date.now() - t0 < 1000, `waited ${Date.now() - t0}ms for an event that already arrived`);
    await conn.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await conn.closeTab(targetId);
  } finally {
    conn.close();
  }
});

test("closeTab: falls back to /json/close when Target.closeTarget fails", async () => {
  const conn = await CdpConnection.open(BASE);
  try {
    const { targetId } = await conn.newTab("about:blank");
    browser.failCloseTarget = true;
    await conn.closeTab(targetId);
    assert.deepEqual(browser.httpCloses, [targetId]);
    assert.equal(browser.targets.get(targetId)?.closed, true);
  } finally {
    conn.close();
  }
});
