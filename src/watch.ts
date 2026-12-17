/**
 * `macsub watch`: a background watcher (a launchd agent on macOS) that checks
 * usage on an interval and moves the login to the best account, without
 * stalling Claude Code sessions that are already running.
 *
 * Why the live-session gate exists: Claude Code records the account each
 * session started as. Running sessions re-read the stored login when it
 * changes, and a session whose login no longer matches its starting account
 * stops at its next request with "This session belongs to another account"
 * until someone picks Exit / Copy to <account> and continue. Picking
 * "Continue, and don't ask again" there stores that one from>to move under
 * `approvedAccountMoves` in Claude Code's global config, and later moves of
 * that pair no longer ask. A swap between two vaulted personal gmail accounts
 * writes that approval itself (src/swap/moves.ts); the watcher only reads it.
 *
 * Policies for a swap while sessions are live:
 *   approved (default): swap only if every other vaulted account's move to the
 *            target is already approved; otherwise defer and log
 *   defer:   never swap while a session is live
 *   always:  swap anyway (running sessions will ask), except to leave an account
 *            early that still works: that needs approval as above
 * The on-limit hook has no such gate: the session that hit the limit has stopped.
 *
 * Leave-at and an outside coordinator (#56): an account is left early once
 * `leaveAt` % of its week is used (default 98). With `leaveVia: "fleet"` a tool
 * that runs many sessions (an agent fleet) moves them itself: the watcher and
 * `best --auto` never move off an account that still works, they log the move
 * as deferred and, for a leave-at move, start `leaveHook` if one is set. An
 * account at its limit is still left by macsub: its sessions already stopped.
 */
import { execFile, spawn } from "node:child_process";
import { appendFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AccountRecord, ActiveState, OauthAccount, Vault } from "./types.js";
import { autoBest, type AutoOptions, type AutoResult } from "./auto.js";
import { pathsFor } from "./paths.js";
import { readVaultConfig, updateVaultConfig } from "./vault/store.js";
import { moveKey } from "./swap/moves.js";
import { resolveLeaveAt } from "./usage/rank.js";
import { detectPinnedSessions, type PinnedSession } from "./swap/pinned.js";
import { liveSessionPids } from "./swap/sessions.js";

export { loginKey, moveKey } from "./swap/moves.js";

export type LivePolicy = "approved" | "defer" | "always";
export const LIVE_POLICIES: readonly LivePolicy[] = ["approved", "defer", "always"];
export const DEFAULT_LIVE_POLICY: LivePolicy = "approved";
export const DEFAULT_WATCH_EVERY_MS = 10 * 60_000;
export const MIN_WATCH_EVERY_MS = 2 * 60_000;
/** after a watcher swap, no other watcher swap for this long, unless the current account is at a limit */
export const DEFAULT_MIN_DWELL_MS = 30 * 60_000;
/** usage read cap per tick */
export const WATCH_TIMEOUT_MS = 8_000;
export const WATCH_LABEL = "io.github.sblattj.macsub.watch";

/** who moves the login off an account that still works: macsub itself, or an
 *  outside coordinator such as an agent fleet (#56) */
export type LeaveVia = "macsub" | "fleet";
export const LEAVE_VIAS: readonly LeaveVia[] = ["macsub", "fleet"];
export const DEFAULT_LEAVE_VIA: LeaveVia = "macsub";
/** a leave hook still running after this is killed */
export const LEAVE_HOOK_TIMEOUT_MS = 30_000;

export interface WatchConfig {
  enabled?: boolean;
  everyMs?: number;
  live?: LivePolicy;
  minDwellMs?: number;
  /** epoch ms of the watcher's last swap (dwell bound) */
  lastSwapAt?: number;
  /** % of the week used at which an account is left early (default 98) */
  leaveAt?: number;
  /** "fleet": never move off an account that still works; an outside coordinator does */
  leaveVia?: LeaveVia;
  /** absolute path, started as `<hook> <from> <to> <usedPct>` when leaveVia is fleet and
   *  the current account reached leaveAt; undefined clears it */
  leaveHook?: string | undefined;
}

export function resolveLeaveVia(v: unknown): LeaveVia {
  return LEAVE_VIAS.includes(v as LeaveVia) ? (v as LeaveVia) : DEFAULT_LEAVE_VIA;
}

/** With leaveVia fleet, why macsub does not make this move itself; null when it may. */
export function fleetDeferReason(leaveVia: LeaveVia, leavingBlocked: boolean): string | null {
  return leaveVia === "fleet" && !leavingBlocked ? "the fleet runs this move (leave-via fleet)" : null;
}

/** Start the leave hook and return at once (it is not awaited under the swap lock).
 *  Killed after LEAVE_HOOK_TIMEOUT_MS; a failure is logged, never thrown. */
export function startLeaveHook(
  hook: string,
  move: { from: string; to: string; pct: number },
  env: NodeJS.ProcessEnv,
  now: () => number = Date.now,
): void {
  const log = (what: string) =>
    appendFile(
      join(pathsFor(env).macsubHome, "auto.log"),
      `${new Date(now()).toISOString()} watch hook ${move.from}->${move.to} ${what}\n`,
      { mode: 0o600 },
    ).catch(() => {});
  try {
    const child = spawn(hook, [move.from, move.to, String(move.pct)], {
      stdio: "ignore",
      timeout: LEAVE_HOOK_TIMEOUT_MS,
      env: {
        ...env,
        MACSUB_LEAVE_FROM: move.from,
        MACSUB_LEAVE_TO: move.to,
        MACSUB_LEAVE_PCT: String(move.pct),
      },
    });
    child.on("error", (e) => void log(`failed to start: ${e.message}`));
    child.on("exit", (code, signal) => {
      if (code !== 0) void log(signal ? `killed (${signal})` : `exit ${code}`);
    });
  } catch (e) {
    void log(`failed to start: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function readWatchConfig(env: NodeJS.ProcessEnv = process.env): Promise<WatchConfig> {
  const cfg = await readVaultConfig(pathsFor(env).macsubHome);
  const w = cfg.watch;
  return typeof w === "object" && w !== null && !Array.isArray(w) ? (w as WatchConfig) : {};
}

export async function updateWatchConfig(patch: WatchConfig, env: NodeJS.ProcessEnv = process.env): Promise<WatchConfig> {
  const home = pathsFor(env).macsubHome;
  let next: WatchConfig = patch;
  // read the current watch keys under the config lock, so overlapping writers merge
  await updateVaultConfig((cur) => {
    const w = cur.watch;
    next = { ...(typeof w === "object" && w !== null && !Array.isArray(w) ? (w as WatchConfig) : {}), ...patch };
    return { watch: next };
  }, home);
  return next;
}

// ---------------------------------------------------------------- live sessions

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export interface LiveScan {
  pids: number[];
  /** set when the scan failed: callers must treat sessions as live */
  error?: string;
}

/** Live Claude Code sessions: <configDir>/sessions/<pid>.json with a live pid. */
export async function scanLiveSessions(
  env: NodeJS.ProcessEnv = process.env,
  alive: (pid: number) => boolean = isPidAlive,
): Promise<LiveScan> {
  const dir = pathsFor(env).sessionsDir;
  let files: string[];
  try {
    files = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { pids: [] };
    return { pids: [], error: `can't read ${dir}: ${e instanceof Error ? e.message : String(e)}` };
  }
  const pids: number[] = [];
  for (const f of files) {
    const m = /^(\d+)\.json$/.exec(f);
    const pid = m ? Number(m[1]) : NaN;
    if (Number.isInteger(pid) && pid > 0 && alive(pid)) pids.push(pid);
  }
  return { pids: pids.sort((a, b) => a - b) };
}

// ------------------------------------------------------- approved account moves

/** The `approvedAccountMoves` keys set to true in Claude Code's global config
 *  (lowercased). Read only; a missing or unreadable file means none. */
export async function readApprovedMoves(env: NodeJS.ProcessEnv = process.env): Promise<Set<string>> {
  try {
    const obj: unknown = JSON.parse(await readFile(pathsFor(env).claudeJson, "utf8"));
    const moves = (obj as { approvedAccountMoves?: unknown })?.approvedAccountMoves;
    if (typeof moves !== "object" || moves === null) return new Set();
    return new Set(
      Object.entries(moves as Record<string, unknown>)
        .filter(([, v]) => v === true)
        .map(([k]) => k.toLowerCase()),
    );
  } catch {
    return new Set();
  }
}

/** Vaulted accounts whose sessions would still ask after a move to `to`. */
export function unapprovedMoves(recs: AccountRecord[], to: string, approved: Set<string>): string[] {
  const target = recs.find((r) => r.name === to);
  if (!target) return recs.map((r) => r.name);
  return recs
    .filter((r) => r.name !== to && !approved.has(moveKey(r.oauthAccount, target.oauthAccount)))
    .map((r) => r.name);
}

// ------------------------------------------------------------------------ gate

export interface GateInput {
  policy: LivePolicy;
  live: LiveScan;
  recs: AccountRecord[];
  to: string;
  approved: Set<string>;
  now: number;
  lastSwapAt?: number;
  minDwellMs: number;
  /** the current account is at a limit and the target is not: don't wait out the dwell */
  leavingBlocked?: boolean;
  /** the current account still works but is nearly spent (isEarlyMove): stopping
   *  running sessions would be worse than waiting, so "always" acts as "approved" */
  early?: boolean;
}

/** null = go ahead; otherwise why the watcher waits. */
export function watchGate(g: GateInput): string | null {
  if (!g.leavingBlocked && g.lastSwapAt !== undefined && g.now - g.lastSwapAt < g.minDwellMs) {
    const mins = Math.ceil((g.minDwellMs - (g.now - g.lastSwapAt)) / 60_000);
    return `the watcher swapped ${Math.round((g.now - g.lastSwapAt) / 60_000)}m ago; next swap allowed in ${mins}m`;
  }
  if (g.live.error) return `waiting: can't tell whether Claude Code sessions are running (${g.live.error})`;
  const n = g.live.pids.length;
  if (n === 0 || (g.policy === "always" && !g.early)) return null;
  const sessions = `${n} Claude Code session${n === 1 ? " is" : "s are"} running`;
  if (g.policy === "defer") return `waiting: ${sessions} (live policy defer)`;
  const missing = unapprovedMoves(g.recs, g.to, g.approved);
  if (missing.length === 0) return null;
  return (
    `waiting: ${sessions} and moving them to ${g.to} isn't approved for ${missing.join(", ")} ` +
    `(pick "Continue, and don't ask again" in Claude Code once per pair${g.early ? "" : ", or: macsub watch start --live always"})`
  );
}

/** The live-session part of the gate alone (no dwell), for `best --auto`:
 *  scans sessions and approvals now and applies `policy`. */
export async function sessionGate(
  env: NodeJS.ProcessEnv,
  policy: LivePolicy,
  move: { to: string; recs: AccountRecord[]; early?: boolean },
  alive?: (pid: number) => boolean,
): Promise<string | null> {
  return watchGate({
    policy,
    live: await scanLiveSessions(env, alive),
    recs: move.recs,
    to: move.to,
    approved: await readApprovedMoves(env),
    now: 0,
    minDwellMs: 0,
    early: move.early === true,
  });
}

// ------------------------------------------------------------------------ tick

export interface TickOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** decide and log, never swap */
  dryRun?: boolean;
  /** tests */
  auto?: Partial<AutoOptions>;
  alive?: (pid: number) => boolean;
}

/** One watcher run (what launchd starts every interval). Never throws. */
export async function watchTick(vault: Vault, active: ActiveState, opts: TickOptions = {}): Promise<AutoResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const off = offReason(env, await readWatchConfig(env).catch((): WatchConfig => ({ enabled: false })));
  if (off) {
    return { action: "skipped", from: null, reason: off };
  }
  const cfg = await readWatchConfig(env);
  const policy = cfg.live ?? DEFAULT_LIVE_POLICY;
  const leaveVia = resolveLeaveVia(cfg.leaveVia);
  const r = await autoBest(vault, active, {
    trigger: "watch",
    timeoutMs: WATCH_TIMEOUT_MS,
    env,
    now,
    leaveAt: resolveLeaveAt(cfg.leaveAt),
    ...opts.auto,
    gate: async ({ from, to, recs, leavingBlocked, early, fromPct }) => {
      const fleet = fleetDeferReason(leaveVia, leavingBlocked);
      if (fleet !== null) {
        if (early && cfg.leaveHook && !opts.dryRun && from !== null && fromPct !== undefined) {
          startLeaveHook(cfg.leaveHook, { from, to, pct: fromPct }, env, now);
        }
        return fleet;
      }
      const why = watchGate({
        policy,
        live: await scanLiveSessions(env, opts.alive),
        recs,
        to,
        approved: await readApprovedMoves(env),
        now: now(),
        ...(cfg.lastSwapAt !== undefined ? { lastSwapAt: cfg.lastSwapAt } : {}),
        minDwellMs: cfg.minDwellMs ?? DEFAULT_MIN_DWELL_MS,
        leavingBlocked,
        early,
      });
      if (why !== null) return why;
      return opts.dryRun ? "dry run" : null;
    },
  });
  if (r.action === "swapped") await updateWatchConfig({ lastSwapAt: now() }, env).catch(() => {});
  return r;
}

/** Off switches: MACSUB_WATCH=off in the environment, or `macsub watch stop`. */
export function offReason(env: NodeJS.ProcessEnv, cfg: WatchConfig): string | null {
  if ((env.MACSUB_WATCH ?? "").toLowerCase() === "off") return "watch is off (MACSUB_WATCH=off)";
  if (cfg.enabled !== true) return "watch is off (run: macsub watch start)";
  return null;
}

// --------------------------------------------------------------------- launchd

export interface Launchctl {
  (args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
}

const execFileP = promisify(execFile);
export const realLaunchctl: Launchctl = async (args) => {
  try {
    const { stdout, stderr } = await execFileP("launchctl", args);
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr ?? String(e) };
  }
};

export function launchAgentsDir(env: NodeJS.ProcessEnv): string {
  return env.MACSUB_LAUNCH_AGENTS_DIR || join(env.HOME ?? "", "Library", "LaunchAgents");
}

export function plistPath(env: NodeJS.ProcessEnv): string {
  return join(launchAgentsDir(env), `${WATCH_LABEL}.plist`);
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Environment the agent runs with: HOME, PATH and macsub's own overrides. */
function agentEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["HOME", "PATH", "MACSUB_HOME", "CLAUDE_CONFIG_DIR", "MACSUB_WATCH"]) {
    const v = env[k];
    if (v) out[k] = v;
  }
  return out;
}

export function renderPlist(opts: { program: string[]; everyMs: number; env: NodeJS.ProcessEnv }): string {
  const logFile = join(pathsFor(opts.env).macsubHome, "watch.out");
  const args = opts.program.map((a) => `    <string>${xml(a)}</string>`).join("\n");
  const envs = Object.entries(agentEnv(opts.env))
    .map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${WATCH_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envs}
  </dict>
  <key>StartInterval</key>
  <integer>${Math.round(opts.everyMs / 1000)}</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xml(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(logFile)}</string>
</dict>
</plist>
`;
}

export interface InstallOptions {
  env?: NodeJS.ProcessEnv;
  /** the command launchd runs, e.g. [node, /path/to/cli.js]; `watch run` is appended */
  program: string[];
  everyMs?: number;
  live?: LivePolicy;
  minDwellMs?: number;
  leaveAt?: number;
  leaveVia?: LeaveVia;
  /** an absolute path; "" clears it */
  leaveHook?: string;
  launchctl?: Launchctl;
  uid?: number;
}

export interface WatchStatus {
  enabled: boolean;
  installed: boolean;
  loaded: boolean;
  plist: string;
  everyMs: number;
  live: LivePolicy;
  minDwellMs: number;
  lastSwapAt?: number;
  leaveAt: number;
  leaveVia: LeaveVia;
  leaveHook?: string;
  log: string;
  /** MACSUB_WATCH=off in this shell, or in the installed agent's environment */
  envOff: boolean;
  /** the installed agent was started with MACSUB_WATCH=off, so every run skips */
  agentEnvOff: boolean;
  /** live Claude Code sessions no swap can move: their own environment holds a
   *  credential variable (names only, never values) */
  pinnedSessions: PinnedSession[];
  /** set when the pinned-session scan itself failed */
  pinnedError?: string;
}

/** MACSUB_WATCH as baked into a plist written by renderPlist (null: not set). */
export function plistMacsubWatch(plist: string): string | null {
  const m = /<key>MACSUB_WATCH<\/key>\s*<string>([^<]*)<\/string>/.exec(plist);
  return m ? m[1]!.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&") : null;
}

function domain(uid: number | undefined): string {
  return `gui/${uid ?? process.getuid?.() ?? 501}`;
}

/** The interval `watch start` installs: the flag, else what an earlier
 *  `watch start` saved, else the default; never under the minimum. `--dry-run`
 *  uses this too, so the preview matches the install. */
export async function effectiveWatchEveryMs(everyMs: number | undefined, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  return Math.max(MIN_WATCH_EVERY_MS, everyMs ?? (await readWatchConfig(env)).everyMs ?? DEFAULT_WATCH_EVERY_MS);
}

export async function watchStart(o: InstallOptions): Promise<{ plist: string; cfg: WatchConfig }> {
  const env = o.env ?? process.env;
  const home = pathsFor(env).macsubHome;
  // flags not given keep what an earlier `watch start` set
  const everyMs = await effectiveWatchEveryMs(o.everyMs, env);
  const path = plistPath(env);
  // what to put back if launchd refuses the agent
  const prevWatch = (await readVaultConfig(home)).watch;
  const prevPlist = await readFile(path, "utf8").catch(() => null);
  const cfg = await updateWatchConfig(
    {
      enabled: true,
      everyMs,
      ...(o.live ? { live: o.live } : {}),
      ...(o.minDwellMs !== undefined ? { minDwellMs: o.minDwellMs } : {}),
      ...(o.leaveAt !== undefined ? { leaveAt: o.leaveAt } : {}),
      ...(o.leaveVia !== undefined ? { leaveVia: o.leaveVia } : {}),
      ...(o.leaveHook !== undefined ? { leaveHook: o.leaveHook === "" ? undefined : o.leaveHook } : {}),
    },
    env,
  );
  await mkdir(launchAgentsDir(env), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(path, renderPlist({ program: [...o.program, "watch", "run"], everyMs, env }), { mode: 0o644 });
  const lc = o.launchctl ?? realLaunchctl;
  await lc(["bootout", `${domain(o.uid)}/${WATCH_LABEL}`]); // not loaded yet is fine
  const r = await lc(["bootstrap", domain(o.uid), path]);
  if (r.code !== 0) {
    // undo: launchd would otherwise load the new plist at the next login
    if (prevPlist === null) await rm(path, { force: true }).catch(() => {});
    else await writeFile(path, prevPlist, { mode: 0o644 }).catch(() => {});
    await updateVaultConfig({ watch: prevWatch }, home).catch(() => {});
    // the bootout above unloaded the earlier agent: load it again (best effort)
    if (prevPlist !== null) await lc(["bootstrap", domain(o.uid), path]).catch(() => {});
    throw new Error(`launchctl bootstrap failed (${r.code}): ${r.stderr.trim()}`);
  }
  return { plist: path, cfg };
}

export async function watchStop(o: { env?: NodeJS.ProcessEnv; launchctl?: Launchctl; uid?: number } = {}): Promise<{ removed: boolean }> {
  const env = o.env ?? process.env;
  await updateWatchConfig({ enabled: false }, env);
  const lc = o.launchctl ?? realLaunchctl;
  await lc(["bootout", `${domain(o.uid)}/${WATCH_LABEL}`]);
  const path = plistPath(env);
  try {
    await rm(path);
    return { removed: true };
  } catch {
    return { removed: false };
  }
}

export async function watchStatus(
  o: { env?: NodeJS.ProcessEnv; launchctl?: Launchctl; uid?: number; detectPinned?: () => Promise<PinnedSession[]> } = {},
): Promise<WatchStatus> {
  const env = o.env ?? process.env;
  const cfg = await readWatchConfig(env);
  const path = plistPath(env);
  let installed = true;
  let agentEnvOff = false;
  try {
    agentEnvOff = (plistMacsubWatch(await readFile(path, "utf8")) ?? "").toLowerCase() === "off";
  } catch {
    installed = false;
  }
  const lc = o.launchctl ?? realLaunchctl;
  const loaded = (await lc(["print", `${domain(o.uid)}/${WATCH_LABEL}`])).code === 0;
  let pinnedSessions: PinnedSession[] = [];
  let pinnedError: string | undefined;
  try {
    pinnedSessions = await (o.detectPinned ?? (async () => detectPinnedSessions(await liveSessionPids({ env }))))();
  } catch (e) {
    pinnedError = e instanceof Error ? e.message : String(e);
  }
  return {
    enabled: cfg.enabled === true,
    installed,
    loaded,
    plist: path,
    everyMs: cfg.everyMs ?? DEFAULT_WATCH_EVERY_MS,
    live: cfg.live ?? DEFAULT_LIVE_POLICY,
    minDwellMs: cfg.minDwellMs ?? DEFAULT_MIN_DWELL_MS,
    ...(cfg.lastSwapAt !== undefined ? { lastSwapAt: cfg.lastSwapAt } : {}),
    leaveAt: resolveLeaveAt(cfg.leaveAt),
    leaveVia: resolveLeaveVia(cfg.leaveVia),
    ...(cfg.leaveHook ? { leaveHook: cfg.leaveHook } : {}),
    log: join(pathsFor(env).macsubHome, "auto.log"),
    envOff: (env.MACSUB_WATCH ?? "").toLowerCase() === "off" || agentEnvOff,
    agentEnvOff,
    pinnedSessions,
    ...(pinnedError !== undefined ? { pinnedError } : {}),
  };
}

/** `watch status --lines`: a non-negative integer, default 10. Throws otherwise. */
export function parseWatchLines(s: string | undefined): number {
  if (s === undefined) return 10;
  if (!/^\d+$/.test(s)) throw new Error(`--lines must be a non-negative integer, got ${JSON.stringify(s)}`);
  return Number(s);
}

/** Last `n` lines of auto.log written by the watcher (trigger field "watch"). */
export async function watchLogTail(env: NodeJS.ProcessEnv, n: number): Promise<string[]> {
  if (!(n > 0)) return [];
  try {
    const text = await readFile(join(pathsFor(env).macsubHome, "auto.log"), "utf8");
    return text.split("\n").filter((l) => l.split(" ")[1] === "watch").slice(-n);
  } catch {
    return [];
  }
}
