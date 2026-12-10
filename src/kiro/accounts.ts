/** Kiro account flows: add (vault the live login), swap (install another
 * vaulted one), toggle (bare swap with two accounts). Mirrors the Claude swap:
 * the live login is the truth for the outgoing account (Kiro rotates tokens in
 * place), and a login made outside macsub is never filed under the wrong name. */

import { type KiroLogin, type KiroStore, hasLogin, sameLogin, accessExpiry } from "./store.js";
import type { KiroIdentity, KiroRecord, KiroVault } from "./vault.js";
import type { DetectSessions, Whoami } from "./cli-probe.js";

export interface KiroDeps {
  store: KiroStore;
  vault: KiroVault;
  whoami: Whoami;
  detectSessions: DetectSessions;
  now?: () => number;
  /** wait before re-reading the live rows after a swap (default 1500ms) */
  recheckMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function sameIdentity(a: KiroIdentity | null, b: KiroIdentity | null): boolean {
  if (!a || !b) return false;
  if (a.email.toLowerCase() !== b.email.toLowerCase()) return false;
  return !a.provider || !b.provider || a.provider.toLowerCase() === b.provider.toLowerCase();
}

function describe(id: KiroIdentity | null): string {
  if (!id) return "unknown account";
  return id.provider ? `${id.email} via ${id.provider}` : id.email;
}

export interface AddResult {
  record: KiroRecord;
  warnings: string[];
}

export async function kiroAdd(deps: KiroDeps, name: string): Promise<AddResult> {
  const live = await deps.store.read();
  if (!hasLogin(live)) throw new Error("no Kiro login found: run `kiro-cli login` first, then `macsub kiro add <name>`");
  const warnings: string[] = [];
  let identity: KiroIdentity | null = null;
  try {
    identity = await deps.whoami();
  } catch (e) {
    warnings.push(`could not read who is logged in (${(e as Error).message}); vaulted without an email, so swaps can't verify it`);
  }
  const existing = await deps.vault.get(name);
  if (existing?.identity && identity && !sameIdentity(existing.identity, identity)) {
    warnings.push(`"${name}" held ${describe(existing.identity)}; replaced it with ${describe(identity)}`);
  }
  for (const other of await deps.vault.list()) {
    if (other.name !== name && sameIdentity(other.identity, identity)) {
      warnings.push(`the same account is also vaulted as "${other.name}"`);
    }
  }
  const record: KiroRecord = { kind: "kiro", name, login: live, identity, savedAt: (deps.now ?? Date.now)() };
  await deps.vault.save(record);
  await deps.vault.setActive(name);
  return { record, warnings };
}

export interface SwapOpts {
  /** swap even when the live login can't be matched to a vaulted account; the live login is NOT saved */
  discardLive?: boolean;
}

export interface KiroSwapResult {
  from: string | null;
  to: string;
  /** vaulted account the live login was saved back into, if any */
  savedLiveAs: string | null;
  alreadyActive: boolean;
  /** pids of running `kiro-cli chat` sessions */
  runningSessions: number[];
  /** when running sessions' current token expires: they read the new login at
   *  their next refresh, shortly before this (epoch ms), or null if unknown */
  runningMoveBy: number | null;
  warnings: string[];
}

/** which vaulted account the live login belongs to */
async function ownerOf(deps: KiroDeps, live: KiroLogin, recs: KiroRecord[], active: string | null, discardLive: boolean): Promise<KiroRecord | null> {
  const exact = recs.find((r) => sameLogin(r.login, live));
  if (exact) return exact;
  let id: KiroIdentity;
  try {
    id = await deps.whoami();
  } catch (e) {
    if (discardLive) return null;
    throw new Error(
      `can't tell which account the live Kiro login belongs to (${(e as Error).message}), so it was not saved or replaced. ` +
        "Fix kiro-cli whoami, or `macsub kiro add <name>` it, or pass --discard-live to swap without saving it",
    );
  }
  const matches = recs.filter((r) => sameIdentity(r.identity, id));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    const act = matches.find((r) => r.name === active);
    if (act) return act;
    if (discardLive) return null;
    throw new Error(`the live Kiro login (${describe(id)}) is vaulted under several names (${matches.map((r) => r.name).join(", ")}); remove the extras with macsub kiro rm`);
  }
  if (discardLive) return null;
  throw new Error(
    `the live Kiro login (${describe(id)}) is not vaulted, so the swap stopped before replacing it. ` +
      "Save it with `macsub kiro add <name>` first, or pass --discard-live to drop it",
  );
}

export async function kiroSwap(deps: KiroDeps, toName: string, opts: SwapOpts = {}): Promise<KiroSwapResult> {
  return swapAttempt(deps, toName, opts, 1);
}

async function swapAttempt(deps: KiroDeps, toName: string, opts: SwapOpts, attempt: number): Promise<KiroSwapResult> {
  const recs = await deps.vault.list();
  const target = recs.find((r) => r.name === toName);
  if (!target) throw new Error(`no vaulted Kiro account named "${toName}" (vaulted: ${recs.map((r) => r.name).join(", ") || "none"})`);
  const from = await deps.vault.activeAccount();
  const warnings: string[] = [];
  const live = await deps.store.read();

  let savedLiveAs: string | null = null;
  let runningMoveBy: number | null = null;
  if (hasLogin(live)) {
    runningMoveBy = accessExpiry(live);
    const owner = await ownerOf(deps, live, recs, from, opts.discardLive === true);
    if (owner === null) {
      warnings.push("the live Kiro login was not saved (--discard-live)");
    } else {
      if (!sameLogin(owner.login, live)) {
        await deps.vault.save({ ...owner, login: live, savedAt: (deps.now ?? Date.now)() });
      }
      savedLiveAs = owner.name;
      if (owner.name === toName) {
        await deps.vault.setActive(toName);
        return { from, to: toName, savedLiveAs, alreadyActive: true, runningSessions: [], runningMoveBy: null, warnings };
      }
    }
  }

  await deps.store.write(target.login);
  // A running session that was mid-refresh may write the old account back;
  // look again shortly and redo the swap once if it did.
  await (deps.sleep ?? defaultSleep)(deps.recheckMs ?? 1500);
  const after = await deps.store.read();
  if (!after || !sameLogin(after, target.login)) {
    if (attempt >= 2) throw new Error("Kiro rewrote its login twice during the swap; run `macsub kiro swap` again once Kiro is idle");
    return swapAttempt(deps, toName, opts, attempt + 1);
  }
  await deps.vault.setActive(toName);
  let runningSessions: number[] = [];
  try {
    runningSessions = await deps.detectSessions();
  } catch {
    /* best effort */
  }
  return { from, to: toName, savedLiveAs, alreadyActive: false, runningSessions, runningMoveBy, warnings };
}

/** bare `macsub kiro swap`: with exactly two vaulted accounts, the other one */
export async function kiroToggleTarget(vault: KiroVault): Promise<string> {
  const recs = await vault.list();
  if (recs.length !== 2) {
    throw new Error(
      recs.length === 0
        ? "no Kiro accounts vaulted: `macsub kiro add <name>` first"
        : `bare swap needs exactly two Kiro accounts (vaulted: ${recs.map((r) => r.name).join(", ")}); name one: macsub kiro swap <name>`,
    );
  }
  const active = await vault.activeAccount();
  return recs.find((r) => r.name !== active)!.name;
}
