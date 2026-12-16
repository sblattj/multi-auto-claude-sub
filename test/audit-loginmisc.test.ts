import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { refreshAccount } from "../src/pipeline.js";
import { refreshWithCas, type TokenRefresher } from "../src/oauth/health.js";
import { LINK_PAGE_EXPR, parseLinkPage } from "../src/cdp/magiclink.js";
import { gmailMagicLinkSource } from "../src/mail/gmail.js";
import type { AccountRecord, ActiveState, ClaudeAiOauth, CredentialBlob, OauthAccount, Vault } from "../src/types.js";

mock.method(console, "log", () => {});
const HOUR = 3_600_000;

function oauth(tag: string, expiresAt: number): ClaudeAiOauth {
  return {
    accessToken: `sk-ant-fake-access-${tag}`,
    refreshToken: `sk-ant-fake-refresh-${tag}`,
    expiresAt,
    refreshTokenExpiresAt: Date.now() + 100 * HOUR,
    scopes: ["user:inference"],
    subscriptionType: "max",
    rateLimitTier: "default_claude_max_20x",
  };
}
const acc = (email: string): OauthAccount => ({ emailAddress: email, accountUuid: `uuid-${email}`, organizationUuid: `org-${email}` });
function staleRec(name = "beta"): AccountRecord {
  return { name, credential: { claudeAiOauth: oauth(`${name}-old`, Date.now() - HOUR) }, oauthAccount: acc(`${name}@example.com`), savedAt: 1000 };
}
class FakeVault implements Vault {
  records = new Map<string, AccountRecord>();
  active: string | null = null;
  async list() { return [...this.records.values()]; }
  async get(n: string) { return this.records.get(n) ?? null; }
  async save(r: AccountRecord) { this.records.set(r.name, structuredClone(r)); }
  async remove(n: string) { this.records.delete(n); }
  async activeAccount() { return this.active; }
  async setActive(n: string | null) { this.active = n; }
}
class FakeActive implements ActiveState {
  writes: CredentialBlob[] = [];
  constructor(public cred: CredentialBlob | null = null, public account: OauthAccount | null = null) {}
  platform(): NodeJS.Platform { return "darwin"; }
  async readCredential() { return this.cred; }
  async writeCredential(b: CredentialBlob) { this.writes.push(b); this.cred = b; }
  async readOauthAccount() { return this.account; }
  async mergeOauthAccount() {}
}

test("#29 refreshWithCas: refresh failed because another writer rotated the token -> not a dead account", async () => {
  const vault = new FakeVault();
  vault.records.set("beta", staleRec());
  const client: TokenRefresher = {
    refreshTokens: async () => {
      await vault.save({ ...staleRec(), credential: { claudeAiOauth: oauth("beta-rotated", Date.now() + 8 * HOUR) } });
      throw new Error("oauth error invalid_grant (HTTP 400)");
    },
  };
  const r = await refreshWithCas(vault, "beta", client);
  assert.notEqual(r.level, "needs-browser-login", `level=${r.level}; vault now holds a fresh token`);
  assert.equal(r.credential?.claudeAiOauth.accessToken, "sk-ant-fake-access-beta-rotated");
});

test("#29 control: a failed refresh with an unchanged vault is still needs-browser-login", async () => {
  const vault = new FakeVault();
  vault.records.set("beta", staleRec());
  const client: TokenRefresher = { refreshTokens: async () => { throw new Error("oauth error invalid_grant (HTTP 400)"); } };
  const r = await refreshWithCas(vault, "beta", client);
  assert.equal(r.level, "needs-browser-login");
});

test("#31 L1 refresh of the active account keeps sibling blob keys (mcpOAuth) in vault and live", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "macsub-loginmisc-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, "cc") } as NodeJS.ProcessEnv;
  const vault = new FakeVault();
  const rec = staleRec();
  (rec.credential as unknown as Record<string, unknown>).mcpOAuth = { "srv|abc": { accessToken: "x" } };
  vault.records.set("beta", rec);
  vault.active = "beta";
  const active = new FakeActive(structuredClone(rec.credential), acc("beta@example.com"));
  const client: TokenRefresher = { refreshTokens: async (_rt, prev) => ({ ...prev!, ...oauth("new", Date.now() + 8 * HOUR) }) };
  const r = await refreshAccount(vault, active, "beta", client, { env });
  assert.equal(r.level, "refreshed");
  assert.equal(active.writes.length, 1, "control: installed into live state");
  assert.ok("mcpOAuth" in (active.writes[0] as object), "live blob lost mcpOAuth");
  assert.equal(active.writes[0]!.claudeAiOauth.accessToken, "sk-ant-fake-access-new");
});

function linkState(host: string, pathname: string) {
  const location = { pathname, host };
  return parseLinkPage(new Function("document", "location", `return ${LINK_PAGE_EXPR}`)(undefined, location));
}

test("#35 magic link page: control, a real post-sign-in page is 'left'", () => {
  assert.equal(linkState("claude.ai", "/new").state, "left");
});
test("#35 magic link page: about:blank (side tab not committed yet) is not 'signed in'", () => {
  assert.notEqual(linkState("", "blank").state, "left");
});
test("#35 magic link page: a bounce to claude.ai/login is not 'signed in'", () => {
  assert.notEqual(linkState("claude.ai", "/login").state, "left");
});

test("#36 gmail: one inbox failing while the other has no mail surfaces the failing inbox", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "macsub-gmail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const exp = new Date(Date.now() + HOUR).toISOString();
  await writeFile(join(dir, "ok.json"), JSON.stringify({ token: "OK", expiry: exp }));
  await writeFile(join(dir, "dead.json"), JSON.stringify({ token: "DEAD", expiry: exp }));
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string>)?.authorization ?? "";
    if (auth.endsWith("DEAD")) return new Response("{}", { status: 401 });
    return new Response(JSON.stringify({ messages: [] }), { status: 200 });
  }) as typeof fetch;
  const src = gmailMagicLinkSource({ files: [join(dir, "ok.json"), join(dir, "dead.json")], fetch: fetchFn })!;
  await assert.rejects(src.find("me@example.com", Date.now() - 1000), (e: Error) => {
    assert.match(e.message, /dead\.json/);
    assert.match(e.message, /401/);
    assert.doesNotMatch(e.message, /DEAD|OK"/);
    return true;
  });
});
