/** Kiro account flows: add (vault the live login), swap (install another
 * vaulted one), logout (clear the live login locally), toggle (bare swap with
 * two accounts). Mirrors the Claude swap: the live login is the truth for the
 * outgoing account (Kiro rotates tokens in place), a login made outside macsub
 * is never filed under the wrong name, and a token Kiro rotates while macsub
 * works is saved, never overwritten unseen. */

import {
  EMPTY_LOGIN,
  KiroChangedError,
  type KiroLogin,
  accessExpiry,
  hasLogin,
  pickMethods,
  sameLogin,
  tokenMethods,
} from "./store.js";
import type { KiroStore } from "./store.js";
import { checkKiroName, type KiroIdentity, type KiroRecord, type KiroVault } from "./vault.js";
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

/** times a write is retried when Kiro changes the rows under it */
const MAX_TRIES = 3;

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

function stamp(deps: KiroDeps, rec: KiroRecord, login: KiroLogin): KiroRecord {
  return { ...rec, login, savedAt: (deps.now ?? Date.now)() };
}

/* ---------------------------------------------------------------- add */

export interface AddOpts {
  /** replace a saved account that holds a different (or unknown) login */
  force?: boolean;
}

export interface AddResult {
  record: KiroRecord;
  warnings: string[];
}

export async function kiroAdd(deps: KiroDeps, name: string, opts: AddOpts = {}): Promise<AddResult> {
  checkKiroName(name);
  return deps.vault.withLock(async () => {
    const warnings: string[] = [];
    // whoami first: it may refresh the token, and the rows read after it are the newest
    let identity: KiroIdentity | null = null;
    let whoamiErr: string | null = null;
    try {
      identity = await deps.whoami();
    } catch (e) {
      whoamiErr = (e as Error).message;
    }
    const live = await deps.store.read();
    if (!hasLogin(live)) throw new Error("no Kiro login found: run `kiro-cli login` first, then `macsub kiro add <name>`");
    if (tokenMethods(live).length > 1) {
      throw new Error(`the live Kiro login has tokens for ${tokenMethods(live).join(" and ")}; sign in again with kiro-cli login first`);
    }
    const existing = await deps.vault.get(name);
    if (existing && !opts.force && !sameLogin(existing.login, live)) {
      if (existing.identity && identity && !sameIdentity(existing.identity, identity)) {
        throw new Error(`"${name}" holds ${describe(existing.identity)}, but the live login is ${describe(identity)}; pick another name, or --force to replace it`);
      }
      if (!existing.identity || !identity) {
        throw new Error(`"${name}" is already saved and macsub can't confirm the live login is the same account; --force to replace it`);
      }
    }
    if (whoamiErr) warnings.push(`could not read who is logged in (${whoamiErr}); saved without an email, so swaps can't verify it`);
    for (const other of await deps.vault.list()) {
      if (other.name !== name && sameIdentity(other.identity, identity)) warnings.push(`the same account is also saved as "${other.name}"`);
    }
    const record: KiroRecord = { kind: "kiro", name, login: live, identity, savedAt: (deps.now ?? Date.now)() };
    await deps.vault.save(record);
    await deps.vault.setActive(name);
    return { record, warnings };
  });
}

/* ---------------------------------------------------- the outgoing login */

interface Outgoing {
  /** live rows when read (null: no live login) */
  live: KiroLogin | null;
  /** the account they belong to (null: none, or not saved with --discard-live) */
  owner: KiroRecord | null;
}

/** Read the live login and work out whose it is; save it into that account
 *  when the saved copy is older. Refuses (nothing written) when the owner is
 *  unknown, unless discardLive. */
async function saveOutgoing(deps: KiroDeps, active: string | null, discardLive: boolean, warnings: string[]): Promise<Outgoing> {
  let live = await deps.store.read();
  if (!hasLogin(live)) return { live, owner: null };
  const recs = await deps.vault.list();
  const exact = recs.find((r) => sameLogin(r.login, live!));
  if (exact) return { live, owner: exact };

  const drop = (why: string): Outgoing => {
    if (!discardLive) throw new Error(why);
    warnings.push("the live Kiro login was not saved (--discard-live)");
    return { live, owner: null };
  };
  if (tokenMethods(live).length > 1) {
    return drop(
      `the live Kiro login has tokens for more than one sign-in method (${tokenMethods(live).join(", ")}), so macsub can't tell which account it is. ` +
        "Sign in again with kiro-cli login, or pass --discard-live to swap without saving it",
    );
  }
  let id: KiroIdentity;
  try {
    id = await deps.whoami();
  } catch (e) {
    return drop(
      `can't tell which account the live Kiro login belongs to (${(e as Error).message}), so nothing was saved or replaced. ` +
        "Fix kiro-cli whoami, or `macsub kiro add <name>` it, or pass --discard-live to swap without saving it",
    );
  }
  // whoami may have refreshed the token: the rows read now are the newest
  live = await deps.store.read();
  if (!hasLogin(live)) return { live, owner: null };
  const matches = recs.filter((r) => sameIdentity(r.identity, id));
  let owner: KiroRecord | undefined = matches.length === 1 ? matches[0] : matches.find((r) => r.name === active);
  if (!owner) {
    return drop(
      matches.length > 1
        ? `the live Kiro login (${describe(id)}) is saved under several names (${matches.map((r) => r.name).join(", ")}); remove the extras with macsub kiro rm`
        : `the live Kiro login (${describe(id)}) is not saved, so nothing was replaced. Save it with \`macsub kiro add <name>\` first, or pass --discard-live to drop it`,
    );
  }
  if (!sameLogin(owner.login, live)) {
    owner = stamp(deps, owner, live);
    await deps.vault.save(owner);
  }
  return { live, owner };
}

/* ---------------------------------------------------------------- swap */

export interface SwapOpts {
  /** swap even when the live login can't be matched to a saved account; the live login is NOT saved */
  discardLive?: boolean;
}

export interface KiroSwapResult {
  /** account whose login was live before the swap (null: none or unknown) */
  from: string | null;
  to: string;
  /** saved account the live login was saved back into, if any */
  savedLiveAs: string | null;
  alreadyActive: boolean;
  /** pids of running `kiro-cli chat` sessions */
  runningSessions: number[];
  /** when running sessions' current token expires: they read the new login at
   *  their next refresh, shortly before this (epoch ms), or null if unknown */
  runningMoveBy: number | null;
  warnings: string[];
}

export async function kiroSwap(deps: KiroDeps, toName: string, opts: SwapOpts = {}): Promise<KiroSwapResult> {
  return deps.vault.withLock(() => swapLocked(deps, toName, opts));
}

async function swapLocked(deps: KiroDeps, toName: string, opts: SwapOpts): Promise<KiroSwapResult> {
  let target = await deps.vault.get(toName);
  if (!target) {
    const names = (await deps.vault.list()).map((r) => r.name);
    throw new Error(`no saved Kiro account named "${toName}" (saved: ${names.join(", ") || "none"})`);
  }
  const active = await deps.vault.activeAccount();
  const warnings: string[] = [];

  // 1. save the outgoing login, then install the target over exactly the rows we read
  let out: Outgoing;
  for (let tries = 1; ; tries++) {
    out = await saveOutgoing(deps, active, opts.discardLive === true, warnings);
    if (out.owner?.name === toName) {
      await deps.vault.setActive(toName);
      return { from: toName, to: toName, savedLiveAs: toName, alreadyActive: true, runningSessions: [], runningMoveBy: null, warnings };
    }
    try {
      await deps.store.write(target.login, out.live ?? EMPTY_LOGIN);
      break;
    } catch (e) {
      if (!(e instanceof KiroChangedError) || tries >= MAX_TRIES) throw e;
    }
  }
  const owner = out.owner;
  const runningMoveBy = out.live && hasLogin(out.live) ? accessExpiry(out.live) : null;

  // 2. a running session may have been refreshing when we wrote: look again
  //    shortly. Rows of a method the target doesn't use are the old login
  //    written back; rows of the target's methods are its own refresh (or, when
  //    both accounts use one method, either: whoami decides).
  let installed = target.login;
  const tm = tokenMethods(target.login);
  const sharesMethod = owner !== null && tokenMethods(owner.login).some((m) => tm.includes(m));
  for (let rewrites = 0; ; ) {
    await (deps.sleep ?? defaultSleep)(deps.recheckMs ?? 1500);
    const after = await deps.store.read();
    if (after && sameLogin(after, installed)) break;
    if (!after) throw new Error(`the Kiro database disappeared during the swap (${deps.store.dbPath})`);
    const foreign = pickMethods(after.auth, tm, false);
    const own = pickMethods(after.auth, tm, true);
    let next: KiroLogin;
    if (Object.keys(foreign).length > 0) {
      const back: KiroLogin = { auth: foreign, state: out.live?.state ?? {} };
      if (owner) await deps.vault.save(stamp(deps, (await deps.vault.get(owner.name)) ?? owner, back));
      else warnings.push("Kiro wrote the old login back during the swap; it was not saved (--discard-live)");
      next = hasLogin({ auth: own, state: {} }) ? { auth: own, state: installed.state } : installed;
      if (!sameLogin(next, installed)) {
        target = stamp(deps, target, next);
        await deps.vault.save(target);
      }
    } else {
      let isTarget = !sharesMethod;
      if (sharesMethod) {
        let id: KiroIdentity;
        try {
          id = await deps.whoami();
        } catch (e) {
          throw new Error(
            `macsub wrote "${toName}" into Kiro, then Kiro changed the login again and kiro-cli whoami failed (${(e as Error).message}). ` +
              "The new rows were left in place and the active account was not changed; check with macsub kiro current",
          );
        }
        if (sameIdentity(id, target.identity)) isTarget = true;
        else if (owner && sameIdentity(id, owner.identity)) isTarget = false;
        else {
          throw new Error(
            `macsub wrote "${toName}" into Kiro, then Kiro wrote a login back that is neither "${toName}" nor "${owner?.name ?? "?"}" (${describe(id)}). ` +
              "It was left in place and the active account was not changed; check with macsub kiro current",
          );
        }
      }
      if (isTarget) {
        // the new account's own session refreshed it: keep that copy
        target = stamp(deps, target, after);
        await deps.vault.save(target);
        installed = after;
        break;
      }
      await deps.vault.save(stamp(deps, (await deps.vault.get(owner!.name)) ?? owner!, after));
      next = installed;
    }
    if (++rewrites > 2) {
      throw new Error(
        `Kiro kept writing its old login back after macsub wrote "${toName}"; the latest copy was saved. ` +
          "Quit running kiro-cli sessions, then run macsub kiro swap again",
      );
    }
    try {
      await deps.store.write(next, after);
      installed = next;
    } catch (e) {
      if (!(e instanceof KiroChangedError)) throw e;
      // changed again: the next pass sorts it out
    }
  }
  await deps.vault.setActive(toName);
  let runningSessions: number[] = [];
  try {
    runningSessions = await deps.detectSessions();
  } catch {
    /* best effort */
  }
  return { from: owner?.name ?? null, to: toName, savedLiveAs: owner?.name ?? null, alreadyActive: false, runningSessions, runningMoveBy, warnings };
}

/* -------------------------------------------------------------- logout */

/** Clear the live login on this machine only (kiro-cli logout may also sign
 *  the session out with the server, which could end the copy macsub saved),
 *  after saving it into its account. Then `kiro-cli login` signs in another. */
export async function kiroLogout(deps: KiroDeps): Promise<{ savedAs: string | null }> {
  return deps.vault.withLock(async () => {
    const active = await deps.vault.activeAccount();
    for (let tries = 1; ; tries++) {
      const out = await saveOutgoing(deps, active, false, []);
      if (!out.live || !hasLogin(out.live)) {
        await deps.vault.setActive(null);
        return { savedAs: null };
      }
      try {
        await deps.store.write(EMPTY_LOGIN, out.live);
        await deps.vault.setActive(null);
        return { savedAs: out.owner?.name ?? null };
      } catch (e) {
        if (!(e instanceof KiroChangedError) || tries >= MAX_TRIES) throw e;
      }
    }
  });
}

/** bare `macsub kiro swap`: with exactly two saved accounts, the other one */
export async function kiroToggleTarget(vault: KiroVault): Promise<string> {
  const recs = await vault.list();
  if (recs.length !== 2) {
    throw new Error(
      recs.length === 0
        ? "no Kiro accounts saved: `macsub kiro add <name>` first"
        : `bare swap needs exactly two Kiro accounts (saved: ${recs.map((r) => r.name).join(", ")}); name one: macsub kiro swap <name>`,
    );
  }
  const active = await vault.activeAccount();
  return recs.find((r) => r.name !== active)!.name;
}
