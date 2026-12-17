import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoBest } from "../src/auto.js";
import type { FetchImpl } from "../src/oauth/client.js";
import type { TokenRefresher } from "../src/oauth/health.js";
import type { swap } from "../src/swap/swap.js";
import {
  DEFAULT_LIVE_POLICY,
  moveKey,
  offReason,
  readWatchConfig,
  renderPlist,
  scanLiveSessions,
  sessionGate,
  updateWatchConfig,
  watchGate,
  watchStart,
  watchStatus,
  watchStop,
  watchTick,
  WATCH_LABEL,
  type Launchctl,
} from "../src/watch.js";
import type { AccountRecord, ActiveState, ClaudeAiOauth, CredentialBlob, OauthAccount, Vault } from "../src/types.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();

function oauth(tag: string, expiresAt: number): ClaudeAiOauth {
  return {
    accessToken: `sk-ant-fake-access-${tag}`,
    refreshToken: `sk-ant-fake-refresh-${tag}`,
    expiresAt,
    refreshTokenExpiresAt: NOW + 100 * HOUR,
  };
}
const acc = (email: string): OauthAccount => ({ emailAddress: email, accountUuid: `u-${email}`, organizationUuid: `o-${email}` });
function rec(name: string, expiresAt = NOW + HOUR): AccountRecord {
  return { name, credential: { claudeAiOauth: oauth(name, expiresAt) }, oauthAccount: acc(`${name}@example.com`), savedAt: 1 };
}

class FakeVault implements Vault {
  records = new Map<string, AccountRecord>();
  constructor(recs: AccountRecord[], public active: string | null) {
    for (const r of recs) this.records.set(r.name, r);
  }
  async list() {
    return [...this.records.values()];
  }
  async get(name: string) {
    return this.records.get(name) ?? null;
  }
  async save(r: AccountRecord) {
    this.records.set(r.name, r);
  }
  async remove(name: string) {
    this.records.delete(name);
  }
  async activeAccount() {
    return this.active;
  }
  async setActive(name: string | null) {
    this.active = name;
  }
}

class FakeActive implements ActiveState {
  constructor(public cred: CredentialBlob | null = null, public account: OauthAccount | null = null) {}
  platform(): NodeJS.Platform {
    return "linux";
  }
  async readCredential() {
    return this.cred;
  }
  async writeCredential(b: CredentialBlob) {
    this.cred = b;
  }
  async readOauthAccount() {
    return this.account;
  }
  async mergeOauthAccount() {}
}

function swapSpy(vault: FakeVault): { calls: string[]; impl: typeof swap } {
  const calls: string[] = [];
  const impl: typeof swap = async (_v, _a, to) => {
    calls.push(to);
    const from = vault.active;
    vault.active = to;
    return { outcome: "swapped", from, to, warnings: [] };
  };
  return { calls, impl };
}

const noRefresh: TokenRefresher = {
  async refreshTokens() {
    throw new Error("should not refresh");
  },
};
const noFetch: FetchImpl = async () => {
  throw new Error("should not fetch");
};

/** Scratch home: macsub, Claude config and LaunchAgents all under one tmp dir.
 *  Usage cache: A 84% used, week resets in 75.5h; B 0% used, resets in 165.5h
 *  (issue #13's numbers). The vault's active account is B, so A is the move. */
async function scene(t: test.TestContext, cfg: Record<string, unknown> = { enabled: true }) {
  const dir = await mkdtemp(join(tmpdir(), "macsub-watch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    MACSUB_HOME: join(dir, "m"),
    CLAUDE_CONFIG_DIR: join(dir, "cc"),
    MACSUB_LAUNCH_AGENTS_DIR: join(dir, "LaunchAgents"),
  };
  await mkdir(env.MACSUB_HOME!, { recursive: true });
  await mkdir(env.CLAUDE_CONFIG_DIR!, { recursive: true });
  const snap = (pct: number, resetIn: number) => ({ fetchedAt: NOW - 60_000, scoped: [], weekly: { pct, resetsAt: NOW + resetIn } });
  await writeFile(join(env.MACSUB_HOME!, "usage.json"), JSON.stringify({ A: snap(84, 75.5 * HOUR), B: snap(0, 165.5 * HOUR) }));
  await writeFile(join(env.MACSUB_HOME!, "config.json"), JSON.stringify({ activeAccount: "B", watch: cfg }));
  const vault = new FakeVault([rec("A"), rec("B")], "B");
  const s = swapSpy(vault);
  const tick = (o: { live?: number[]; dryRun?: boolean } = {}) =>
    watchTick(vault, new FakeActive(), {
      env,
      now: () => NOW,
      ...(o.dryRun ? { dryRun: true } : {}),
      alive: (pid) => (o.live ?? []).includes(pid),
      auto: { maxAgeMs: 5 * 60_000, fetchImpl: noFetch, swapImpl: s.impl, client: noRefresh },
    });
  const session = async (pid: number) => {
    await mkdir(join(env.CLAUDE_CONFIG_DIR!, "sessions"), { recursive: true });
    await writeFile(join(env.CLAUDE_CONFIG_DIR!, "sessions", `${pid}.json`), "{}");
  };
  const approve = async (...pairs: [string, string][]) => {
    const moves: Record<string, boolean> = {};
    for (const [f, to] of pairs) moves[moveKey(acc(`${f}@example.com`), acc(`${to}@example.com`))] = true;
    await writeFile(join(env.CLAUDE_CONFIG_DIR!, ".claude.json"), JSON.stringify({ approvedAccountMoves: moves }));
  };
  const autoLog = async () => readFile(join(env.MACSUB_HOME!, "auto.log"), "utf8").catch(() => "");
  return { dir, env, vault, s, tick, session, approve, autoLog };
}

test("moveKey matches Claude Code's approvedAccountMoves key shape", () => {
  const k = moveKey(
    { emailAddress: "x", accountUuid: "AAA-1", organizationUuid: "ORG-1" },
    { emailAddress: "y", accountUuid: "bbb-2", organizationUuid: "org-2" },
  );
  assert.equal(k, "login:aaa-1:org-1>login:bbb-2:org-2");
});

test("watch tick: off unless started; MACSUB_WATCH=off wins", async (t) => {
  const off = await scene(t, {});
  const r = await off.tick();
  assert.equal(r.action, "skipped");
  assert.match(r.reason, /watch is off \(run: macsub watch start\)/);
  assert.equal(off.s.calls.length, 0);
  assert.equal(offReason({ MACSUB_WATCH: "OFF" }, { enabled: true }), "watch is off (MACSUB_WATCH=off)");
  assert.equal(offReason({}, { enabled: true }), null);
});

test("watch tick: no live session → swaps to the sooner-resetting account, logs it, records the swap time", async (t) => {
  const sc = await scene(t);
  const r = await sc.tick();
  assert.equal(r.action, "swapped");
  assert.equal(r.to, "A");
  assert.deepEqual(sc.s.calls, ["A"]);
  assert.match(await sc.autoLog(), / watch swapped B->A /);
  assert.equal((await readWatchConfig(sc.env)).lastSwapAt, NOW);
});

test("watch tick: a live session with the move not approved → deferred, nothing swapped (default policy)", async (t) => {
  assert.equal(DEFAULT_LIVE_POLICY, "approved");
  const sc = await scene(t);
  await sc.session(4242);
  const r = await sc.tick({ live: [4242] });
  assert.equal(r.action, "deferred");
  assert.match(r.reason, /1 Claude Code session is running and moving them to A isn't approved for B/);
  assert.equal(sc.s.calls.length, 0);
  assert.match(await sc.autoLog(), / watch deferred B->A /);
});

test("watch tick: a dead session file does not count as live", async (t) => {
  const sc = await scene(t);
  await sc.session(4242);
  const r = await sc.tick({ live: [] });
  assert.equal(r.action, "swapped");
});

test("watch tick: live session but B>A approved in Claude Code → swaps", async (t) => {
  const sc = await scene(t);
  await sc.session(4242);
  await sc.approve(["A", "B"]); // the wrong direction does not count
  assert.equal((await sc.tick({ live: [4242] })).action, "deferred");
  await sc.approve(["B", "A"]);
  const r = await sc.tick({ live: [4242] });
  assert.equal(r.action, "swapped");
  assert.deepEqual(sc.s.calls, ["A"]);
});

test("watch tick: --live defer waits even when approved; --live always swaps", async (t) => {
  const d = await scene(t, { enabled: true, live: "defer" });
  await d.session(7);
  await d.approve(["B", "A"]);
  const r1 = await d.tick({ live: [7] });
  assert.equal(r1.action, "deferred");
  assert.match(r1.reason, /live policy defer/);

  const a = await scene(t, { enabled: true, live: "always" });
  await a.session(7);
  assert.equal((await a.tick({ live: [7] })).action, "swapped");
});

test("watch tick: a session scan error fails closed (deferred)", async (t) => {
  const sc = await scene(t, { enabled: true, live: "always" });
  await writeFile(join(sc.env.CLAUDE_CONFIG_DIR!, "sessions"), "not a dir");
  const r = await sc.tick();
  assert.equal(r.action, "deferred");
  assert.match(r.reason, /can't tell whether Claude Code sessions are running/);
  assert.equal(sc.s.calls.length, 0);
});

test("watch tick: minimum dwell between watcher swaps", async (t) => {
  const sc = await scene(t, { enabled: true, lastSwapAt: NOW - 10 * 60_000 });
  const r = await sc.tick();
  assert.equal(r.action, "deferred");
  assert.match(r.reason, /swapped 10m ago; next swap allowed in 20m/);
  await updateWatchConfig({ lastSwapAt: NOW - 31 * 60_000 }, sc.env);
  assert.equal((await sc.tick()).action, "swapped");
});

test("watch tick: dry run decides and logs but never swaps", async (t) => {
  const sc = await scene(t);
  const r = await sc.tick({ dryRun: true });
  assert.equal(r.action, "deferred");
  assert.match(r.reason, /but dry run$/);
  assert.equal(sc.s.calls.length, 0);
});

test("watch tick: the current account already best → kept, no gate needed", async (t) => {
  const sc = await scene(t);
  sc.vault.active = "A";
  await sc.session(1);
  const r = await sc.tick({ live: [1] });
  assert.equal(r.action, "kept");
});

test("watchGate: policy table", () => {
  const recs = [rec("A"), rec("B"), rec("C")];
  const base = { recs, to: "A", approved: new Set<string>(), now: NOW, minDwellMs: 30 * 60_000 };
  const idle = { pids: [] };
  const busy = { pids: [1, 2] };
  for (const policy of ["approved", "defer", "always"] as const) {
    assert.equal(watchGate({ ...base, policy, live: idle }), null, `${policy}, no sessions`);
  }
  assert.equal(watchGate({ ...base, policy: "always", live: busy }), null);
  assert.match(watchGate({ ...base, policy: "defer", live: busy })!, /2 Claude Code sessions are running/);
  assert.match(watchGate({ ...base, policy: "approved", live: busy })!, /isn't approved for B, C/);
  const bOnly = new Set([moveKey(acc("B@example.com"), acc("A@example.com"))]);
  assert.match(watchGate({ ...base, policy: "approved", live: busy, approved: bOnly })!, /isn't approved for C\b/);
  const both = new Set([...bOnly, moveKey(acc("C@example.com"), acc("A@example.com"))]);
  assert.equal(watchGate({ ...base, policy: "approved", live: busy, approved: both }), null);
  assert.match(watchGate({ ...base, policy: "always", live: { pids: [], error: "EACCES" } })!, /can't tell/);
});

test("scanLiveSessions: missing dir is no sessions; only <pid>.json with a live pid counts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "macsub-scan-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { HOME: dir, CLAUDE_CONFIG_DIR: dir };
  assert.deepEqual(await scanLiveSessions(env), { pids: [] });
  await mkdir(join(dir, "sessions"));
  for (const f of ["10.json", "20.json", "x.json", "30.txt"]) await writeFile(join(dir, "sessions", f), "{}");
  assert.deepEqual(await scanLiveSessions(env, (p) => p === 20), { pids: [20] });
});

test("renderPlist: label, interval, program args and env, XML-escaped", () => {
  const xml = renderPlist({
    program: ["/usr/local/bin/node", "/opt/a&b/cli.js", "watch", "run"],
    everyMs: 10 * 60_000,
    env: { HOME: "/Users/x", PATH: "/bin", MACSUB_HOME: "/tmp/m<1>", MACSUB_WATCH: "off", SECRET_TOKEN: "nope" },
  });
  assert.match(xml, new RegExp(`<string>${WATCH_LABEL.replace(/\./g, "\\.")}</string>`));
  assert.match(xml, /<key>StartInterval<\/key>\s*<integer>600<\/integer>/);
  assert.match(xml, /<string>\/opt\/a&amp;b\/cli\.js<\/string>\s*<string>watch<\/string>\s*<string>run<\/string>/);
  assert.match(xml, /<key>MACSUB_HOME<\/key>\s*<string>\/tmp\/m&lt;1&gt;<\/string>/);
  assert.match(xml, /<string>\/tmp\/m&lt;1&gt;\/watch\.out<\/string>/);
  assert.match(xml, /<key>MACSUB_WATCH<\/key>\s*<string>off<\/string>/, "the env off switch reaches the agent");
  assert.doesNotMatch(xml, /SECRET_TOKEN|nope/, "only HOME, PATH and macsub's own vars reach the agent");
});

test("watch start/status/stop: writes the agent, (re)loads it, and stop is a full off switch", async (t) => {
  const sc = await scene(t, {});
  const calls: string[][] = [];
  let loaded = false;
  const lc: Launchctl = async (args) => {
    calls.push(args);
    if (args[0] === "bootstrap") loaded = true;
    if (args[0] === "bootout") loaded = false;
    if (args[0] === "print") return { code: loaded ? 0 : 113, stdout: "", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const plist = join(sc.env.MACSUB_LAUNCH_AGENTS_DIR!, `${WATCH_LABEL}.plist`);

  const r = await watchStart({ env: sc.env, program: ["/n", "/cli.js"], everyMs: 30_000, live: "defer", launchctl: lc, uid: 501 });
  assert.equal(r.plist, plist);
  assert.equal(r.cfg.everyMs, 2 * 60_000, "interval floored at 2m");
  assert.deepEqual(calls.slice(0, 2), [
    ["bootout", `gui/501/${WATCH_LABEL}`],
    ["bootstrap", "gui/501", plist],
  ]);
  assert.match(await readFile(plist, "utf8"), /<string>\/cli\.js<\/string>\s*<string>watch<\/string>\s*<string>run<\/string>/);

  const st = await watchStatus({ env: sc.env, launchctl: lc, uid: 501 });
  assert.deepEqual([st.enabled, st.installed, st.loaded, st.live, st.everyMs], [true, true, true, "defer", 2 * 60_000]);

  const stop = await watchStop({ env: sc.env, launchctl: lc, uid: 501 });
  assert.equal(stop.removed, true);
  const after = await watchStatus({ env: sc.env, launchctl: lc, uid: 501 });
  assert.deepEqual([after.enabled, after.installed, after.loaded], [false, false, false]);
  assert.equal((await sc.tick()).action, "skipped", "a tick after stop changes nothing");
  assert.equal(sc.s.calls.length, 0);
  const cfg = JSON.parse(await readFile(join(sc.env.MACSUB_HOME!, "config.json"), "utf8"));
  assert.equal(cfg.activeAccount, "B", "watch config writes keep the rest of config.json");
});

test("watch start: a launchctl bootstrap failure is an error, not a silent success", async (t) => {
  const sc = await scene(t, {});
  const lc: Launchctl = async (args) =>
    args[0] === "bootstrap" ? { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error\n" } : { code: 0, stdout: "", stderr: "" };
  await assert.rejects(watchStart({ env: sc.env, program: ["/n", "/cli.js"], launchctl: lc, uid: 501 }), /launchctl bootstrap failed \(5\): Bootstrap failed/);
});

test("watch start again without flags keeps the earlier --every / --live / --min-dwell", async (t) => {
  const sc = await scene(t, {});
  const lc: Launchctl = async () => ({ code: 0, stdout: "", stderr: "" });
  await watchStart({ env: sc.env, program: ["/n", "/cli.js"], everyMs: 20 * 60_000, live: "defer", minDwellMs: HOUR, launchctl: lc, uid: 501 });
  const again = await watchStart({ env: sc.env, program: ["/n", "/cli.js"], launchctl: lc, uid: 501 });
  assert.deepEqual([again.cfg.everyMs, again.cfg.live, again.cfg.minDwellMs], [20 * 60_000, "defer", HOUR]);
  const plist = await readFile(join(sc.env.MACSUB_LAUNCH_AGENTS_DIR!, `${WATCH_LABEL}.plist`), "utf8");
  assert.match(plist, /<integer>1200<\/integer>/);
});

test("best --auto gate (sessionGate): other sessions running block an unapproved swap; none running lets it through", async (t) => {
  const sc = await scene(t);
  const recs = [rec("A"), rec("B")];
  assert.equal(await sessionGate(sc.env, "approved", { to: "A", recs }, () => true), null, "no sessions folder yet");
  await sc.session(99);
  assert.match((await sessionGate(sc.env, "approved", { to: "A", recs }, (p) => p === 99))!, /isn't approved for B/);
  assert.equal(await sessionGate(sc.env, "approved", { to: "A", recs }, () => false), null, "stale session file");
  await sc.approve(["B", "A"]);
  assert.equal(await sessionGate(sc.env, "approved", { to: "A", recs }, (p) => p === 99), null);
  assert.match((await sessionGate(sc.env, "defer", { to: "A", recs }, (p) => p === 99))!, /live policy defer/);
});

test("watch tick: the wait between swaps does not hold the login on a blocked account", async (t) => {
  const snap = (pct: number, resetIn: number) => ({ fetchedAt: NOW - 60_000, scoped: [], weekly: { pct, resetsAt: NOW + resetIn } });
  const recent = { enabled: true, lastSwapAt: NOW - 5 * 60_000 };
  const blocked = await scene(t, recent);
  await writeFile(join(blocked.env.MACSUB_HOME!, "usage.json"), JSON.stringify({ A: snap(50, 5 * DAY), B: snap(100, DAY) }));
  const r = await blocked.tick();
  assert.deepEqual([r.action, r.to], ["swapped", "A"]);

  // both blocked: moving to the one that frees up first is not urgent
  const both = await scene(t, recent);
  await writeFile(join(both.env.MACSUB_HOME!, "usage.json"), JSON.stringify({ A: snap(100, DAY), B: snap(100, 5 * DAY) }));
  assert.equal((await both.tick()).action, "deferred");
});

test("watch tick: leaving a nearly spent account early never stops running sessions, even with --live always", async (t) => {
  const nearlySpent = async (cfg: Record<string, unknown>) => {
    const sc = await scene(t, { enabled: true, ...cfg });
    const snap = (pct: number, resetIn: number) => ({ fetchedAt: NOW - 60_000, scoped: [], weekly: { pct, resetsAt: NOW + resetIn } });
    await writeFile(join(sc.env.MACSUB_HOME!, "usage.json"), JSON.stringify({ A: snap(10, 6 * DAY), B: snap(98, 3 * DAY) }));
    await sc.session(4242);
    return sc;
  };
  for (const live of ["approved", "always"]) {
    const sc = await nearlySpent({ live });
    const r = await sc.tick({ live: [4242] });
    assert.equal(r.action, "deferred", live);
    assert.match(r.reason, /isn't approved for B/);
    assert.doesNotMatch(r.reason, /--live always/);
    assert.equal((await sc.tick({ live: [] })).action, "swapped", `${live}, no session`);
    const ok = await nearlySpent({ live });
    await ok.approve(["B", "A"]);
    assert.equal((await ok.tick({ live: [4242] })).action, "swapped", `${live}, approved`);
  }
  const defer = await nearlySpent({ live: "defer" });
  await defer.approve(["B", "A"]);
  assert.equal((await defer.tick({ live: [4242] })).action, "deferred");
  // the wait between swaps counts too
  const recent = await nearlySpent({ live: "always", lastSwapAt: NOW - 10 * 60_000 });
  await recent.approve(["B", "A"]);
  assert.match((await recent.tick({ live: [4242] })).reason, /next swap allowed in 20m/);
});

test("best --auto gate (sessionGate): an early move needs approval even with --live always", async (t) => {
  const sc = await scene(t);
  await sc.session(4242);
  const move = { to: "A", recs: await sc.vault.list() };
  const alive = () => true;
  assert.equal(await sessionGate(sc.env, "always", move, alive), null);
  assert.match((await sessionGate(sc.env, "always", { ...move, early: true }, alive))!, /isn't approved for B/);
  await sc.approve(["B", "A"]);
  assert.equal(await sessionGate(sc.env, "always", { ...move, early: true }, alive), null);
  // Claude Code's config can't be read: nothing counts as approved
  await writeFile(join(sc.env.CLAUDE_CONFIG_DIR!, ".claude.json"), "{ not json");
  assert.match((await sessionGate(sc.env, "always", { ...move, early: true }, alive))!, /isn't approved for B/);
  await rm(join(sc.env.CLAUDE_CONFIG_DIR!, ".claude.json"));
  assert.match((await sessionGate(sc.env, "always", { ...move, early: true }, alive))!, /isn't approved for B/);
});

// ------------------------------------------------------------------ issue #56

const snap56 = (pct: number, resetIn: number) => ({ fetchedAt: NOW - 60_000, scoped: [], weekly: { pct, resetsAt: NOW + resetIn } });

async function hookScript(dir: string): Promise<{ path: string; out: string }> {
  const out = join(dir, "hook.out");
  const path = join(dir, "hook.sh");
  await writeFile(path, `#!/bin/sh\necho "$1 $2 $3 $MACSUB_LEAVE_FROM $MACSUB_LEAVE_TO $MACSUB_LEAVE_PCT" > "${out}"\n`, { mode: 0o755 });
  return { path, out };
}

async function waitFor(file: string, ms = 3_000): Promise<string | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = await readFile(file, "utf8").catch(() => null);
    if (s) return s;
    await new Promise((r) => setTimeout(r, 25));
  }
  return null;
}

test("#56 watch tick, default leave-at: B at 96% with its reset days away is kept (0.7.x swapped)", async (t) => {
  const sc = await scene(t);
  await writeFile(join(sc.env.MACSUB_HOME!, "usage.json"), JSON.stringify({ A: snap56(10, 6 * DAY), B: snap56(96, 3 * DAY) }));
  const r = await sc.tick();
  assert.equal(r.action, "kept");
  assert.equal(sc.s.calls.length, 0);
});

test("#56 watch tick, default leave-at: B at 98% with its reset 10h away is left (0.7.x used it up)", async (t) => {
  const sc = await scene(t);
  await writeFile(join(sc.env.MACSUB_HOME!, "usage.json"), JSON.stringify({ A: snap56(10, 6 * DAY), B: snap56(98, 10 * HOUR) }));
  const r = await sc.tick();
  assert.deepEqual([r.action, r.to], ["swapped", "A"]);
});

test("#56 watch tick, leaveAt 99 in config: B at 98% is kept", async (t) => {
  const sc = await scene(t, { enabled: true, leaveAt: 99 });
  await writeFile(join(sc.env.MACSUB_HOME!, "usage.json"), JSON.stringify({ A: snap56(10, 6 * DAY), B: snap56(98, 3 * DAY) }));
  assert.equal((await sc.tick()).action, "kept");
});

test("#56 leave-via fleet: the watcher defers the move, starts the hook with from/to/pct, never swaps", async (t) => {
  const sc = await scene(t);
  const hook = await hookScript(sc.dir);
  await updateWatchConfig({ leaveVia: "fleet", leaveHook: hook.path } as never, sc.env);
  await writeFile(join(sc.env.MACSUB_HOME!, "usage.json"), JSON.stringify({ A: snap56(10, 6 * DAY), B: snap56(98, 3 * DAY) }));
  const r = await sc.tick();
  assert.equal(r.action, "deferred");
  assert.equal(r.to, "A");
  assert.match(r.reason, /leave-via fleet/);
  assert.equal(sc.s.calls.length, 0);
  assert.equal((await waitFor(hook.out))?.trim(), "B A 98 B A 98");
  assert.match(await sc.autoLog(), / watch deferred B->A .*leave-via fleet/);
});

test("#56 leave-via fleet: a dry run never starts the hook", async (t) => {
  const sc = await scene(t);
  const hook = await hookScript(sc.dir);
  await updateWatchConfig({ leaveVia: "fleet", leaveHook: hook.path } as never, sc.env);
  await writeFile(join(sc.env.MACSUB_HOME!, "usage.json"), JSON.stringify({ A: snap56(10, 6 * DAY), B: snap56(98, 3 * DAY) }));
  assert.equal((await sc.tick({ dryRun: true })).action, "deferred");
  assert.equal(await waitFor(hook.out, 500), null);
});

test("#56 leave-via fleet: a move that is not a threshold leave is deferred too, without the hook", async (t) => {
  const sc = await scene(t); // B 0% resets in 165h, A 84% resets in 75.5h: the resets-sooner move
  const hook = await hookScript(sc.dir);
  await updateWatchConfig({ leaveVia: "fleet", leaveHook: hook.path } as never, sc.env);
  const r = await sc.tick();
  assert.equal(r.action, "deferred");
  assert.equal(sc.s.calls.length, 0);
  assert.equal(await waitFor(hook.out, 500), null);
});

test("#56 leave-via fleet: an account at its limit is still left by macsub", async (t) => {
  const sc = await scene(t, { enabled: true, leaveVia: "fleet" });
  await writeFile(join(sc.env.MACSUB_HOME!, "usage.json"), JSON.stringify({ A: snap56(10, 6 * DAY), B: snap56(100, 3 * DAY) }));
  const r = await sc.tick();
  assert.deepEqual([r.action, r.to], ["swapped", "A"]);
});

test("#56 watch status reports leaveAt, leaveVia and leaveHook (defaults 98, macsub, none)", async (t) => {
  const sc = await scene(t);
  const lc: Launchctl = async () => ({ code: 0, stdout: "", stderr: "" });
  const st = (await watchStatus({ env: sc.env, launchctl: lc })) as unknown as Record<string, unknown>;
  assert.equal(st.leaveAt, 98);
  assert.equal(st.leaveVia, "macsub");
  assert.equal(st.leaveHook, undefined);
  await updateWatchConfig({ leaveAt: 99, leaveVia: "fleet", leaveHook: "/x/hook" } as never, sc.env);
  const st2 = (await watchStatus({ env: sc.env, launchctl: lc })) as unknown as Record<string, unknown>;
  assert.deepEqual([st2.leaveAt, st2.leaveVia, st2.leaveHook], [99, "fleet", "/x/hook"]);
});

test("#57 watch status --json lists live sessions pinned by an env credential, names only", async (t) => {
  const sc = await scene(t);
  const lc: Launchctl = async () => ({ code: 0, stdout: "", stderr: "" });
  const st = await watchStatus({
    env: sc.env,
    launchctl: lc,
    detectPinned: async () => [{ pid: 23265, vars: ["CLAUDE_CODE_OAUTH_TOKEN"] }],
  });
  assert.deepEqual(st.pinnedSessions, [{ pid: 23265, vars: ["CLAUDE_CODE_OAUTH_TOKEN"] }]);
  const failed = await watchStatus({
    env: sc.env,
    launchctl: lc,
    detectPinned: async () => {
      throw new Error("ps went away");
    },
  });
  assert.deepEqual(failed.pinnedSessions, []);
  assert.equal(failed.pinnedError, "ps went away");
});
