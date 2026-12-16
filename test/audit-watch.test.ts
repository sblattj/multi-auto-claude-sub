import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as statusline from "../src/usage/statusline.js";
import * as watch from "../src/watch.js";
import type { Launchctl } from "../src/watch.js";

async function tmp(t: test.TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function watchEnv(t: test.TestContext, watchCfg?: Record<string, unknown>): Promise<NodeJS.ProcessEnv> {
  const dir = await tmp(t, "macsub-audit-watch-");
  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    MACSUB_HOME: join(dir, "m"),
    CLAUDE_CONFIG_DIR: join(dir, "cc"),
    MACSUB_LAUNCH_AGENTS_DIR: join(dir, "LaunchAgents"),
  };
  await mkdir(env.MACSUB_HOME!, { recursive: true });
  await mkdir(env.CLAUDE_CONFIG_DIR!, { recursive: true });
  await writeFile(
    join(env.MACSUB_HOME!, "config.json"),
    JSON.stringify({ activeAccount: "B", ...(watchCfg ? { watch: watchCfg } : {}) }),
  );
  return env;
}

const okLaunchctl: Launchctl = async () => ({ code: 0, stdout: "", stderr: "" });

// ------------------------------------------------------------------ #37 (U1)

/** Runs `n` status-line refresh checks concurrently in one process, with an
 *  injected spawner that only counts. The marker's stat calls are all issued
 *  before any continuation runs, so every contender sees the same stale mtime. */
async function concurrentRefreshes(marker: string, argv: string[], now: number, n: number): Promise<{ trues: number; spawns: number }> {
  let spawns = 0;
  const fakeSpawn = () => {
    spawns++;
  };
  const fn = statusline.spawnBackgroundRefresh as (...a: unknown[]) => Promise<boolean>;
  const results = await Promise.all(Array.from({ length: n }, () => fn(marker, now, argv, fakeSpawn)));
  return { trues: results.filter(Boolean).length, spawns };
}

test("#37 concurrent status lines with a stale marker start exactly one refresher", async (t) => {
  const dir = await tmp(t, "macsub-audit-sl-");
  const script = join(dir, "noop.mjs");
  await writeFile(script, "");
  const marker = join(dir, ".usage-refresh");
  await writeFile(marker, "");
  const now = Date.now();
  const old = new Date(now - statusline.STATUSLINE_REFRESH_MS - 60_000);
  await utimes(marker, old, old);
  const r = await concurrentRefreshes(marker, [process.execPath, script], now, 8);
  assert.equal(r.trues, 1, "exactly one contender claims the stale window");
  assert.equal(r.spawns, 1, "exactly one refresher is spawned");
  assert.ok((await stat(marker)).mtimeMs >= now - 1, "the marker now carries the claim time");
  // the next window still works, and again only once
  const r2 = await concurrentRefreshes(marker, [process.execPath, script], now + statusline.STATUSLINE_REFRESH_MS + 1, 8);
  assert.equal(r2.spawns, 1, "next stale window: exactly one refresher");
  const r3 = await concurrentRefreshes(marker, [process.execPath, script], now + statusline.STATUSLINE_REFRESH_MS + 2_000, 8);
  assert.equal(r3.spawns, 0, "fresh marker: no refresher");
});

test("#37 a claim left by a status line that died before stamping the marker does not block refreshes forever", async (t) => {
  const dir = await tmp(t, "macsub-audit-sl-");
  const script = join(dir, "noop.mjs");
  await writeFile(script, "");
  const marker = join(dir, ".usage-refresh");
  await writeFile(marker, "");
  const now = Date.now();
  const old = new Date(now - 2 * statusline.STATUSLINE_REFRESH_MS);
  await utimes(marker, old, old);
  const m = Math.round((await stat(marker)).mtimeMs);
  const orphan = join(dir, `.usage-refresh.claim-${m}`);
  await writeFile(orphan, "");
  const orphanAt = new Date(now - statusline.STATUSLINE_REFRESH_MS - 1_000);
  await utimes(orphan, orphanAt, orphanAt);
  const a = await concurrentRefreshes(marker, [process.execPath, script], now, 1);
  const b = await concurrentRefreshes(marker, [process.execPath, script], now + 1, 1);
  assert.equal(a.spawns + b.spawns, 1, "a refresh starts within two renders");
});

test("#37 control: no marker yet, concurrent status lines start exactly one refresher", async (t) => {
  const dir = await tmp(t, "macsub-audit-sl-");
  const script = join(dir, "noop.mjs");
  await writeFile(script, "");
  const marker = join(dir, ".usage-refresh");
  const r = await concurrentRefreshes(marker, [process.execPath, script], Date.now(), 8);
  assert.equal(r.trues, 1);
});

// ------------------------------------------------------------------ #38 (U2)

test("#38 a failed launchctl bootstrap leaves the watcher off and no plist behind", async (t) => {
  const env = await watchEnv(t);
  const lc: Launchctl = async (args) =>
    args[0] === "bootstrap" ? { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error\n" } : { code: 0, stdout: "", stderr: "" };
  await assert.rejects(watch.watchStart({ env, program: ["/n", "/cli.js"], everyMs: 30 * 60_000, launchctl: lc, uid: 501 }), /launchctl bootstrap failed/);
  const cfg = await watch.readWatchConfig(env);
  let plistLeft = true;
  try {
    await readFile(watch.plistPath(env));
  } catch {
    plistLeft = false;
  }
  assert.deepEqual({ enabled: cfg.enabled === true, plistLeft }, { enabled: false, plistLeft: false });
  assert.equal(cfg.everyMs, undefined, "settings of the failed start are not kept");
  const raw = JSON.parse(await readFile(join(env.MACSUB_HOME!, "config.json"), "utf8"));
  assert.equal(raw.activeAccount, "B", "the rest of config.json is untouched");
});

test("#38 a failed restart restores the earlier settings and the earlier plist", async (t) => {
  const env = await watchEnv(t);
  await watch.watchStart({ env, program: ["/n", "/cli.js"], everyMs: 20 * 60_000, launchctl: okLaunchctl, uid: 501 });
  const before = await readFile(watch.plistPath(env), "utf8");
  const calls: string[][] = [];
  const failing: Launchctl = async (args) => {
    calls.push(args);
    return args[0] === "bootstrap" ? { code: 5, stdout: "", stderr: "Bootstrap failed\n" } : { code: 0, stdout: "", stderr: "" };
  };
  await assert.rejects(watch.watchStart({ env, program: ["/n", "/cli.js"], everyMs: 40 * 60_000, live: "always", launchctl: failing, uid: 501 }));
  const cfg = await watch.readWatchConfig(env);
  assert.deepEqual([cfg.enabled, cfg.everyMs, cfg.live], [true, 20 * 60_000, undefined]);
  assert.deepEqual(calls.map((c) => c[0]), ["bootout", "bootstrap", "bootstrap"], "the earlier agent is loaded again");
  assert.equal(await readFile(watch.plistPath(env), "utf8"), before);
});

// ------------------------------------------------------------------ #40 (U4)

test("#40 the dry-run interval and the real start interval come from one helper that reads the saved --every", async (t) => {
  const env = await watchEnv(t);
  await watch.watchStart({ env, program: ["/n", "/cli.js"], everyMs: 30 * 60_000, launchctl: okLaunchctl, uid: 501 });
  const helper = (watch as unknown as Record<string, unknown>).effectiveWatchEveryMs as
    | ((everyMs: number | undefined, env: NodeJS.ProcessEnv) => Promise<number>)
    | undefined;
  assert.equal(typeof helper, "function", "watch.ts exports effectiveWatchEveryMs");
  const dry = await helper!(undefined, env);
  const again = await watch.watchStart({ env, program: ["/n", "/cli.js"], launchctl: okLaunchctl, uid: 501 });
  assert.equal(dry, 30 * 60_000);
  assert.equal(dry, again.cfg.everyMs);
  assert.equal(await helper!(60_000, env), watch.MIN_WATCH_EVERY_MS, "floored at the minimum");
  assert.equal(await helper!(undefined, await watchEnv(t)), watch.DEFAULT_WATCH_EVERY_MS, "nothing saved: default");
});

// ------------------------------------------------------------------ #41 (U5)

test("#41 watch status reports MACSUB_WATCH=off baked into the installed agent", async (t) => {
  const env = await watchEnv(t);
  await watch.watchStart({ env: { ...env, MACSUB_WATCH: "off" }, program: ["/n", "/cli.js"], launchctl: okLaunchctl, uid: 501 });
  const loaded: Launchctl = async () => ({ code: 0, stdout: "", stderr: "" });
  const st = await watch.watchStatus({ env, launchctl: loaded, uid: 501 });
  assert.equal(st.enabled, true);
  assert.equal(st.envOff, true, "status from a shell without MACSUB_WATCH sees the agent's off switch");
  assert.equal((st as unknown as Record<string, unknown>).agentEnvOff, true);
  // control: an agent installed without it is on
  const env2 = await watchEnv(t);
  await watch.watchStart({ env: env2, program: ["/n", "/cli.js"], launchctl: okLaunchctl, uid: 501 });
  const st2 = await watch.watchStatus({ env: env2, launchctl: loaded, uid: 501 });
  assert.equal(st2.envOff, false);
});

// ------------------------------------------------------------------ #42 (U6)

async function writeAutoLog(env: NodeJS.ProcessEnv): Promise<void> {
  const lines = [
    "2026-01-01T00:00:00.000Z watch kept B B is best",
    "2026-01-01T00:01:00.000Z auto deferred B->A A is best but waiting: 1 Claude Code session is running (pick \"Continue\", or: macsub watch start --live always)",
    "2026-01-01T00:02:00.000Z watch swapped B->A A resets sooner",
    "2026-01-01T00:03:00.000Z limit swapped A->B A hit its limit",
  ];
  await writeFile(join(env.MACSUB_HOME!, "auto.log"), lines.join("\n") + "\n");
}

test("#42 watch status tail shows only watcher-trigger lines", async (t) => {
  const env = await watchEnv(t);
  await writeAutoLog(env);
  const got = await watch.watchLogTail(env, 10);
  assert.deepEqual(got.map((l) => l.split(" ")[1]), ["watch", "watch"]);
});

test("#42 --lines 0 shows nothing; --lines takes a non-negative integer", async (t) => {
  const env = await watchEnv(t);
  await writeAutoLog(env);
  assert.deepEqual(await watch.watchLogTail(env, 0), []);
  const parse = (watch as unknown as Record<string, unknown>).parseWatchLines as ((s: string | undefined) => number) | undefined;
  assert.equal(typeof parse, "function", "watch.ts exports parseWatchLines");
  assert.equal(parse!(undefined), 10);
  assert.equal(parse!("0"), 0);
  assert.equal(parse!("3"), 3);
  for (const bad of ["abc", "-1", "1.5", "", " ", "1e3", "0x10"]) assert.throws(() => parse!(bad), /--lines/, `rejects ${JSON.stringify(bad)}`);
});
