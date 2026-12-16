import type { Vault } from "../types.js";
import { accountFileKey, writeFileAtomic } from "./store.js";
import { readUsageCache } from "../usage/collect.js";
import { limitsFileFor, renameInLimits } from "../usage/limits.js";

export interface RenameOptions {
  /** usage.json whose cached usage, and the limits.json next to it, move to
   *  the new name. Omitted: those files are left alone. */
  usageCacheFile?: string;
}

/** Rename a vaulted account: file, name field, active pointer, recorded limit
 *  and cached usage all follow. */
export async function renameAccount(vault: Vault, from: string, to: string, opts: RenameOptions = {}): Promise<void> {
  if (from === to) throw new Error(`macsub: account is already named "${from}"`);
  const rec = await vault.get(from);
  if (rec === null) throw new Error(`macsub: unknown account "${from}"`);
  const existing = await vault.get(to);
  if (existing !== null) throw new Error(`macsub: account "${to}" already exists`);
  // A different name can still map to another account's file ("b c" vs "b-c",
  // "Work" vs "work"). Check before removing the source, so nothing is lost.
  const clash = (await vault.list()).find((r) => r.name !== from && accountFileKey(r.name) === accountFileKey(to));
  if (clash) {
    throw new Error(`macsub: account "${clash.name}" already exists and is stored in the same file as "${to}"; pick another name`);
  }
  const wasActive = (await vault.activeAccount()) === from;
  await vault.remove(from);
  try {
    await vault.save({ ...rec, name: to });
  } catch (e) {
    await vault.save(rec); // put the source back
    if (wasActive) await vault.setActive(from);
    throw e;
  }
  if (wasActive) await vault.setActive(to);
  if (opts.usageCacheFile !== undefined) {
    await renameInLimits(limitsFileFor(opts.usageCacheFile), from, to);
    await renameInUsageCache(opts.usageCacheFile, from, to);
  }
}

/** usage.json has no lock (collectUsage writes it whole); a lost race only
 *  means the next live read refills the entry. */
async function renameInUsageCache(file: string, from: string, to: string): Promise<void> {
  const cache = await readUsageCache(file);
  if (!(from in cache) && !(to in cache)) return;
  const moved = cache[from];
  delete cache[from];
  delete cache[to];
  if (moved !== undefined) cache[to] = moved;
  await writeFileAtomic(file, JSON.stringify(cache, null, 2) + "\n", 0o600);
}
