/** The watcher's saved settings (config.json, key `watch`), read without
 *  loading the watcher itself: the status line needs `leaveAt`. */
import { pathsFor } from "./paths.js";
import { readVaultConfig } from "./vault/store.js";
import type { LeaveVia, LivePolicy } from "./watch.js";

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

export async function readWatchConfig(env: NodeJS.ProcessEnv = process.env): Promise<WatchConfig> {
  const cfg = await readVaultConfig(pathsFor(env).macsubHome);
  const w = cfg.watch;
  return typeof w === "object" && w !== null && !Array.isArray(w) ? (w as WatchConfig) : {};
}
