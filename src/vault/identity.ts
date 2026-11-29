/** Account identity checks shared by swap (re-vault guard) and add (merge). */
import type { OauthAccount } from "../types.js";

/** The identity `macsub add` saves when Claude Code has no oauthAccount. */
export const PLACEHOLDER_EMAIL = "(unknown)";

export function isPlaceholder(a: OauthAccount | null | undefined): boolean {
  return !a || !a.emailAddress || a.emailAddress === PLACEHOLDER_EMAIL;
}

/**
 * true when both describe the same subscription: same email (case-insensitive)
 * and, when both carry one, the same organization uuid. A placeholder never
 * matches anything.
 */
export function sameIdentity(a: OauthAccount | null | undefined, b: OauthAccount | null | undefined): boolean {
  if (isPlaceholder(a) || isPlaceholder(b)) return false;
  if (a!.emailAddress.toLowerCase() !== b!.emailAddress.toLowerCase()) return false;
  const oa = a!.organizationUuid;
  const ob = b!.organizationUuid;
  if (oa && ob && oa !== ob) return false;
  return true;
}
