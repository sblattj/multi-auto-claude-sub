/** Record a manual swap in limits.json around the swap itself. */
import { recordSwap } from "../usage/limits.js";

/** Records `from → to` BEFORE running the swap: a session refused right after
 *  the install must already find it (LATE_HOOK_MS). */
export async function recordSwapAround<T>(
  file: string,
  from: string | null,
  to: string,
  now: number,
  run: () => Promise<T>,
  _failed: (r: T) => boolean,
): Promise<T> {
  await recordSwap(file, from, to, now);
  return run();
}
