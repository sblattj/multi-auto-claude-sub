/** Codex account flows: add (vault the live login), swap (install another
 * vaulted one), logout (clear the live login), health (is each saved login
 * usable), usage (plan limits per account). Mirrors the Claude and Kiro paths:
 * the live login is the truth for its own account (Codex rotates tokens in
 * place), a login made outside macsub is never filed under the wrong name, and
 * the live login's tokens are never refreshed by macsub (the refresh token is
 * single-use, so that would sign Codex out). */

import { CodexChangedError, type CodexStore, type LiveAuth } from "./store.js";
import {
  type CodexIdentity,
  accessExpiry,
  accessToken,
  describe,
  hasLogin,
  identityOf,
  refreshToken,
  sameIdentity,
  sameLogin,
} from "./identity.js";
import { checkCodexName, type CodexRecord, type CodexVault } from "./vault.js";
import { type CodexFetch, applyRefresh, refreshCodexTokens } from "./oauth.js";
import { type CodexUsage, CodexUsageHttpError, fetchCodexUsage } from "./usage.js";
import type { DetectSessions } from "./sessions.js";

export interface CodexDeps {
  store: CodexStore;
  vault: CodexVault;
  fetch: CodexFetch;
  detectSessions: DetectSessions;
  /** running Codex app servers (Codex app, IDE extension); absent: not checked */
  detectAppServers?: DetectSessions;
  now?: () => number;
  /** wait before re-reading auth.json after a swap (default 1500ms) */
  recheckMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** times a write is retried when Codex changes auth.json under it */
const MAX_TRIES = 3;
/** Codex refreshes an access token this close to expiry; macsub treats it as due too */
const REFRESH_WINDOW_MS = 5 * 60_000;

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const nowOf = (deps: CodexDeps): number => (deps.now ?? Date.now)();

function stamp(deps: CodexDeps, rec: CodexRecord, auth: CodexRecord["auth"]): CodexRecord {
  return { ...rec, auth, identity: identityOf(auth) ?? rec.identity, savedAt: nowOf(deps) };
}

/* ---------------------------------------------------------------- add */

export interface AddOpts {
  /** replace a saved account that holds a different account */
  force?: boolean;
}

export async function codexAdd(deps: CodexDeps, name: string, opts: AddOpts = {}): Promise<{ record: CodexRecord; warnings: string[] }> {
  checkCodexName(name);
  return deps.vault.withLock(async () => {
    const warnings: string[] = [];
    const live = await deps.store.read();
    if (!live) throw new Error(`no Codex login found in ${deps.store.authPath}: run \`codex login\` first, then \`macsub codex add <name>\``);
    if (!hasLogin(live.auth)) {
      throw new Error("the live Codex login is not a ChatGPT sign-in (an API key?); run `codex login` and sign in with ChatGPT first");
    }
    const identity = identityOf(live.auth);
    if (!identity) throw new Error("can't read the email and ChatGPT account id from the live Codex login; sign in again with codex login");
    const existing = await deps.vault.get(name);
    if (existing && !opts.force && !sameIdentity(existing.identity, identity)) {
      throw new Error(`"${name}" holds ${describe(existing.identity)}, but the live login is ${describe(identity)}; pick another name, or --force to replace it`);
    }
    for (const other of await deps.vault.list()) {
      if (other.name !== name && sameIdentity(other.identity, identity)) warnings.push(`the same account is also saved as "${other.name}"`);
    }
    const record: CodexRecord = { kind: "codex", name, auth: live.auth, identity, savedAt: nowOf(deps) };
    await deps.vault.save(record);
    await deps.vault.setActive(name);
    return { record, warnings };
  });
}

/* ---------------------------------------------------- the outgoing login */

/** Save the live login into every record of its account whose copy differs
 *  (one account may be saved under several names). Codex rotates the refresh
 *  token in place, so any other copy of the live account holds a spent one.
 *  Returns the records as saved, by name. */
async function saveIntoAccount(deps: CodexDeps, recs: CodexRecord[], auth: CodexRecord["auth"], id: CodexIdentity): Promise<Map<string, CodexRecord>> {
  const out = new Map<string, CodexRecord>();
  for (const r of recs) {
    if (!sameIdentity(r.identity, id)) continue;
    if (sameLogin(r.auth, auth)) {
      out.set(r.name, r);
      continue;
    }
    const saved = stamp(deps, r, auth);
    await deps.vault.save(saved);
    out.set(r.name, saved);
  }
  return out;
}

/** Work out whose login is live and save it into that account, replacing the
 *  saved copy (Codex rotates tokens, so the live one is the newest), and into
 *  any other name saved for the same account. With several names, the active
 *  one is the owner. Refuses (nothing written) when the owner is unknown,
 *  unless discardLive. */
async function saveOutgoing(deps: CodexDeps, live: LiveAuth | null, active: string | null, discardLive: boolean, warnings: string[]): Promise<CodexRecord | null> {
  if (!live) return null;
  const drop = (why: string): null => {
    if (!discardLive) throw new Error(why);
    warnings.push("the live Codex login was not saved (--discard-live)");
    return null;
  };
  if (!hasLogin(live.auth)) {
    return drop(`${deps.store.authPath} holds no ChatGPT login (an API key?), so macsub won't replace it. Pass --discard-live to overwrite it`);
  }
  const recs = await deps.vault.list();
  const exact = recs.find((r) => sameLogin(r.auth, live.auth));
  const id = identityOf(live.auth);
  if (exact) {
    const exactId = id ?? exact.identity;
    if (exactId) await saveIntoAccount(deps, recs, live.auth, exactId);
    return exact;
  }
  if (!id) {
    return drop("can't tell which account the live Codex login belongs to, so nothing was saved or replaced. Pass --discard-live to swap without saving it");
  }
  const matches = recs.filter((r) => sameIdentity(r.identity, id));
  const owner = matches.length === 1 ? matches[0] : matches.find((r) => r.name === active);
  if (!owner) {
    return drop(
      matches.length > 1
        ? `the live Codex login (${describe(id)}) is saved under several names (${matches.map((r) => r.name).join(", ")}); remove the extras with macsub codex rm`
        : `the live Codex login (${describe(id)}) is not saved, so nothing was replaced. Save it with \`macsub codex add <name>\` first, or pass --discard-live to drop it`,
    );
  }
  return (await saveIntoAccount(deps, recs, live.auth, id)).get(owner.name) ?? owner;
}

/* ---------------------------------------------------------------- swap */

export interface SwapOpts {
  /** swap even when the live login can't be matched to a saved account; the live login is NOT saved */
  discardLive?: boolean;
}

export interface CodexSwapResult {
  from: string | null;
  to: string;
  alreadyActive: boolean;
  /** pids of running Codex processes: they keep the old account until restarted */
  runningSessions: number[];
  /** pids of running Codex app servers (Codex app, IDE extension): they keep the old account until the app restarts */
  runningAppServers: number[];
  warnings: string[];
}

export async function codexSwap(deps: CodexDeps, toName: string, opts: SwapOpts = {}): Promise<CodexSwapResult> {
  return deps.vault.withLock(() => swapLocked(deps, toName, opts));
}

async function swapLocked(deps: CodexDeps, toName: string, opts: SwapOpts): Promise<CodexSwapResult> {
  let target = await deps.vault.get(toName);
  if (!target) {
    const names = (await deps.vault.list()).map((r) => r.name);
    throw new Error(`no saved Codex account named "${toName}" (saved: ${names.join(", ") || "none"})`);
  }
  const active = await deps.vault.activeAccount();
  const warnings: string[] = [];

  // 1. save the outgoing login, then install the target over exactly the file we read
  let owner: CodexRecord | null;
  let written: string | null;
  for (let tries = 1; ; tries++) {
    const live = await deps.store.read();
    const liveId = live && hasLogin(live.auth) ? identityOf(live.auth) : null;
    if (live && sameIdentity(liveId, target.identity)) {
      // the target is the live account itself (one account saved under several
      // names): the live tokens are the newest, and any older saved copy may hold
      // a refresh token Codex already spent. Keep them live and save them into
      // every name of that account, the target included.
      await saveIntoAccount(deps, await deps.vault.list(), live.auth, liveId!);
      await deps.vault.setActive(toName);
      return { from: toName, to: toName, alreadyActive: true, runningSessions: [], runningAppServers: [], warnings };
    }
    owner = await saveOutgoing(deps, live, active, opts.discardLive === true, warnings);
    if (owner?.name === toName) {
      await deps.vault.setActive(toName);
      return { from: toName, to: toName, alreadyActive: true, runningSessions: [], runningAppServers: [], warnings };
    }
    try {
      written = await deps.store.write(target.auth, live?.text ?? null);
      break;
    } catch (e) {
      if (!(e instanceof CodexChangedError) || tries >= MAX_TRIES) throw e;
    }
  }

  // 2. a running session may have been mid-refresh as we wrote: look again
  //    shortly, and file whatever it wrote under the account it belongs to.
  for (let rewrites = 0; ; rewrites++) {
    await (deps.sleep ?? defaultSleep)(deps.recheckMs ?? 1500);
    const after = await deps.store.read();
    if (after?.text === written) break;
    const id = after ? identityOf(after.auth) : null;
    if (after && sameIdentity(id, target.identity)) {
      // the new account's own login was refreshed: keep that copy
      target = stamp(deps, target, after.auth);
      await deps.vault.save(target);
      break;
    }
    if (after && owner && sameIdentity(id, owner.identity)) {
      owner = (await saveIntoAccount(deps, await deps.vault.list(), after.auth, id!)).get(owner.name) ?? owner;
    } else if (after || rewrites >= 2) {
      throw new Error(
        after
          ? `macsub wrote "${toName}" into Codex, then ${describe(id)} was written over it; it was left in place and the active account was not changed. Check with macsub codex current`
          : `macsub wrote "${toName}" into Codex, then auth.json was removed; the active account was not changed. Run macsub codex swap ${toName} again`,
      );
    }
    if (rewrites >= 2) {
      throw new Error(
        `a running Codex kept writing the old login back after macsub wrote "${toName}"; each copy was saved under its account. ` +
          `The active account was not changed. Quit running Codex sessions, then run macsub codex swap ${toName}`,
      );
    }
    try {
      written = await deps.store.write(target.auth, after?.text ?? null);
    } catch (e) {
      if (!(e instanceof CodexChangedError)) throw e;
    }
  }
  await deps.vault.setActive(toName);
  let runningSessions: number[] = [];
  try {
    runningSessions = await deps.detectSessions();
  } catch {
    /* best effort */
  }
  let runningAppServers: number[] = [];
  try {
    runningAppServers = (await deps.detectAppServers?.()) ?? [];
  } catch {
    /* best effort */
  }
  return { from: owner?.name ?? null, to: toName, alreadyActive: false, runningSessions, runningAppServers, warnings };
}

/* -------------------------------------------------------------- logout */

/** Save the live login into its account, then remove auth.json on this
 *  machine only (codex logout may also end the session with the server, which
 *  would end the copy macsub just saved). `codex login` revokes a live login
 *  before signing in (codex-rs/cli/src/login.rs, clear_existing_auth_before_login),
 *  so this has to run first. Then `codex login` signs in another. */
export interface LogoutOpts {
  /** clear the live login even when it can't be saved (an API key, an unsaved account) */
  discardLive?: boolean;
}

export interface CodexLogoutResult {
  /** the account the live login was saved into (null: none) */
  savedAs: string | null;
  /** a live login was removed (false: there was none) */
  cleared: boolean;
  warnings: string[];
}

export async function codexLogout(deps: CodexDeps, opts: LogoutOpts = {}): Promise<CodexLogoutResult> {
  return deps.vault.withLock(async () => {
    const active = await deps.vault.activeAccount();
    for (let tries = 1; ; tries++) {
      const warnings: string[] = [];
      const live = await deps.store.read();
      if (!live) {
        await deps.vault.setActive(null);
        return { savedAs: null, cleared: false, warnings };
      }
      const owner = await saveOutgoing(deps, live, active, opts.discardLive === true, warnings);
      try {
        await deps.store.write(null, live.text);
        await deps.vault.setActive(null);
        return { savedAs: owner?.name ?? null, cleared: true, warnings };
      } catch (e) {
        if (!(e instanceof CodexChangedError) || tries >= MAX_TRIES) throw e;
      }
    }
  });
}

/** bare `macsub codex swap`: with exactly two saved accounts, the other one */
export async function codexToggleTarget(vault: CodexVault): Promise<string> {
  const recs = await vault.list();
  if (recs.length !== 2) {
    throw new Error(
      recs.length === 0
        ? "no Codex accounts saved: `macsub codex add <name>` first"
        : `bare swap needs exactly two Codex accounts (saved: ${recs.map((r) => r.name).join(", ")}); name one: macsub codex swap <name>`,
    );
  }
  const active = await vault.activeAccount();
  return recs.find((r) => r.name !== active)!.name;
}

/* ------------------------------------------------------ health / usage */

export type CodexHealthLevel =
  | "live" // the live login: Codex owns and refreshes it
  | "fresh" // saved access token still valid
  | "refreshed" // macsub refreshed the saved copy
  | "needs-login"; // refresh refused or token rejected: sign in again

export interface CodexHealthRow {
  name: string;
  identity: CodexIdentity | null;
  level: CodexHealthLevel;
  /** access token expiry (epoch ms) of the copy that was checked */
  accessExpiresAt: number | null;
  /** usage read while probing (absent: offline or probe failed) */
  usage?: CodexUsage;
  /** probe failed for a reason other than the token (network, server) */
  probeError?: string;
  detail?: string;
}

export interface HealthOpts {
  /** only these accounts (default all) */
  names?: string[];
  /** skip the usage probe (no network unless a refresh is due) */
  offline?: boolean;
}

/** tokens already rotated in this pass, by the refresh token spent: two saved
 *  names holding the same login must not both spend it (the second would fail) */
type SpentTokens = Map<string, CodexRecord["auth"]>;

type RefreshOutcome = { rec: CodexRecord; live: boolean };

/** Refresh a saved account's tokens and save them, all under the vault lock (a
 *  swap can't install the pre-rotation copy meanwhile). Re-checks first: the
 *  account became live (Codex owns it now: nothing refreshed), or another macsub
 *  already saved newer tokens (those are used). */
async function refreshSaved(deps: CodexDeps, rec: CodexRecord, spent: SpentTokens): Promise<RefreshOutcome> {
  return deps.vault.withLock(async () => {
    const cur = (await deps.vault.get(rec.name)) ?? rec;
    const live = await deps.store.read();
    if (live && hasLogin(live.auth) && sameIdentity(identityOf(live.auth), cur.identity)) return { rec: cur, live: true };
    const rt = refreshToken(cur.auth);
    if (!rt) throw new Error("the saved login has no refresh token");
    if (rt !== refreshToken(rec.auth)) return { rec: cur, live: false }; // newer tokens were saved meanwhile
    let auth = spent.get(rt);
    if (!auth) {
      auth = applyRefresh(cur.auth, await refreshCodexTokens(rt, deps.fetch), nowOf(deps));
      spent.set(rt, auth);
    }
    const next: CodexRecord = { ...cur, auth, identity: identityOf(auth) ?? cur.identity, lastRefreshedAt: nowOf(deps) };
    await deps.vault.save(next);
    return { rec: next, live: false };
  });
}

/** keep the saved copy of the live account current (Codex rotates it in place);
 *  re-reads the live file under the lock so an older read never wins */
async function syncLive(deps: CodexDeps, rec: CodexRecord): Promise<RefreshOutcome> {
  return deps.vault.withLock(async () => {
    const cur = (await deps.vault.get(rec.name)) ?? rec;
    const live = await deps.store.read();
    if (!live || !hasLogin(live.auth) || !sameIdentity(identityOf(live.auth), cur.identity)) return { rec: cur, live: false };
    if (sameLogin(cur.auth, live.auth)) return { rec: cur, live: true };
    const saved = stamp(deps, cur, live.auth);
    await deps.vault.save(saved);
    return { rec: saved, live: true };
  });
}

export async function codexHealth(deps: CodexDeps, opts: HealthOpts = {}): Promise<CodexHealthRow[]> {
  const all = await deps.vault.list();
  const recs = opts.names ? opts.names.map((n) => {
    const r = all.find((x) => x.name === n);
    if (!r) throw new Error(`no saved Codex account named "${n}" (saved: ${all.map((x) => x.name).join(", ") || "none"})`);
    return r;
  }) : all;
  const live = await deps.store.read();
  const liveId = live && hasLogin(live.auth) ? identityOf(live.auth) : null;
  const spent: SpentTokens = new Map();
  const rows: CodexHealthRow[] = [];
  for (let rec of recs) {
    let isLive = sameIdentity(liveId, rec.identity);
    if (isLive) ({ rec, live: isLive } = await syncLive(deps, rec));
    const row: CodexHealthRow = { name: rec.name, identity: rec.identity, level: isLive ? "live" : "fresh", accessExpiresAt: accessExpiry(rec.auth) };
    if (!isLive && (row.accessExpiresAt === null || row.accessExpiresAt <= nowOf(deps) + REFRESH_WINDOW_MS)) {
      try {
        const out = await refreshSaved(deps, rec, spent);
        rec = out.rec;
        isLive = out.live;
        row.level = isLive ? "live" : "refreshed";
        row.accessExpiresAt = accessExpiry(rec.auth);
      } catch (e) {
        rows.push({ ...row, level: "needs-login", detail: (e as Error).message });
        continue;
      }
    }
    if (isLive && row.accessExpiresAt !== null && row.accessExpiresAt <= nowOf(deps)) {
      row.detail = "access token expired; Codex refreshes it on its next request";
    }
    if (!opts.offline) await probe(deps, rec, row, isLive, spent);
    rows.push(row);
  }
  return rows;
}

async function probe(deps: CodexDeps, rec: CodexRecord, row: CodexHealthRow, isLive: boolean, spent: SpentTokens): Promise<void> {
  const accountId = rec.identity?.accountId;
  const token = accessToken(rec.auth);
  if (!accountId || !token) {
    row.level = "needs-login";
    row.detail = "the saved login has no access token or account id";
    return;
  }
  try {
    row.usage = await fetchCodexUsage(token, accountId, deps.fetch, deps.now ?? Date.now);
  } catch (e) {
    // only a 401 means the token itself was refused (Codex refreshes on 401 alone)
    if (!(e instanceof CodexUsageHttpError) || e.status !== 401) {
      row.probeError = (e as Error).message;
      return;
    }
    if (isLive) {
      if (row.detail) return; // expired live token: Codex refreshes it before using it
      row.level = "needs-login";
      row.detail = "ChatGPT refused the live login; run codex login";
      return;
    }
    if (row.level === "refreshed") {
      row.level = "needs-login";
      row.detail = (e as Error).message;
      return;
    }
    // a valid-looking token was refused: refresh once and try again
    try {
      const out = await refreshSaved(deps, rec, spent);
      if (out.live) {
        row.level = "live";
        return;
      }
      row.level = "refreshed";
      row.accessExpiresAt = accessExpiry(out.rec.auth);
      row.usage = await fetchCodexUsage(accessToken(out.rec.auth)!, accountId, deps.fetch, deps.now ?? Date.now);
    } catch (e2) {
      row.level = "needs-login";
      row.detail = (e2 as Error).message;
    }
  }
}

export interface CodexUsageRow {
  name: string;
  identity: CodexIdentity | null;
  live: boolean;
  usage?: CodexUsage;
  error?: string;
}

/** usage of every saved account (refreshing saved, not-live copies as needed) */
export async function codexUsageAll(deps: CodexDeps): Promise<CodexUsageRow[]> {
  const rows = await codexHealth(deps);
  return rows.map((r) => ({
    name: r.name,
    identity: r.identity,
    live: r.level === "live",
    ...(r.usage ? { usage: r.usage } : {}),
    ...(r.level === "needs-login" ? { error: r.detail ?? "needs login" } : r.probeError ? { error: r.probeError } : {}),
  }));
}
