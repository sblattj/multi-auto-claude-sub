/** Swap algorithm (SPEC §4): warn → locks → re-vault outgoing → install target
 *  → mergeOauthAccount → setActive → approve gmail moves → release. Plus installFreshCredential
 *  (§4 steps 4-5 only) for other seats' login flows. */

import type {
  AccountRecord,
  ActiveState,
  CredentialBlob,
  OauthAccount,
  SwapResult,
  Vault,
} from "../types.js";
import { withClaudeLocks } from "./locks.js";
import { detectLiveSessions, liveSessionPids } from "./sessions.js";
import { detectPinnedSessions, pinnedWarnings, type PinnedSession } from "./pinned.js";
import { isPlaceholder, sameIdentity } from "../vault/identity.js";
import { movesToApprove } from "./moves.js";

export interface SwapOptions {
  env?: NodeJS.ProcessEnv;
  /** inject session detection (tests); default scans the real config dir */
  detectSessions?: () => Promise<string[]>;
  /** inject pinned-session detection (tests); default reads each live
   *  session's environment with ps (swap/pinned.ts) */
  detectPinned?: () => Promise<PinnedSession[]>;
}

export async function swap(
  vault: Vault,
  active: ActiveState,
  toName: string,
  opts: SwapOptions = {},
): Promise<SwapResult> {
  const env = opts.env ?? process.env;
  const detect = opts.detectSessions ?? (() => detectLiveSessions({ env }));
  const detectPinned =
    opts.detectPinned ?? (async () => detectPinnedSessions(await liveSessionPids({ env })));
  const from = await vault.activeAccount();
  const found = await vault.get(toName);
  if (!found) {
    return {
      outcome: "failed-unknown-account",
      from,
      to: toName,
      warnings: [],
      detail: `no vaulted account named "${toName}"`,
    };
  }

  let target: AccountRecord = found;

  // step 1: warn on live sessions (never kill)
  const warnings: string[] = [];
  try {
    warnings.push(...(await detect()));
  } catch (e) {
    warnings.push(`session detection failed: ${errMsg(e)}`);
  }
  // live sessions that sign in from their own environment: the swap can't move them
  let notMoved: PinnedSession[] = [];
  try {
    notMoved = await detectPinned();
  } catch (e) {
    warnings.push(`can't tell which live sessions sign in from their environment: ${errMsg(e)}`);
  }
  if (notMoved.length > 0) {
    const pinnedPids = new Set(notMoved.map((p) => p.pid));
    // drop the generic line for a pid the pinned line explains
    for (let i = warnings.length - 1; i >= 0; i--) {
      const m = /^live Claude Code session \(pid (\d+)\)/.exec(warnings[i] ?? "");
      if (m && pinnedPids.has(Number(m[1]))) warnings.splice(i, 1);
    }
    warnings.push(...pinnedWarnings(notMoved));
  }

  // step 2: locks (§3 order); steps 3-6 inside; release in finally
  return withClaudeLocks(
    async () => {
      // step 3: re-vault the outgoing account - the LIVE copy is the truth
      // (CC rotates both tokens in place). Skipped when no active account.
      let outgoingLive: CredentialBlob | null = null;
      let outgoingAcc: OauthAccount | null = null;
      if (from !== null) {
        try {
          outgoingLive = await active.readCredential();
        } catch (e) {
          return unreadable(from, toName, warnings, `readCredential: ${errMsg(e)}`);
        }
        try {
          outgoingAcc = await active.readOauthAccount();
        } catch (e) {
          return unreadable(from, toName, warnings, `readOauthAccount: ${errMsg(e)}`);
        }
        if (outgoingLive === null) {
          warnings.push(`no live credential for outgoing account "${from}" - vault copy left unchanged`);
        }
        // The live login may not be the active record's account (a login made
        // outside macsub). Re-vault it only under the record it belongs to.
        let outgoingRec = await vault.get(from);
        let revaultName = from;
        // A placeholder active record (added before Claude Code knew its
        // email) can't be checked against the live login, but the live login
        // may still be another vaulted account: re-vault it there when exactly
        // one other record matches; otherwise the placeholder takes it.
        if (outgoingRec && outgoingAcc && isPlaceholder(outgoingRec.oauthAccount) && !isPlaceholder(outgoingAcc)) {
          const others = (await vault.list()).filter((r) => r.name !== from && sameIdentity(outgoingAcc, r.oauthAccount));
          if (others.length === 1) {
            outgoingRec = others[0]!;
            revaultName = outgoingRec.name;
            warnings.push(
              `the live login ${outgoingAcc.emailAddress} is vaulted as "${revaultName}", not the active "${from}"; ` +
              `re-vaulted it under "${revaultName}"`,
            );
          }
        }
        if (outgoingRec && outgoingAcc && !isPlaceholder(outgoingRec.oauthAccount) &&
            !sameIdentity(outgoingAcc, outgoingRec.oauthAccount)) {
          const matches = (await vault.list()).filter((r) => sameIdentity(outgoingAcc, r.oauthAccount));
          if (matches.length !== 1) {
            const why = matches.length === 0
              ? "it is not in the vault"
              : `it matches ${matches.length} vaulted records (${matches.map((r) => r.name).join(", ")})`;
            return {
              outcome: "failed-live-account-mismatch",
              from,
              to: toName,
              warnings,
              detail:
                `the live Claude Code login is ${outgoingAcc.emailAddress}, not the active account "${from}" ` +
                `(${outgoingRec.oauthAccount.emailAddress}), and ${why}. Nothing was changed. ` +
                `Vault it first with \`macsub add <name>\`, or log Claude Code back in as ${outgoingRec.oauthAccount.emailAddress}.`,
            };
          }
          outgoingRec = matches[0]!;
          revaultName = outgoingRec.name;
          warnings.push(
            `the live login ${outgoingAcc.emailAddress} is vaulted as "${revaultName}", not the active "${from}"; ` +
            `re-vaulted it under "${revaultName}"`,
          );
        }
        if (outgoingRec) {
          const updated: AccountRecord = { ...outgoingRec, savedAt: Date.now() };
          if (outgoingLive && !vaultCopyIsNewer(outgoingRec.credential, outgoingLive)) updated.credential = outgoingLive;
          if (outgoingAcc) updated.oauthAccount = outgoingAcc;
          await vault.save(updated);
          // the live login may be the target itself: install what was just vaulted
          if (revaultName === toName) target = updated;
        } else {
          warnings.push(`active account "${from}" has no vault record - skipped re-vault`);
        }
      }

      // step 4: install target credential; keychain push failure = swap fails
      try {
        await active.writeCredential(target.credential);
      } catch (e) {
        let detail = `credential install failed: ${errMsg(e)}`;
        if (outgoingLive) {
          try {
            await active.writeCredential(outgoingLive);
            detail += "; outgoing credential restored";
          } catch (e2) {
            detail += `; RESTORING OUTGOING CREDENTIAL FAILED: ${errMsg(e2)}`;
          }
        } else {
          detail += "; no outgoing credential to restore";
        }
        return { outcome: "failed-keychain-push", from, to: toName, warnings, detail };
      }

      // steps 5-6: merge identity, mark active. On failure: best-effort restore,
      // then propagate (no SwapOutcome code exists for this case).
      try {
        await active.mergeOauthAccount(target.oauthAccount);
        await vault.setActive(toName);
      } catch (e) {
        if (outgoingLive) {
          try {
            await active.writeCredential(outgoingLive);
          } catch {
            // already failing; original error is the story
          }
        }
        if (outgoingAcc) {
          try {
            await active.mergeOauthAccount(outgoingAcc);
          } catch {
            // already failing
          }
        }
        throw e;
      }

      // step 7: sessions started under another vaulted personal gmail account,
      // running or resumed later, go on under the target without Claude Code's
      // "belongs to another account" dialog (SPEC §13). Never fails the swap.
      if (active.approveAccountMoves) {
        try {
          const keys = movesToApprove(await vault.list(), target.oauthAccount);
          if (keys.length > 0) await active.approveAccountMoves(keys);
        } catch (e) {
          warnings.push(`approving account moves into "${toName}" failed: ${errMsg(e)}; sessions from other accounts will ask`);
        }
      }

      return {
        outcome: warnings.length > 0 ? "swapped-with-warnings" : "swapped",
        from,
        to: toName,
        warnings,
        detail: target.oauthAccount.emailAddress,
        ...(notMoved.length > 0 ? { notMoved } : {}),
      };
    },
    { env },
  );
}

export interface InstallOptions {
  env?: NodeJS.ProcessEnv;
}

/** SPEC §4 steps 4-5 only, under the §3 locks: install a freshly minted
 *  credential + identity. Login flows call this after minting new tokens;
 *  callers update the vault/config themselves. */
export async function installFreshCredential(
  active: ActiveState,
  rec: AccountRecord,
  opts: InstallOptions = {},
): Promise<void> {
  const env = opts.env ?? process.env;
  await withClaudeLocks(
    async () => {
      await active.writeCredential(rec.credential);
      await active.mergeOauthAccount(rec.oauthAccount);
    },
    { env },
  );
}

function unreadable(from: string | null, to: string, warnings: string[], detail: string): SwapResult {
  return { outcome: "failed-active-state-unreadable", from, to, warnings, detail };
}

/** The vault copy has different tokens that expire later than the live ones:
 *  it was refreshed without installing (macsub login --no-install), keep it. */
function vaultCopyIsNewer(vaulted: CredentialBlob, live: CredentialBlob): boolean {
  const v = vaulted.claudeAiOauth;
  const l = live.claudeAiOauth;
  if (!v || !l) return false;
  if (v.refreshToken === l.refreshToken && v.accessToken === l.accessToken) return false;
  return v.expiresAt > l.expiresAt;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
