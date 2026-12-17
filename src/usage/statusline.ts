/**
 * Claude Code status line segment: every account's weekly usage from the
 * cache, e.g. "7d alpha* 84% · beta 0%", plus "→ beta" when another
 * account is the better pick. Rendering never touches the network or the
 * keychain; a stale cache is refreshed by a detached background process.
 */
import { spawn } from "node:child_process";
import { readdir, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { UsageSnapshot } from "./usage.js";
import { pickBest, rankAccounts } from "./rank.js";
import { fmtDuration } from "./format.js";

/** refresh the cache in the background once it is older than this */
export const STATUSLINE_REFRESH_MS = 10 * 60_000;
/** dim the numbers and show their age past this */
const STALE_MS = 30 * 60_000;

export interface StatuslineInput {
  names: string[];
  activeName: string | null;
  cache: Record<string, UsageSnapshot>;
  /** account name → blocked until, from limits.json */
  limits?: Record<string, number>;
  now: number;
  color: boolean;
  /** the watcher's leave-at line (default 98) */
  leaveAt?: number;
}

const ANSI = {
  reset: "\x1b[0m",
  label: "\x1b[38;5;242m",
  ok: "\x1b[38;5;114m",
  warn: "\x1b[38;5;179m",
  crit: "\x1b[1;38;5;203m",
  dim: "\x1b[38;5;240m",
};

/** A window whose reset passed counts as 0 (the cache predates the reset). */
function pctNow(w: { pct: number; resetsAt: number | null } | undefined, now: number): number | undefined {
  if (!w) return undefined;
  return w.resetsAt !== null && w.resetsAt <= now ? 0 : w.pct;
}

export function renderStatusline(inp: StatuslineInput): string {
  const paint = (code: string, s: string) => (inp.color ? `${code}${s}${ANSI.reset}` : s);
  if (inp.names.length === 0) return "";
  const parts: string[] = [];
  let oldest = inp.now;
  for (const name of inp.names) {
    const u = inp.cache[name];
    const label = name === inp.activeName ? `${name}*` : name;
    if (!u) {
      parts.push(`${label} ?`);
      continue;
    }
    oldest = Math.min(oldest, u.fetchedAt);
    const w = pctNow(u.weekly, inp.now);
    const text = w === undefined ? "?" : `${Math.round(w)}%`;
    const used = w ?? 0;
    const code = inp.now - u.fetchedAt > STALE_MS ? ANSI.dim : used >= 85 ? ANSI.crit : used >= 60 ? ANSI.warn : ANSI.ok;
    parts.push(`${label} ${paint(code, text)}`);
  }
  let out = `${paint(ANSI.label, "7d")} ${parts.join(" · ")}`;
  const ranked = rankAccounts(
    inp.names.map((name) => ({
      name,
      ...(inp.cache[name] ? { usage: inp.cache[name] } : {}),
      ...(inp.limits?.[name] !== undefined ? { limitedUntil: inp.limits[name] } : {}),
    })),
    inp.now,
    inp.leaveAt !== undefined ? { leaveAt: inp.leaveAt } : {},
  );
  const best = pickBest(ranked, inp.activeName);
  if (best && best.name !== inp.activeName) out += ` ${paint(ANSI.warn, `→ ${best.name}`)}`;
  if (inp.now - oldest > STALE_MS) out += ` ${paint(ANSI.dim, `(${fmtDuration(inp.now - oldest)} old)`)}`;
  return out;
}

/** true when some account has no snapshot or one older than STATUSLINE_REFRESH_MS */
export function needsRefresh(names: string[], cache: Record<string, UsageSnapshot>, now: number): boolean {
  return names.some((n) => {
    const s = cache[n];
    return s === undefined || now - s.fetchedAt > STATUSLINE_REFRESH_MS;
  });
}

export type RefreshSpawner = (execPath: string, args: string[]) => void;

const realSpawner: RefreshSpawner = (execPath, args) => {
  const child = spawn(execPath, args, { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
};

/** Claim the refresh slot: at most one caller per stale window gets true.
 *  Callers that saw the same stale mtime race to create one claim file named
 *  after it (O_EXCL), so only one of them wins; the winner then stamps the
 *  marker, and later callers see it fresh. Claims of older windows are removed. */
async function claimRefreshSlot(markerFile: string, now: number): Promise<boolean> {
  let mtime: number;
  try {
    mtime = (await stat(markerFile)).mtimeMs;
  } catch {
    try {
      await writeFile(markerFile, "", { mode: 0o600, flag: "wx" });
      await utimes(markerFile, new Date(now), new Date(now));
      return true;
    } catch {
      return false; // another status line created it first
    }
  }
  if (now - mtime < STATUSLINE_REFRESH_MS) return false;
  const prefix = `${basename(markerFile)}.claim-`;
  const claim = `${prefix}${Math.round(mtime)}`;
  const claimFile = join(dirname(markerFile), claim);
  try {
    await writeFile(claimFile, "", { mode: 0o600, flag: "wx" });
  } catch {
    // another status line claimed this window. A claim older than the window
    // means its owner died before stamping the marker: drop it so a later
    // status line can claim (not this one, to keep the claim single-winner).
    try {
      if (now - (await stat(claimFile)).mtimeMs >= STATUSLINE_REFRESH_MS) await unlink(claimFile);
    } catch {
      /* gone already */
    }
    return false;
  }
  await utimes(markerFile, new Date(now), new Date(now));
  try {
    for (const f of await readdir(dirname(markerFile))) {
      if (f.startsWith(prefix) && f !== claim) await unlink(join(dirname(markerFile), f)).catch(() => {});
    }
  } catch {
    /* leftover claims are harmless */
  }
  return true;
}

/**
 * Start `macsub usage --refresh-cache` detached, at most once per
 * STATUSLINE_REFRESH_MS across every session's status line (marker mtime).
 */
export async function spawnBackgroundRefresh(
  markerFile: string,
  now: number,
  argv: string[] = process.argv,
  spawnRefresher: RefreshSpawner = realSpawner,
): Promise<boolean> {
  try {
    if (!(await claimRefreshSlot(markerFile, now))) return false;
  } catch {
    return false;
  }
  const script = argv[1];
  if (!script) return false;
  spawnRefresher(process.execPath, [script, "usage", "--refresh-cache"]);
  return true;
}
