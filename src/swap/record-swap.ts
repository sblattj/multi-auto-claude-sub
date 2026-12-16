/** Record a manual swap in limits.json around the swap itself. */
import { readLimits, recordSwap } from "../usage/limits.js";

/** Records `from → to` BEFORE running the swap: a session refused right after
 *  the install must already find it (LATE_HOOK_MS). When the swap fails or
 *  throws, the record is taken back so a late limit hook keeps being blamed on
 *  the account the last real swap left, not on the account still in use. */
export async function recordSwapAround<T>(
  file: string,
  from: string | null,
  to: string,
  now: number,
  run: () => Promise<T>,
  failed: (r: T) => boolean,
): Promise<T> {
  if (from === null || from === to) return run(); // recordSwap records nothing
  const prev = (await readLimits(file)).lastSwap;
  await recordSwap(file, from, to, now);
  const undo = async (): Promise<void> => {
    try {
      const cur = (await readLimits(file)).lastSwap;
      // a newer swap was recorded meanwhile: it stays
      if (!cur || cur.from !== from || cur.to !== to || cur.at !== now) return;
      // the previous swap back; with none, a stamp at 0 is long past LATE_HOOK_MS
      if (prev) await recordSwap(file, prev.from, prev.to, prev.at);
      else await recordSwap(file, from, to, 0);
    } catch {
      /* bookkeeping only: never hides the swap's own result */
    }
  };
  let r: T;
  try {
    r = await run();
  } catch (e) {
    await undo();
    throw e;
  }
  if (failed(r)) await undo();
  return r;
}
