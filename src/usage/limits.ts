/**
 * Limits that were actually hit, next to the usage cache (~/.macsub/limits.json).
 *
 * The usage numbers can lag behind a refusal, come from the cache, or miss a
 * per-model limit. A StopFailure hook is better evidence: the account was just
 * refused. It counts as blocked until the per-model limit resets when that is
 * the one that was spent, else for LIMIT_FALLBACK_MS. After that the usage
 * numbers decide again.
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { acquireDirLock } from "../swap/locks.js";
import { writeFileAtomic } from "../vault/store.js";
import type { UsageSnapshot } from "./usage.js";

/** how long a limit counts when no spent per-model limit explains it */
export const LIMIT_FALLBACK_MS = 60 * 60_000;
/** a limit reported this soon after a swap belongs to the account just left */
export const LATE_HOOK_MS = 2 * 60_000;

export interface LimitState {
  /** account name → epoch ms until which it counts as blocked */
  until: Record<string, number>;
  /** the last automatic or manual swap, to attribute late hooks */
  lastSwap?: { from: string; to: string; at: number };
}

export const limitsFileFor = (usageCacheFile: string): string => join(dirname(usageCacheFile), "limits.json");

export async function readLimits(file: string): Promise<LimitState> {
  try {
    const obj = JSON.parse(await readFile(file, "utf8")) as Partial<LimitState> | null;
    const until: Record<string, number> = {};
    for (const [k, v] of Object.entries(obj?.until ?? {})) if (typeof v === "number") until[k] = v;
    const s = obj?.lastSwap;
    const ok = s && typeof s.from === "string" && typeof s.to === "string" && typeof s.at === "number";
    return { until, ...(ok ? { lastSwap: s } : {}) };
  } catch {
    return { until: {} };
  }
}

/** Read, change and write under a short lock: several sessions can hit a limit at once. */
async function update(file: string, change: (s: LimitState) => LimitState): Promise<void> {
  try {
    const lock = await acquireDirLock(`${file}.lock`, { staleMs: 10_000, waitMs: 2_000, pollMs: 20 });
    try {
      await writeFileAtomic(file, JSON.stringify(change(await readLimits(file)), null, 2) + "\n", 0o600);
    } finally {
      await lock.release();
    }
  } catch {
    // losing this only means falling back to the usage numbers
  }
}

/**
 * Claude Code reports every 429 as `rate_limit`: a spent plan limit ("You've hit
 * your ..."), but also a short server-side throttle ("API Error: ... not your
 * usage limit", "Opus is experiencing high load") and a model that needs usage
 * credits. Only the first says the account is used up. No text: assume it is.
 */
export function isPlanLimit(message: string | undefined): boolean {
  return !/^API Error|experiencing high load|requires usage credits/i.test(message?.trim() ?? "");
}

function blockedUntil(u: UsageSnapshot | undefined, now: number): number {
  const scoped = (u?.scoped ?? []).filter((l) => l.pct >= 100 && l.resetsAt !== null && l.resetsAt > now);
  return scoped.length > 0 ? Math.min(...scoped.map((l) => l.resetsAt!)) : now + LIMIT_FALLBACK_MS;
}

/** Call before the swap, so a hook that fires during it is attributed right. */
export async function recordSwap(file: string, from: string | null, to: string, now: number): Promise<void> {
  if (from === null || from === to) return;
  await update(file, (s) => ({ ...s, lastSwap: { from, to, at: now } }));
}

/** Record that a session was refused while `active` was the login. Returns the
 *  account the limit belongs to. */
export async function recordLimit(
  file: string,
  active: string,
  cache: Record<string, UsageSnapshot>,
  now: number,
): Promise<string> {
  let name = active;
  await update(file, (state) => {
    const s = state.lastSwap;
    if (s && s.to === active && now - s.at < LATE_HOOK_MS) name = s.from;
    const until = Object.fromEntries(Object.entries(state.until).filter(([, v]) => v > now));
    until[name] = blockedUntil(cache[name], now);
    return { ...state, until };
  });
  return name;
}

/** An account was renamed: its recorded limit and the last swap follow it.
 *  A leftover entry under the new name is stale (no account had that name). */
export async function renameInLimits(file: string, from: string, to: string): Promise<void> {
  const cur = await readLimits(file);
  const s = cur.lastSwap;
  if (!(from in cur.until) && !(to in cur.until) && !(s && (s.from === from || s.to === from))) return;
  await update(file, (state) => {
    const until = { ...state.until };
    const moved = until[from];
    delete until[from];
    delete until[to];
    if (moved !== undefined) until[to] = moved;
    const ls = state.lastSwap;
    const swap = (n: string) => (n === from ? to : n);
    return { ...state, until, ...(ls ? { lastSwap: { ...ls, from: swap(ls.from), to: swap(ls.to) } } : {}) };
  });
}
