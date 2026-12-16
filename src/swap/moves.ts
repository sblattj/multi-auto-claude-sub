/** Claude Code's approved account moves (SPEC §13): the key format, and which
 *  moves a swap approves so sessions started under another vaulted account
 *  (running, or resumed later) don't stop on "This session belongs to another
 *  account". */
import type { AccountRecord, OauthAccount } from "../types.js";
import { isPlaceholder, sameIdentity } from "../vault/identity.js";

/** Claude Code's key for one login: `login:<accountUuid>:<organizationUuid>` */
export function loginKey(a: Pick<OauthAccount, "accountUuid" | "organizationUuid">): string {
  return `login:${a.accountUuid}:${a.organizationUuid ?? ""}`.toLowerCase();
}

/** `approvedAccountMoves` key for from > to */
export function moveKey(from: OauthAccount, to: OauthAccount): string {
  return `${loginKey(from)}>${loginKey(to)}`;
}

/** Claude Code's `oauthAccount.organizationType` values for a personal plan. */
const PERSONAL_ORG_TYPES = new Set(["claude_max", "claude_pro", "claude_free"]);

/** A personal Google address (gmail.com or googlemail.com) on a personal plan.
 *  A gmail address can also belong to a Team or Enterprise org; that login is
 *  a work login, so any organizationType other than a personal plan is not
 *  personal. A record without organizationType (saved before Claude Code wrote
 *  it) counts by the address alone. */
export function isPersonalGmail(a: OauthAccount | null | undefined): boolean {
  if (isPlaceholder(a)) return false;
  if (!/@(gmail|googlemail)\.com$/i.test(a!.emailAddress.trim())) return false;
  const type = a!.organizationType;
  return type === undefined || type === null || (typeof type === "string" && PERSONAL_ORG_TYPES.has(type));
}

function hasIds(a: OauthAccount): boolean {
  return Boolean(a.accountUuid && a.organizationUuid);
}

/**
 * The moves a swap to `target` approves: every other vaulted account > target,
 * only when both sides are personal gmail accounts with both ids known. A lane
 * started two swaps ago (A, then B, now C) needs A>C, so every vaulted gmail
 * account counts, not only the outgoing one. Any other pair (a work account)
 * keeps Claude Code's dialog, a gmail address in a Team or Enterprise org included.
 */
export function movesToApprove(vaulted: AccountRecord[], target: OauthAccount): string[] {
  if (!isPersonalGmail(target) || !hasIds(target)) return [];
  const keys = new Set<string>();
  for (const r of vaulted) {
    const from = r.oauthAccount;
    if (!isPersonalGmail(from) || !hasIds(from) || sameIdentity(from, target)) continue;
    if (loginKey(from) === loginKey(target)) continue;
    keys.add(moveKey(from, target));
  }
  return [...keys].sort();
}
