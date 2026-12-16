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
  methodOf,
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
    if (!identity && existing?.identity && sameLogin(existing.login, live)) {
      // the rows are the saved ones, so it is the same account: keep its email
      identity = existing.identity;
      warnings.push(`could not read who is logged in (${whoamiErr}); kept the saved email ${existing.identity.email}`);
    } else if (whoamiErr) warnings.push(`could not read who is logged in (${whoamiErr}); saved without an email, so swaps can't verify it`);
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

export interface Outgoing {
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
  if (exact) {
    if (exact.identity) return { live, owner: exact };
    return backfillIdentity(deps, exact, live);
  }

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

/** An account saved without an email (0.5.0 could not read whoami's output
 *  for Identity Center logins, #18) whose rows are exactly the live ones: ask
 *  whoami now and save the email, so later swaps can check it. Best effort:
 *  whoami failing leaves the account as it was. */
export async function backfillIdentity(deps: KiroDeps, rec: KiroRecord, live: KiroLogin): Promise<Outgoing> {
  let id: KiroIdentity;
  try {
    id = await deps.whoami();
  } catch {
    return { live, owner: rec };
  }
  // whoami may refresh the token it was asked about: keep the newest rows
  const after = await deps.store.read();
  if (!after || !hasLogin(after)) return { live: after, owner: null };
  // rows from another sign-in method appeared meanwhile: not provably the same login
  const sameMethods = tokenMethods(after).join() === tokenMethods(live).join();
  if (!sameMethods) return { live, owner: rec };
  const owner: KiroRecord = { ...rec, identity: id, login: after, savedAt: (deps.now ?? Date.now)() };
  await deps.vault.save(owner);
  return { live: after, owner };
}

interface Changes {
  /** rows the outgoing login's session wrote */
  toOwner: Record<string, string>;
  /** rows the new account's session wrote */
  toTarget: Record<string, string>;
  /** rows of a method neither login uses */
  stray: string[];
  /** the live rows the split was made from (re-read after whoami, which may refresh a token) */
  after: KiroLogin;
}

/** Rows of `after` that differ from what macsub wrote, sorted by who wrote them:
 *  a method only the outgoing login uses is its write-back, a method only the
 *  installed login uses is the new account's refresh, and a method both use
 *  is settled by kiro-cli whoami. Deleted rows are ignored (the rewrite puts
 *  them back). */
async function splitChanges(
  deps: KiroDeps,
  after: KiroLogin,
  installed: KiroLogin,
  outMethods: Set<string>,
  target: KiroRecord,
  owner: KiroRecord | null,
  toName: string,
): Promise<Changes> {
  const inMethods = new Set(Object.keys(installed.auth).map(methodOf));
  const split = (rows: KiroLogin) => {
    const res: Changes = { toOwner: {}, toTarget: {}, stray: [], after: rows };
    const both: Record<string, string> = {};
    for (const [k, v] of Object.entries(rows.auth)) {
      if (installed.auth[k] === v) continue;
      const m = methodOf(k);
      if (outMethods.has(m) && inMethods.has(m)) both[k] = v;
      else if (outMethods.has(m)) res.toOwner[k] = v;
      else if (inMethods.has(m)) res.toTarget[k] = v;
      else res.stray.push(k);
    }
    return { res, both };
  };
  let { res, both } = split(after);
  if (Object.keys(both).length === 0) return res;
  let id: KiroIdentity;
  try {
    id = await deps.whoami();
  } catch (e) {
    throw new Error(
      `macsub wrote "${toName}" into Kiro, then Kiro changed the login again and kiro-cli whoami failed (${(e as Error).message}). ` +
        "The new rows were left in place and the active account was not changed; check with macsub kiro current",
    );
  }
  // whoami may have refreshed the token it was asked about: split the newest rows
  const reread = await deps.store.read();
  if (!reread) throw new Error(`the Kiro database disappeared during the swap (${deps.store.dbPath})`);
  ({ res, both } = split(reread));
  if (sameIdentity(id, target.identity)) Object.assign(res.toTarget, both);
  else if (owner === null || sameIdentity(id, owner.identity)) Object.assign(res.toOwner, both);
  else {
    throw new Error(
      `macsub wrote "${toName}" into Kiro, then Kiro wrote a login back that is neither "${toName}" nor "${owner.name}" (${describe(id)}). ` +
        "It was left in place and the active account was not changed; check with macsub kiro current",
    );
  }
  return res;
}

/** lay `rows` over the account's newest saved login, keeping its other rows and state */
async function saveOverlay(deps: KiroDeps, rec: KiroRecord, rows: Record<string, string>): Promise<void> {
  const fresh = (await deps.vault.get(rec.name)) ?? rec;
  await deps.vault.save(stamp(deps, fresh, { auth: { ...fresh.login.auth, ...rows }, state: fresh.login.state }));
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
  //    shortly, and sort each row that changed since our write by who wrote it.
  let installed = target.login;
  const outMethods = new Set(Object.keys(out.live?.auth ?? {}).map(methodOf));
  for (let rewrites = 0; ; ) {
    await (deps.sleep ?? defaultSleep)(deps.recheckMs ?? 1500);
    const after = await deps.store.read();
    if (!after) throw new Error(`the Kiro database disappeared during the swap (${deps.store.dbPath})`);
    if (sameLogin(after, installed)) break;
    const split = await splitChanges(deps, after, installed, outMethods, target, owner, toName);
    const seen = split.after;
    if (Object.keys(split.toOwner).length > 0) {
      if (owner) await saveOverlay(deps, owner, split.toOwner);
      else warnings.push("Kiro wrote the old login back during the swap; it was not saved (--discard-live)");
    }
    if (split.stray.length > 0) warnings.push(`dropped Kiro rows written during the swap that belong to neither account (${split.stray.join(", ")})`);
    const next: KiroLogin = { auth: { ...installed.auth, ...split.toTarget }, state: installed.state };
    if (Object.keys(split.toTarget).length > 0) {
      target = stamp(deps, target, next);
      await deps.vault.save(target);
    }
    if (sameLogin(seen, next)) {
      // only the new account's own session refreshed it: keep that copy
      installed = next;
      break;
    }
    if (++rewrites > 2) {
      let restored = false;
      try {
        await deps.store.write(next, seen);
        restored = true;
      } catch {
        /* reported below */
      }
      throw new Error(
        restored
          ? `Kiro kept writing the old login back after macsub wrote "${toName}"; every copy it wrote was saved under its account and "${toName}" was written once more. ` +
              `The active account was not changed. Quit running kiro-cli chat sessions, then run \`macsub kiro swap ${toName} --discard-live\` (safe here: what Kiro holds is already saved)`
          : `Kiro kept writing the old login back after macsub wrote "${toName}", and changed it again on the last try, so its newest rows may not be saved. ` +
              `The active account was not changed. Quit running kiro-cli chat sessions, then run \`macsub kiro swap ${toName}\` (without --discard-live)`,
      );
    }
    try {
      await deps.store.write(next, seen);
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
    let out: Outgoing;
    for (let tries = 1; ; tries++) {
      out = await saveOutgoing(deps, active, false, []);
      if (!out.live || !hasLogin(out.live)) {
        await deps.vault.setActive(null);
        return { savedAs: null };
      }
      try {
        await deps.store.write(EMPTY_LOGIN, out.live);
        break;
      } catch (e) {
        if (!(e instanceof KiroChangedError) || tries >= MAX_TRIES) throw e;
      }
    }
    // a running session refreshing as we cleared writes its token back: save it, clear again
    const owner = out.owner;
    for (let rewrites = 0; ; ) {
      await (deps.sleep ?? defaultSleep)(deps.recheckMs ?? 1500);
      const after = await deps.store.read();
      if (!after || !hasLogin(after)) break;
      if (owner) await saveOverlay(deps, owner, after.auth);
      if (++rewrites > 2) {
        throw new Error(
          `a running kiro-cli session kept writing its login back after macsub cleared it; it was saved as "${owner?.name ?? "?"}". ` +
            "Quit running kiro-cli chat sessions, then run macsub kiro logout again",
        );
      }
      try {
        await deps.store.write(EMPTY_LOGIN, after);
      } catch (e) {
        if (!(e instanceof KiroChangedError)) throw e;
      }
    }
    await deps.vault.setActive(null);
    return { savedAs: owner?.name ?? null };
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
