import { strict as assert } from "node:assert";
import test from "node:test";
import { buildAddedRecord } from "../src/vault/add.js";
import type { AccountRecord, CredentialBlob, OauthAccount } from "../src/types.js";

function blob(tag: string): CredentialBlob {
  return {
    claudeAiOauth: {
      accessToken: `sk-ant-fake-access-${tag}`,
      refreshToken: `sk-ant-fake-refresh-${tag}`,
      expiresAt: 1_900_000_000_000,
      refreshTokenExpiresAt: 1_950_000_000_000,
      scopes: ["user:inference"],
    },
  };
}
function acc(email: string): OauthAccount {
  return { emailAddress: email, accountUuid: `uuid-${email}`, organizationUuid: `org-${email}` };
}
const ws = { sessionKey: "sk-ant-sid-fake-saved", savedAt: 5 };
function existing(): AccountRecord {
  return { name: "a", credential: blob("old"), oauthAccount: acc("a@example.com"), webSession: ws, savedAt: 1, lastRefreshedAt: 2 };
}

test("add #10: re-adding the same account keeps its saved web session and other fields", () => {
  const { record, replacedOtherAccount } = buildAddedRecord({
    name: "a", existing: existing(), credential: blob("new"), identity: { ...acc("a@example.com"), emailAddress: "A@example.com" }, now: 100,
  });
  assert.equal(replacedOtherAccount, false);
  assert.deepEqual(record.webSession, ws);
  assert.equal(record.lastRefreshedAt, 2);
  assert.deepEqual(record.credential, blob("new"));
  assert.equal(record.oauthAccount.emailAddress, "A@example.com");
  assert.equal(record.savedAt, 100);
});

test("add #10: --session-key replaces the saved web session", () => {
  const { record } = buildAddedRecord({
    name: "a", existing: existing(), credential: blob("new"), identity: acc("a@example.com"), sessionKey: "sk-ant-sid-fake-new", now: 100,
  });
  assert.deepEqual(record.webSession, { sessionKey: "sk-ant-sid-fake-new", savedAt: 100 });
});

test("add #10: the name held another account -> its web session is NOT carried over", () => {
  const { record, replacedOtherAccount } = buildAddedRecord({
    name: "a", existing: existing(), credential: blob("new"), identity: acc("b@example.com"), now: 100,
  });
  assert.equal(replacedOtherAccount, true);
  assert.equal("webSession" in record, false);
  assert.equal("lastRefreshedAt" in record, false);
  assert.deepEqual(record.oauthAccount, acc("b@example.com"));
});

test("add #10: no live identity -> the existing identity is kept, not the placeholder", () => {
  const { record } = buildAddedRecord({ name: "a", existing: existing(), credential: blob("new"), identity: null, now: 100 });
  assert.deepEqual(record.oauthAccount, acc("a@example.com"));
  assert.deepEqual(record.webSession, ws);
});

test("add: new name -> fresh record, placeholder identity when Claude Code has none", () => {
  const { record } = buildAddedRecord({ name: "n", existing: null, credential: blob("new"), identity: null, now: 100 });
  assert.deepEqual(record, {
    name: "n", credential: blob("new"), oauthAccount: { emailAddress: "(unknown)", accountUuid: "", organizationUuid: "" }, savedAt: 100,
  });
});
