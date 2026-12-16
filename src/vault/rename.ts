import type { Vault } from "../types.js";
import { accountFileKey } from "./store.js";

/** Rename a vaulted account: file, name field, and active pointer all follow. */
export async function renameAccount(vault: Vault, from: string, to: string): Promise<void> {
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
}
