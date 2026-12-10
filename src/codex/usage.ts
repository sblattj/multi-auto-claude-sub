/** ChatGPT plan limits for Codex: the endpoint Codex's /status reads
 * (codex-rs/backend-client: GET {chatgpt base}/wham/usage with the bearer
 * token and a chatgpt-account-id header). rate_limit carries a short window
 * (5 hours) and a weekly one, each {used_percent, limit_window_seconds,
 * reset_after_seconds, reset_at}. macsub picks them by length, not by the
 * primary/secondary slot, and ranks accounts with the same rule as Claude
 * accounts (usage/rank.ts). */

import type { Candidate } from "../usage/rank.js";
import type { UsageSnapshot, UsageWindow } from "../usage/usage.js";
import { type CodexFetch, defaultFetch } from "./oauth.js";

export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const TIMEOUT_MS = 10_000;
/** a window this long or longer is the weekly one */
const WEEKLY_MIN_SECONDS = 3 * 86_400;

export interface CodexWindow extends UsageWindow {
  windowSeconds: number | null;
}

export interface CodexUsage {
  fetchedAt: number;
  plan: string | null;
  /** the short (5h) window */
  short?: CodexWindow;
  /** the weekly window */
  weekly?: CodexWindow;
  limitReached: boolean;
  /** credits balance text when the plan has credits */
  credits?: string;
}

export class CodexUsageHttpError extends Error {
  constructor(readonly status: number) {
    super(status === 401 || status === 403 ? `ChatGPT refused the token (HTTP ${status})` : `usage request failed (HTTP ${status})`);
    this.name = "CodexUsageHttpError";
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function windowOf(v: unknown, now: number): CodexWindow | undefined {
  if (!isObj(v)) return undefined;
  const pct = num(v.used_percent);
  if (pct === undefined) return undefined;
  const at = num(v.reset_at);
  const after = num(v.reset_after_seconds);
  const resetsAt = at !== undefined ? at * 1000 : after !== undefined ? now + after * 1000 : null;
  return { pct, resetsAt, windowSeconds: num(v.limit_window_seconds) ?? null };
}

export function parseCodexUsage(json: unknown, now: number): CodexUsage {
  if (!isObj(json)) throw new Error("usage response is not a JSON object");
  const rl = isObj(json.rate_limit) ? json.rate_limit : {};
  const wins = [windowOf(rl.primary_window, now), windowOf(rl.secondary_window, now)].filter((w): w is CodexWindow => !!w);
  const out: CodexUsage = {
    fetchedAt: now,
    plan: typeof json.plan_type === "string" ? json.plan_type : null,
    limitReached: rl.limit_reached === true || rl.allowed === false,
  };
  for (const w of wins) {
    const weekly = w.windowSeconds !== null ? w.windowSeconds >= WEEKLY_MIN_SECONDS : false;
    if (weekly && !out.weekly) out.weekly = w;
    else if (!weekly && !out.short) out.short = w;
  }
  // no lengths given: the secondary slot is the weekly one
  if (!out.weekly && wins.length === 2 && wins.every((w) => w.windowSeconds === null)) {
    out.short = wins[0]!;
    out.weekly = wins[1]!;
  }
  if (isObj(json.credits) && json.credits.has_credits === true) {
    const credits = json.credits.unlimited === true ? "unlimited" : typeof json.credits.balance === "string" ? json.credits.balance : null;
    if (credits !== null) out.credits = credits;
  }
  return out;
}

export async function fetchCodexUsage(accessToken: string, accountId: string, fetchImpl: CodexFetch = defaultFetch, now: () => number = Date.now): Promise<CodexUsage> {
  const res = await fetchImpl(CODEX_USAGE_URL, {
    method: "GET",
    headers: { authorization: `Bearer ${accessToken}`, "chatgpt-account-id": accountId, accept: "application/json", "user-agent": "codex-cli" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new CodexUsageHttpError(res.status);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("usage response is not valid JSON");
  }
  return parseCodexUsage(json, now());
}

/** the weekly window feeds rank.ts; a spent window blocks the account until it resets */
export function toCandidate(name: string, u: CodexUsage | undefined): Candidate {
  if (!u) return { name };
  const snap: UsageSnapshot = { fetchedAt: u.fetchedAt, scoped: [] };
  if (u.weekly) snap.weekly = { pct: u.weekly.pct, resetsAt: u.weekly.resetsAt };
  // a window at 100 % blocks until it resets (the latest, when both are spent).
  // The server saying the limit is reached with no window at 100 % blocks until
  // the soonest reset it reports; the next usage read decides again.
  const wins = [u.short, u.weekly].filter((w): w is CodexWindow => !!w && w.resetsAt !== null);
  const spent = wins.filter((w) => w.pct >= 100).map((w) => w.resetsAt!);
  const until = spent.length > 0 ? Math.max(...spent) : u.limitReached && wins.length > 0 ? Math.min(...wins.map((w) => w.resetsAt!)) : null;
  return { name, usage: snap, ...(until !== null ? { limitedUntil: until } : {}) };
}
