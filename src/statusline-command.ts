/**
 * `macsub statusline`. Keep its imports small: nothing here may reach the
 * network, OAuth, sign-in or watcher code (test/statusline-load.test.ts).
 */
import { join } from "node:path";
import { pathsFor } from "./paths.js";
import { createVault } from "./vault/store.js";
import { readUsageCache } from "./usage/cache.js";
import { limitsFileFor, readLimits } from "./usage/limits.js";
import { resolveLeaveAt } from "./usage/rank.js";
import { needsRefresh, renderStatusline, spawnBackgroundRefresh } from "./usage/statusline.js";
import { readWatchConfig, type WatchConfig } from "./watch-config.js";

export async function runStatusline(): Promise<number> {
  const vault = createVault();
  try {
    const p = pathsFor();
    const [recs, activeName, cache, limits] = await Promise.all([
      vault.list(),
      vault.activeAccount(),
      readUsageCache(p.usageCacheFile),
      readLimits(limitsFileFor(p.usageCacheFile)),
    ]);
    const names = recs.map((r) => r.name);
    const now = Date.now();
    // the watcher's leave-at line, so the status line agrees with it
    const leaveAt = resolveLeaveAt((await readWatchConfig().catch((): WatchConfig => ({}))).leaveAt);
    process.stdout.write(renderStatusline({ names, activeName, cache, limits: limits.until, now, color: !process.env.NO_COLOR, leaveAt }));
    if (names.length > 0 && needsRefresh(names, cache, now)) {
      await spawnBackgroundRefresh(join(p.macsubHome, ".usage-refresh"), now);
    }
  } catch {
    /* a status line prints nothing rather than an error */
  }
  return 0;
}
