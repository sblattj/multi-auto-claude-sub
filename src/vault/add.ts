/** `macsub add`: build the record to save from the live login, merged into an
 *  existing record of the same name so fields the live login does not carry
 *  (the saved web session, lastRefreshedAt, ...) survive. */
import type { AccountRecord, CredentialBlob, OauthAccount } from "../types.js";
import { isPlaceholder, PLACEHOLDER_EMAIL, sameIdentity } from "./identity.js";

export interface AddInput {
  name: string;
  existing: AccountRecord | null;
  credential: CredentialBlob;
  /** live oauthAccount; null when Claude Code has none */
  identity: OauthAccount | null;
  /** --session-key: replaces the saved web session */
  sessionKey?: string;
  now?: number;
}

export interface AddOutput {
  record: AccountRecord;
  /** the existing record belonged to another account; its web session was dropped */
  replacedOtherAccount: boolean;
}

export function buildAddedRecord(input: AddInput): AddOutput {
  const now = input.now ?? Date.now();
  const { existing, identity } = input;
  // An existing record is kept as the base unless the live login is provably
  // another account; a web session of another account must not ride along.
  const other = existing !== null && !isPlaceholder(existing.oauthAccount) && !isPlaceholder(identity) &&
    !sameIdentity(existing.oauthAccount, identity);
  const base: Partial<AccountRecord> = existing && !other ? { ...existing } : {};
  if (other) {
    delete base.webSession;
    delete base.lastRefreshedAt;
  }
  const oauthAccount: OauthAccount =
    identity ?? existing?.oauthAccount ?? { emailAddress: PLACEHOLDER_EMAIL, accountUuid: "", organizationUuid: "" };
  const record: AccountRecord = {
    ...base,
    name: input.name,
    credential: input.credential,
    oauthAccount,
    savedAt: now,
    ...(input.sessionKey ? { webSession: { sessionKey: input.sessionKey, savedAt: now } } : {}),
  } as AccountRecord;
  return { record, replacedOtherAccount: other };
}
