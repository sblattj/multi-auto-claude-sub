/**
 * "Best account" ranking. Weekly allowance is use-it-or-lose-it: whatever is
 * left at an account's weekly reset is gone. Spending the allowance that
 * expires first never wastes more than any other order (the same reason you
 * eat the food that spoils first), so the best account is the usable one whose
 * week resets SOONEST, not the one with the most left.
 *
 *   now Sat 9:30 AM
 *   A: 84% used, resets Tue 1:00 PM (75.5h)   → deadline in 75.5h  ← best
 *   B:  0% used, resets next Sat 7 AM (165.5h) → deadline in 165.5h
 *
 * Use A's last 16% before Tuesday, then B; B still has its whole week after.
 * (The old "% left per hour" score picked B: 0.60 vs 0.21, and A's 16% expired.)
 *
 * An account is left once leaveAt % of its week is used (default
 * DEFAULT_LEAVE_AT, issue #56), whatever its reset time, if another account is
 * worth moving to: a session moved before the limit carries on (when the move is
 * approved, see watch.ts), one that hits the limit stops. The last few % are not
 * worth a stop at the wall.
 *
 * A swap interrupts running sessions, so it must not land on an account that
 * stops again at once: one with under SWITCH_MIN_LEFT % of its week left is
 * only moved to when nothing better is usable. leaveAt is kept above
 * 100 - SWITCH_MIN_LEFT, so an account that was left early is not moved back to.
 * A week that has not started yet counts as resetting a full week from now, so an account whose
 * clock is not running yet is used last and its clock starts as late as possible.
 */
import type { UsageSnapshot, UsageWindow } from "./usage.js";

const HOUR = 3_600_000;
const WEEK_MS = 168 * HOUR;
/** stay on the current account unless another's week resets this much sooner */
export const STICKY_RESET_MS = 6 * HOUR;
/** do not move to an account with less than this % of its week left if another is usable */
export const SWITCH_MIN_LEFT = 10;
 /** leave an account once this % of its week is used, before it hits the limit (#56) */
export const DEFAULT_LEAVE_AT = 98;
/** the lowest leaveAt: a left account must never be a move target (SWITCH_MIN_LEFT) */
export const MIN_LEAVE_AT = 100 - SWITCH_MIN_LEFT + 1;

export interface RankOptions {
  /** % of the week used at which an account is left early (default DEFAULT_LEAVE_AT) */
  leaveAt?: number;
}

/** `--leave-at`: a percent of the week used, MIN_LEAVE_AT to 100 ("98" or "98%"). Throws otherwise. */
export function parseLeaveAt(s: string): number {
  const m = /^(\d+(?:\.\d+)?)%?$/.exec(s.trim());
  const n = m ? Number(m[1]) : NaN;
  if (!(n >= MIN_LEAVE_AT && n <= 100)) {
    throw new Error(`--leave-at must be a percent of the week used from ${MIN_LEAVE_AT} to 100, got ${JSON.stringify(s)}`);
  }
  return n;
}

/** A saved leaveAt, or the default when it is missing or out of range. */
export function resolveLeaveAt(v: unknown): number {
  return typeof v === "number" && v >= MIN_LEAVE_AT && v <= 100 ? v : DEFAULT_LEAVE_AT;
}

export type Tier = "ready" | "unknown" | "blocked";

export interface Candidate {
  name: string;
  usage?: UsageSnapshot;
  /** a session was refused on this account: blocked until then whatever the
   *  usage numbers say (see limits.ts) */
  limitedUntil?: number;
}

export interface Ranked {
  name: string;
  tier: Tier;
  weeklyLeft?: number;
  /** epoch ms of the weekly reset; null when the week has not started */
  weeklyResetsAt?: number | null;
  /** epoch ms the unused weekly allowance expires (an unstarted week: now + 7d) */
  deadline?: number;
  /** at or over leaveAt % of the week used: leave before the limit */
  nearlySpent?: boolean;
  /** blocked accounts: when the limit that blocks them resets */
  availableAt?: number;
}

/** A window whose reset time has passed (a cached snapshot) is empty again. */
function current(w: UsageWindow | undefined, now: number): UsageWindow | undefined {
  if (!w) return undefined;
  return w.resetsAt !== null && w.resetsAt <= now ? { pct: 0, resetsAt: null } : w;
}

export function rankOne(c: Candidate, now: number = Date.now(), opts: RankOptions = {}): Ranked {
  const week = current(c.usage?.weekly, now);
  const limited = c.limitedUntil !== undefined && c.limitedUntil > now ? [c.limitedUntil] : [];
  if (!c.usage || !week) {
    return limited.length > 0 ? { name: c.name, tier: "blocked", availableAt: limited[0]! } : { name: c.name, tier: "unknown" };
  }
  const weeklyLeft = Math.max(0, 100 - week.pct);
  const base = { name: c.name, weeklyLeft, weeklyResetsAt: week.resetsAt };

  const blockedUntil = week.pct >= 100 && week.resetsAt !== null ? [week.resetsAt, ...limited] : limited;
  if (blockedUntil.length > 0) {
    return { ...base, tier: "blocked", availableAt: Math.max(...blockedUntil) };
  }

  const deadline = week.resetsAt === null ? now + WEEK_MS : week.resetsAt;
  const nearlySpent = week.pct >= resolveLeaveAt(opts.leaveAt);
  return { ...base, tier: "ready", deadline, ...(nearlySpent ? { nearlySpent } : {}) };
}

const TIER_ORDER: Record<Tier, number> = { ready: 0, unknown: 1, blocked: 2 };

/** Usable accounts first, soonest weekly reset first, then most left. */
export function rankAccounts(cands: Candidate[], now: number = Date.now(), opts: RankOptions = {}): Ranked[] {
  return cands
    .map((c) => rankOne(c, now, opts))
    .sort(
      (a, b) =>
        TIER_ORDER[a.tier] - TIER_ORDER[b.tier] ||
        (a.tier === "blocked"
          ? (a.availableAt ?? Infinity) - (b.availableAt ?? Infinity)
          : (a.deadline ?? Infinity) - (b.deadline ?? Infinity) ||
            (b.weeklyLeft ?? 0) - (a.weeklyLeft ?? 0)) ||
        a.name.localeCompare(b.name),
    );
}

/** Enough left that a swap to it is worth interrupting sessions for. */
function worthMovingTo(r: Ranked): boolean {
  return r.tier === "ready" && (r.weeklyLeft ?? 0) >= SWITCH_MIN_LEFT;
}

function resetsSooner(r: Ranked, cur: Ranked): boolean {
  return (cur.deadline ?? Infinity) - (r.deadline ?? Infinity) > STICKY_RESET_MS;
}

/** The only reason to go from `cur` to `to` is that `cur` is nearly spent. It
 *  still works, so this move can wait: it must not stop running sessions. */
export function isEarlyMove(cur: Ranked | undefined, to: Ranked): boolean {
  return cur?.nearlySpent === true && !resetsSooner(to, cur);
}

/**
 * The account to use. A usable current account is only left for one worth
 * moving to, if that one's week resets more than STICKY_RESET_MS sooner or the
 * current one is nearly spent. One whose usage
 * is unknown is kept: a missing number is not a limit. A blocked one
 * is left for the first account worth moving to, else for any usable one, else
 * for one whose usage is unknown, else for whichever frees up first. undefined
 * when no account has usage data.
 */
export function pickBest(ranked: Ranked[], currentName: string | null): Ranked | undefined {
  const top = ranked[0];
  const cur = currentName === null ? undefined : ranked.find((r) => r.name === currentName);
  if (!top || (top.tier === "unknown" && cur?.tier !== "blocked")) return undefined;
  if (!cur) return top;
  const target = ranked.find(worthMovingTo);
  if (cur.tier === "blocked") return target ?? top;
  if (cur.tier === "unknown") return cur;
  return target && (cur.nearlySpent || resetsSooner(target, cur)) ? target : cur;
}
