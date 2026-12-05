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
 * "Usable" means: not at a limit (blocked), at least LOW_WEEKLY_LEFT % of the
 * week left (else "low"), and a 5-hour window with room ("tired" accounts rank
 * after rested ones until that window resets). A week that has not started
 * yet counts as resetting a full week from now, so an account whose clock is
 * not running yet is used last and its clock starts as late as possible.
 */
import type { UsageSnapshot, UsageWindow } from "./usage.js";

const HOUR = 3_600_000;
const WEEK_MS = 168 * HOUR;
/** under this much weekly allowance left, an account ranks behind usable ones */
export const LOW_WEEKLY_LEFT = 5;
/** a 5-hour window with at least this much left does not make an account tired */
export const SESSION_COMFORT_LEFT = 25;
/** a 5-hour window resetting this soon counts as fresh */
const SESSION_RESET_SOON_MS = 30 * 60_000;
/** stay on the current account unless another's week resets this much sooner */
export const STICKY_RESET_MS = 6 * HOUR;
/** never leave a usable account for one with less than this % of its week left */
export const SWITCH_MIN_LEFT = 10;

export type Tier = "ready" | "low" | "unknown" | "blocked";

export interface Candidate {
  name: string;
  usage?: UsageSnapshot;
}

export interface Ranked {
  name: string;
  tier: Tier;
  weeklyLeft?: number;
  /** epoch ms of the weekly reset; null when the week has not started */
  weeklyResetsAt?: number | null;
  /** epoch ms the unused weekly allowance expires (an unstarted week: now + 7d) */
  deadline?: number;
  /** 5-hour window nearly spent and not about to reset */
  tired?: boolean;
  /** blocked accounts: when the limit that blocks them resets */
  availableAt?: number;
}

/** A window whose reset time has passed (a cached snapshot) is empty again. */
function current(w: UsageWindow | undefined, now: number): UsageWindow | undefined {
  if (!w) return undefined;
  return w.resetsAt !== null && w.resetsAt <= now ? { pct: 0, resetsAt: null } : w;
}

export function rankOne(c: Candidate, now: number = Date.now()): Ranked {
  const week = current(c.usage?.weekly, now);
  if (!c.usage || !week) return { name: c.name, tier: "unknown" };
  const session = current(c.usage.session, now);
  const weeklyLeft = Math.max(0, 100 - week.pct);
  const base = { name: c.name, weeklyLeft, weeklyResetsAt: week.resetsAt };

  const blockedUntil = [week, session]
    .filter((w): w is UsageWindow => w !== undefined && w.pct >= 100 && w.resetsAt !== null)
    .map((w) => w.resetsAt!);
  if (blockedUntil.length > 0) {
    return { ...base, tier: "blocked", availableAt: Math.max(...blockedUntil) };
  }

  const deadline = week.resetsAt === null ? now + WEEK_MS : week.resetsAt;
  const tired =
    session !== undefined &&
    100 - session.pct < SESSION_COMFORT_LEFT &&
    !(session.resetsAt !== null && session.resetsAt - now <= SESSION_RESET_SOON_MS);
  return { ...base, tier: weeklyLeft < LOW_WEEKLY_LEFT ? "low" : "ready", deadline, tired };
}

const TIER_ORDER: Record<Tier, number> = { ready: 0, low: 1, unknown: 2, blocked: 3 };

/** Best first: rested before tired, then soonest weekly reset, then most left. */
export function rankAccounts(cands: Candidate[], now: number = Date.now()): Ranked[] {
  return cands
    .map((c) => rankOne(c, now))
    .sort(
      (a, b) =>
        TIER_ORDER[a.tier] - TIER_ORDER[b.tier] ||
        (a.tier === "blocked"
          ? (a.availableAt ?? Infinity) - (b.availableAt ?? Infinity)
          : Number(a.tired ?? false) - Number(b.tired ?? false) ||
            (a.deadline ?? Infinity) - (b.deadline ?? Infinity) ||
            (b.weeklyLeft ?? 0) - (a.weeklyLeft ?? 0)) ||
        a.name.localeCompare(b.name),
    );
}

/**
 * The account to use. Keeps `currentName` when it is just as usable as the
 * top pick (same tier, both rested or both tired) and either its week resets
 * within STICKY_RESET_MS of the top's, or the top has under SWITCH_MIN_LEFT %
 * left: a swap restarts sessions, so it has to buy something. undefined when
 * no account has usage data.
 */
export function pickBest(ranked: Ranked[], currentName: string | null): Ranked | undefined {
  const top = ranked[0];
  if (!top || top.tier === "unknown") return undefined;
  const cur = currentName === null ? undefined : ranked.find((r) => r.name === currentName);
  if (
    cur &&
    cur !== top &&
    cur.tier === top.tier &&
    (cur.tier === "ready" || cur.tier === "low") &&
    Boolean(cur.tired) === Boolean(top.tired) &&
    ((cur.deadline ?? Infinity) - (top.deadline ?? Infinity) <= STICKY_RESET_MS ||
      (cur.tier === "ready" && (top.weeklyLeft ?? 0) < SWITCH_MIN_LEFT))
  ) {
    return cur;
  }
  return top;
}
