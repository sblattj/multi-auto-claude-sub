/**
 * Unattended "stay on the best account": `macsub best --auto` (before a new
 * Claude Code session starts) and `macsub on-limit` (a StopFailure hook when a
 * session is rate-limited). Never opens a browser, never prompts, and bounds
 * the part that can hang on the network.
 *
 * Only reads are ever abandoned on timeout. Token refreshes and the swap itself
 * always run to completion: a refresh cut short after the server rotated the
 * token would leave a dead refresh token in the vault, and the keychain write
 * is delete-then-add.
 */
import { appendFile, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AccountRecord, ActiveState, Vault } from "./types.js";
import type { FetchImpl } from "./oauth/client.js";
import { OAuthClient } from "./oauth/client.js";
import type { TokenRefresher } from "./oauth/health.js";
import { refreshAccount } from "./pipeline.js";
import { pathsFor } from "./paths.js";
import { recordSwapAround } from "./swap/record-swap.js";
import { swap as realSwap } from "./swap/swap.js";
import { describeNotMoved } from "./swap/pinned.js";
import { acquireDirLock, LockTimeoutError } from "./swap/locks.js";
import { collectUsage, readUsageCache, type AccountUsage } from "./usage/collect.js";
import { limitsFileFor, readLimits, recordLimit } from "./usage/limits.js";
import { isEarlyMove, pickBest, rankAccounts, rankOne, type Candidate, type Ranked } from "./usage/rank.js";
import { describeRank } from "./usage/format.js";
import { describeError } from "./util/net.js";

export type AutoTrigger = "auto" | "limit" | "watch";

export interface AutoOptions {
  trigger: AutoTrigger;
  /** keep the current account without any request when every account's cached
   *  usage is at most this old and still ranks it best */
  maxAgeMs?: number;
  /** cap on reading usage (default 4s); on timeout nothing changes, unless the
   *  current account is known to be at a limit: then the cached numbers decide */
  timeoutMs?: number;
  /** trigger "limit" only: false when the refusal was not a plan limit (see
   *  isPlanLimit), so the usage numbers alone decide */
  planLimit?: boolean;
  /** % of the week used at which the current account is left early (default 98, #56) */
  leaveAt?: number;
  /** how long to wait for another run to finish (default: 8s after a limit, else 0) */
  lockWaitMs?: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchImpl;
  client?: TokenRefresher;
  now?: () => number;
  /** tests */
  swapImpl?: typeof realSwap;
  detectSessions?: () => Promise<string[]>;
  /** last say before the target is refreshed and installed: return a reason
   *  to defer (nothing changes, action "deferred"), or null to go ahead */
  gate?: (move: {
    from: string | null;
    to: string;
    recs: AccountRecord[];
    leavingBlocked: boolean;
    early: boolean;
    /** % of the current account's week used, when known */
    fromPct?: number;
  }) => Promise<string | null>;
}

export type AutoAction = "kept" | "swapped" | "skipped" | "deferred";

export interface AutoResult {
  action: AutoAction;
  from: string | null;
  to?: string;
  reason: string;
  /** skipped because another auto-swap holds the lock (not worth a notification) */
  busy?: boolean;
  /** the limit was on an account another run has already left: nothing to announce */
  alreadyMoved?: boolean;
  /** swapped: live sessions the swap did not reach (their env holds a credential) */
  notMoved?: { pid: number; vars: string[] }[];
}

export const DEFAULT_AUTO_TIMEOUT_MS = 4_000;
/** a limit hook must not be lost to a watcher check that started just before it */
const LIMIT_LOCK_WAIT_MS = 8_000;
const LOCK_STALE_MS = 120_000;
const LOG_MAX_BYTES = 256 * 1024;

const TIMED_OUT = Symbol("timed out");

function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

export async function autoBest(vault: Vault, active: ActiveState, opts: AutoOptions): Promise<AutoResult> {
  const env = opts.env ?? process.env;
  const home = pathsFor(env).macsubHome;
  let result: AutoResult;
  try {
    result = await decideAndSwap(vault, active, opts, env, home);
  } catch (err) {
    result = { action: "skipped", from: null, reason: `error: ${describeError(err)}` };
  }
  await appendAutoLog(home, opts.trigger, result, (opts.now ?? Date.now)());
  return result;
}

async function decideAndSwap(
  vault: Vault,
  active: ActiveState,
  opts: AutoOptions,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<AutoResult> {
  const now = opts.now ?? Date.now;
  const rankOpts = opts.leaveAt !== undefined ? { leaveAt: opts.leaveAt } : {};
  let from = await vault.activeAccount();
  const recs = await vault.list();
  if (recs.length < 2) return { action: "skipped", from, reason: "fewer than two vaulted accounts" };

  const cacheFile = pathsFor(env).usageCacheFile;
  const limitsFile = limitsFileFor(cacheFile);
  // before the lock: a swap already under way must not change whose limit this is
  const limited =
    opts.trigger === "limit" && opts.planLimit !== false && from !== null
      ? await recordLimit(limitsFile, from, await readUsageCache(cacheFile), now())
      : undefined;

  let lock;
  try {
    lock = await acquireDirLock(join(home, "auto.lock"), {
      staleMs: LOCK_STALE_MS,
      waitMs: opts.lockWaitMs ?? (opts.trigger === "limit" ? LIMIT_LOCK_WAIT_MS : 0),
    });
  } catch (err) {
    if (err instanceof LockTimeoutError) {
      return { action: "skipped", from, reason: "another auto-swap is running", busy: true };
    }
    throw err;
  }
  try {
    from = await vault.activeAccount(); // the run we waited for may have swapped
    const cachedCandidates = async (): Promise<Candidate[]> => {
      const [cache, limits] = await Promise.all([readUsageCache(cacheFile), readLimits(limitsFile)]);
      return recs.map((r) => ({
        name: r.name,
        ...(cache[r.name] ? { usage: cache[r.name]! } : {}),
        ...(limits.until[r.name] !== undefined ? { limitedUntil: limits.until[r.name]! } : {}),
      }));
    };

    // cheap path: fresh cache that still ranks the current account first
    if (opts.maxAgeMs !== undefined && from !== null) {
      const cands = await cachedCandidates();
      const fresh = cands.every((c) => c.usage !== undefined && now() - c.usage.fetchedAt <= opts.maxAgeMs!);
      if (fresh) {
        const ranked = rankAccounts(cands, now(), rankOpts);
        if (pickBest(ranked, from)?.name === from) {
          return { action: "kept", from, reason: `${from} is still best (usage checked within ${Math.round(opts.maxAgeMs / 60_000)}m)` };
        }
      }
    }

    // live read, no token refreshes (abandoning it on timeout is harmless)
    const timeoutMs = opts.timeoutMs ?? DEFAULT_AUTO_TIMEOUT_MS;
    const read = await within(
      collectUsage(vault, active, {
        refresh: false,
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        now,
      }),
      timeoutMs,
    );
    let usages: (Candidate & { error?: string })[];
    if (read === TIMED_OUT) {
      // staying is fine, unless the current account can't be used
      usages = await cachedCandidates();
      const cur = usages.find((u) => u.name === from);
      if (!cur || rankOne(cur, now(), rankOpts).tier !== "blocked") {
        return { action: "skipped", from, reason: `usage check timed out after ${timeoutMs / 1000}s` };
      }
    } else {
      usages = read;
    }
    const t = now();
    let ranked = rankAccounts(usages, t, rankOpts);
    const cur = ranked.find((r) => r.name === from);
    const curBlocked = cur?.tier === "blocked";
    /** better accounts that could not be installed, best first */
    const dead: { name: string; detail: string }[] = [];
    const needLogin = () =>
      `${dead[0]!.name} is best but its token needs a login${dead[0]!.detail}; run: macsub login ${dead[0]!.name}`;
    for (;;) {
      const best = pickBest(ranked, from);
      if (!best || best.name === from) {
        if (dead.length > 0) return { action: "skipped", from, reason: needLogin() };
        if (!best) return { action: "skipped", from, reason: `no usage data (${errorsOf(usages)})` };
        // another session's hook already left the limited account
        const moved = limited !== undefined && limited !== from;
        return { action: "kept", from, reason: `${best.name} is best (${describeRank(best, t)})`, ...(moved ? { alreadyMoved: true } : {}) };
      }

      const early = isEarlyMove(cur, best);
      // a temporary 429: `from` still works, and on-limit does not check for other running sessions
      if (early && opts.trigger === "limit") {
        return { action: "kept", from, reason: `${from} still has ${describeRank(cur!, t)}` };
      }

      if (opts.gate) {
        const why = await opts.gate({
          from,
          to: best.name,
          recs,
          leavingBlocked: curBlocked && best.tier !== "blocked",
          early,
          ...(cur?.weeklyLeft !== undefined ? { fromPct: Math.round((100 - cur.weeklyLeft) * 10) / 10 } : {}),
        });
        if (why !== null) return { action: "deferred", from, to: best.name, reason: `${best.name} is best (${describeRank(best, t)}) but ${why}` };
      }

      // the target must hold a working token before it is installed: L1 only
      const r = await refreshAccount(vault, active, best.name, opts.client ?? new OAuthClient(opts.fetchImpl), {
        ...(opts.env ? { env: opts.env } : {}),
      });
      if (r.level !== "fresh" && r.level !== "refreshed") {
        dead.push({ name: best.name, detail: r.detail ? ` (${r.detail})` : "" });
        ranked = ranked.filter((x) => x.name !== best.name);
        continue;
      }

      // recorded before the install (a late limit hook must find it), taken back if the swap fails or throws (#51)
      const res = await recordSwapAround(
        limitsFile,
        from,
        best.name,
        now(),
        () =>
          (opts.swapImpl ?? realSwap)(vault, active, best.name, {
            ...(opts.env ? { env: opts.env } : {}),
            ...(opts.detectSessions ? { detectSessions: opts.detectSessions } : {}),
          }),
        (x) => x.outcome.startsWith("failed"),
      );
      if (res.outcome.startsWith("failed")) {
        return { action: "skipped", from, reason: `swap to ${best.name} failed: ${res.outcome}${res.detail ? ` (${res.detail})` : ""}` };
      }
      const skipped = dead.map((d) => `; ${d.name} needs a login: macsub login ${d.name}`).join("");
      const pinned = res.notMoved ?? [];
      const unmoved = pinned.length > 0 ? `; ${describeNotMoved(pinned)}` : "";
      return {
        action: "swapped",
        from,
        to: best.name,
        reason: describeWhy(best, ranked, t) + skipped + unmoved,
        ...(pinned.length > 0 ? { notMoved: pinned } : {}),
      };
    }
  } finally {
    await lock.release();
  }
}

function describeWhy(best: Ranked, ranked: Ranked[], now: number): string {
  const others = ranked.filter((r) => r.name !== best.name).map((r) => `${r.name}: ${describeRank(r, now)}`);
  return `${describeRank(best, now)}${others.length ? `; ${others.join("; ")}` : ""}`;
}

function errorsOf(usages: Pick<AccountUsage, "name" | "error">[]): string {
  return usages.map((u) => `${u.name}: ${u.error ?? "no data"}`).join("; ");
}

/** ~/.macsub/auto.log: one line per decision; trimmed to its newer half past 256 KB. */
async function appendAutoLog(home: string, trigger: AutoTrigger, r: AutoResult, now: number): Promise<void> {
  const file = join(home, "auto.log");
  const line = `${new Date(now).toISOString()} ${trigger} ${r.action} ${r.from ?? "-"}${r.to ? `->${r.to}` : ""} ${r.reason}\n`;
  try {
    await appendFile(file, line, { mode: 0o600 });
    if ((await stat(file)).size > LOG_MAX_BYTES) {
      const text = await readFile(file, "utf8");
      const keep = text.slice(text.length - LOG_MAX_BYTES / 2);
      await writeFile(file, keep.slice(keep.indexOf("\n") + 1), { mode: 0o600 });
    }
  } catch {
    // logging must never break a launch or a hook
  }
}
