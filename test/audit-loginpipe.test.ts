import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { ensureHealthy } from "../src/pipeline.js";
import { websessionLogin } from "../src/oauth/websession.js";
import { startCallbackListener } from "../src/oauth/callback.js";
import { OAuthError, type FetchImpl, type FetchRequestInit } from "../src/oauth/client.js";
import type { runLoginAgent } from "../src/cdp/agent.js";
import type { AccountRecord, ActiveState, ClaudeAiOauth, CredentialBlob, OauthAccount, Vault } from "../src/types.js";

// keep pipeline progress output off the test runner's stdout
mock.method(console, "log", () => {});

const HOUR = 3_600_000;
const ACCOUNT_URL = "https://claude.ai/api/account";
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const EMAIL = "beta@example.com";
const ORG = "org-beta";

function oauth(tag: string, expiresAt: number): ClaudeAiOauth {
  return {
    accessToken: `sk-ant-fake-access-${tag}`,
    refreshToken: `sk-ant-fake-refresh-${tag}`,
    expiresAt,
    refreshTokenExpiresAt: Date.now() + 100 * HOUR,
    scopes: ["user:inference", "user:profile"],
    subscriptionType: "max",
    rateLimitTier: "default_claude_max_20x",
  };
}

function acc(orgUuid = ORG): OauthAccount {
  return { emailAddress: EMAIL, accountUuid: "uuid-beta", organizationUuid: orgUuid };
}

function staleRec(extra: Partial<AccountRecord> = {}): AccountRecord {
  return {
    name: "beta",
    credential: { claudeAiOauth: oauth("old", Date.now() - HOUR) },
    oauthAccount: acc(),
    savedAt: 1000,
    ...extra,
  };
}

class FakeVault implements Vault {
  records = new Map<string, AccountRecord>();
  active: string | null = null;
  async list() {
    return [...this.records.values()];
  }
  async get(n: string) {
    const r = this.records.get(n);
    return r ? structuredClone(r) : null;
  }
  async save(r: AccountRecord) {
    this.records.set(r.name, structuredClone(r));
  }
  async remove(n: string) {
    this.records.delete(n);
  }
  async activeAccount() {
    return this.active;
  }
  async setActive(n: string | null) {
    this.active = n;
  }
}

class FakeActive implements ActiveState {
  writes: CredentialBlob[] = [];
  platform(): NodeJS.Platform {
    return "linux";
  }
  async readCredential() {
    return null;
  }
  async writeCredential(b: CredentialBlob) {
    this.writes.push(b);
  }
  async readOauthAccount() {
    return null;
  }
  async mergeOauthAccount() {}
}

async function tmpEnv(t: { after: (fn: () => Promise<void>) => void }): Promise<NodeJS.ProcessEnv> {
  const home = await mkdtemp(join(tmpdir(), "macsub-audit-loginpipe-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { HOME: home, CLAUDE_CONFIG_DIR: join(home, "cc") };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** token endpoint answer; `email` undefined = the response names no account */
function tokenOk(email: string | undefined, scope = "user:inference user:sessions:claude_code"): Response {
  return json({
    access_token: "sk-ant-fake-access-new",
    refresh_token: "sk-ant-fake-refresh-new",
    expires_in: 3600,
    scope,
    ...(email !== undefined ? { account: { uuid: "uuid-beta", email_address: email } } : {}),
  });
}

function accountOk(orgs: string[]): Response {
  return json({ account: { email_address: EMAIL }, memberships: orgs.map((uuid) => ({ organization: { uuid } })) });
}

const okAgent: typeof runLoginAgent = async (url) => ({
  success: true,
  stage: "authorized",
  callback: { code: "c", state: new URL(url).searchParams.get("state")! },
});

/** a fetch that never answers but honors its abort signal (holds the event loop until then) */
function hangUntilAborted(init: FetchRequestInit): Promise<Response> {
  return new Promise<Response>((_res, rej) => {
    const keep = setTimeout(() => rej(new Error("fake fetch: never aborted")), 10_000);
    init.signal!.addEventListener("abort", () => {
      clearTimeout(keep);
      rej(init.signal!.reason instanceof Error ? init.signal!.reason : new Error("aborted"));
    });
  });
}

// ---------------------------------------------------------------- #28 (L1)

test("#28 L3: exchanged tokens are saved before the sessionKey check, and the check is bounded", async (t) => {
  const env = await tmpEnv(t);
  const vault = new FakeVault();
  vault.records.set("beta", staleRec());
  let hadSignal: boolean | undefined;
  let tokenAtLookup: string | undefined;
  const fetchImpl: FetchImpl = async (url, init) => {
    if (url === ACCOUNT_URL) {
      hadSignal = init.signal !== undefined;
      tokenAtLookup = vault.records.get("beta")!.credential.claudeAiOauth.accessToken;
      if (!hadSignal) throw new Error("fake fetch: account lookup sent without an abort signal (would hang forever)");
      return hangUntilAborted(init);
    }
    return tokenOk(EMAIL);
  };
  const agent: typeof runLoginAgent = async (url, o) => ({ ...(await okAgent(url, o)), sessionKey: "sk-ant-sid-fake" });
  const r = await ensureHealthy(vault, new FakeActive(), "beta", {
    env, fetchImpl, force: true, loginAgent: agent, magicLink: null, onNotify: () => {},
    webSessionTimeoutMs: 50,
  } as Parameters<typeof ensureHealthy>[3]);
  assert.equal(r.level, "refreshed", "control: login succeeded");
  assert.equal(hadSignal, true, "account lookup sent with no abort signal (a stall hangs macsub forever)");
  assert.equal(tokenAtLookup, "sk-ant-fake-access-new", "freshly exchanged tokens were not saved before the sessionKey check");
  const saved = vault.records.get("beta")!;
  assert.equal(saved.credential.claudeAiOauth.accessToken, "sk-ant-fake-access-new");
  assert.equal(saved.webSession, undefined, "an unverified cookie is not saved");
});

test("#28 L2: both web-session requests carry an abort signal and a stalled lookup times out", async () => {
  const signals: Array<[string, boolean]> = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    signals.push([url, init.signal !== undefined]);
    if (url === ACCOUNT_URL) return accountOk([ORG]);
    if (url.endsWith("/authorize")) return json({ authorization_code: "ac" });
    return tokenOk(EMAIL);
  };
  await websessionLogin("sk-ant-sid-fake", EMAIL, fetchImpl);
  const claudeAi = signals.filter(([u]) => u.startsWith("https://claude.ai/"));
  assert.equal(claudeAi.length, 2, "control: lookup + authorize");
  assert.deepEqual(claudeAi.map(([, s]) => s), [true, true], `claude.ai requests without a signal: ${JSON.stringify(claudeAi)}`);

  const stalled: FetchImpl = async (url, init) => {
    if (init.signal === undefined) throw new Error("fake fetch: sent without an abort signal (would hang forever)");
    return hangUntilAborted(init);
  };
  await assert.rejects(
    (websessionLogin as (...a: unknown[]) => Promise<unknown>)("sk-ant-sid-fake", EMAIL, stalled, { timeoutMs: 50 }),
    (e: unknown) => e instanceof Error && /abort|timeout|timed out/i.test(`${e.name} ${e.message}`),
  );
});

// ---------------------------------------------------------------- #30 (L3)

test("#30 L3 browser login keeps subscriptionType/rateLimitTier like L1 refresh does", async (t) => {
  const env = await tmpEnv(t);
  const vault = new FakeVault();
  vault.records.set("beta", staleRec());
  const r = await ensureHealthy(vault, new FakeActive(), "beta", {
    env, fetchImpl: async () => tokenOk(EMAIL), force: true, loginAgent: okAgent, magicLink: null, onNotify: () => {},
  });
  assert.equal(r.level, "refreshed");
  const saved = vault.records.get("beta")!.credential.claudeAiOauth;
  assert.equal(saved.accessToken, "sk-ant-fake-access-new", "control: new token saved");
  assert.equal(saved.subscriptionType, "max", "L3 dropped subscriptionType");
  assert.equal(saved.rateLimitTier, "default_claude_max_20x", "L3 dropped rateLimitTier");
  assert.deepEqual(saved.scopes, ["user:inference", "user:sessions:claude_code"], "scopes come from the new grant");
  assert.equal(r.credential?.claudeAiOauth.subscriptionType, "max", "returned credential keeps the extras too");
});

test("#30 L2 web-session login keeps subscriptionType/rateLimitTier", async (t) => {
  const env = await tmpEnv(t);
  const vault = new FakeVault();
  vault.records.set("beta", staleRec({ webSession: { sessionKey: "sk-ant-sid-fake", savedAt: 1 } }));
  const fetchImpl: FetchImpl = async (url) => {
    if (url === ACCOUNT_URL) return accountOk([ORG]);
    if (url.endsWith("/authorize")) return json({ authorization_code: "ac" });
    return tokenOk(undefined, "user:inference");
  };
  const r = await ensureHealthy(vault, new FakeActive(), "beta", {
    env, fetchImpl, force: true, magicLink: null, onNotify: () => {},
    loginAgent: async () => ({ success: false, stage: "no-chrome", detail: "agent must not run" }),
  });
  assert.equal(r.level, "refreshed", JSON.stringify(r));
  const saved = vault.records.get("beta")!.credential.claudeAiOauth;
  assert.equal(saved.accessToken, "sk-ant-fake-access-new", "control: new token saved");
  assert.equal(saved.subscriptionType, "max", "L2 dropped subscriptionType");
  assert.equal(saved.rateLimitTier, "default_claude_max_20x", "L2 dropped rateLimitTier");
  assert.deepEqual(saved.scopes, ["user:inference"], "scopes come from the new grant, never the old record");
});

test("#30 guard: an L3 token response that names no account does not inherit the old extras", async (t) => {
  const env = await tmpEnv(t);
  const vault = new FakeVault();
  vault.records.set("beta", staleRec());
  const r = await ensureHealthy(vault, new FakeActive(), "beta", {
    env, fetchImpl: async () => tokenOk(undefined), force: true, loginAgent: okAgent, magicLink: null, onNotify: () => {},
  });
  assert.equal(r.level, "refreshed");
  const saved = vault.records.get("beta")!.credential.claudeAiOauth;
  assert.equal(saved.accessToken, "sk-ant-fake-access-new");
  assert.equal(saved.subscriptionType, undefined);
});

// ---------------------------------------------------------------- #32 (L5)

function l2Fetch(orgs: string[], urls: string[]): FetchImpl {
  return async (url) => {
    urls.push(url);
    if (url === ACCOUNT_URL) return accountOk(orgs);
    if (url.endsWith("/authorize")) return json({ authorization_code: "ac" });
    if (url === TOKEN_URL) return tokenOk(EMAIL);
    return json({}, 404);
  };
}

test("#32 L2 authorizes against the account's own org, not memberships[0]", async (t) => {
  const env = await tmpEnv(t);
  const vault = new FakeVault();
  vault.records.set("beta", staleRec({ webSession: { sessionKey: "sk-ant-sid-fake", savedAt: 1 } }));
  const urls: string[] = [];
  const r = await ensureHealthy(vault, new FakeActive(), "beta", {
    env, fetchImpl: l2Fetch(["org-team", ORG], urls), force: true, magicLink: null, onNotify: () => {},
    loginAgent: async () => ({ success: false, stage: "no-chrome", detail: "agent must not run" }),
  });
  const authz = urls.filter((u) => u.endsWith("/authorize"));
  assert.deepEqual(authz, [`https://claude.ai/v1/oauth/${ORG}/authorize`], `authorized against ${authz.join(", ")}`);
  assert.equal(r.level, "refreshed", JSON.stringify(r));
});

test("#32 L2 refuses (falls to the browser login) when no membership matches the vaulted org", async (t) => {
  const env = await tmpEnv(t);
  const vault = new FakeVault();
  vault.records.set("beta", staleRec({ webSession: { sessionKey: "sk-ant-sid-fake", savedAt: 1 } }));
  const urls: string[] = [];
  let agentRan = false;
  const r = await ensureHealthy(vault, new FakeActive(), "beta", {
    env, fetchImpl: l2Fetch(["org-team"], urls), force: true, magicLink: null, onNotify: () => {},
    loginAgent: async (url, o) => {
      agentRan = true;
      return okAgent(url, o);
    },
  });
  assert.deepEqual(urls.filter((u) => u.endsWith("/authorize")), [], "no authorize call for another org");
  assert.equal(agentRan, true, "fell through to the browser login");
  assert.equal(r.level, "refreshed");
  assert.equal(vault.records.get("beta")!.webSession?.stale, undefined, "an org mismatch does not mark the cookie stale");
});

test("#32 guard: an unknown vaulted org keeps the memberships[0] behavior", async (t) => {
  const env = await tmpEnv(t);
  const vault = new FakeVault();
  vault.records.set("beta", staleRec({ oauthAccount: acc(""), webSession: { sessionKey: "sk-ant-sid-fake", savedAt: 1 } }));
  const urls: string[] = [];
  const r = await ensureHealthy(vault, new FakeActive(), "beta", {
    env, fetchImpl: l2Fetch(["org-team", ORG], urls), force: true, magicLink: null, onNotify: () => {},
    loginAgent: async () => ({ success: false, stage: "no-chrome", detail: "agent must not run" }),
  });
  assert.equal(r.level, "refreshed", JSON.stringify(r));
  assert.deepEqual(urls.filter((u) => u.endsWith("/authorize")), ["https://claude.ai/v1/oauth/org-team/authorize"]);
});

// ---------------------------------------------------------------- #33 (L6)

test("#33 L2 stale -> L3 success: webSession stays marked stale", async (t) => {
  const env = await tmpEnv(t);
  const vault = new FakeVault();
  vault.records.set("beta", staleRec({ webSession: { sessionKey: "sk-ant-sid-fake", savedAt: 1 } }));
  const fetchImpl: FetchImpl = async (url) => {
    if (url === ACCOUNT_URL) return accountOk([ORG]);
    if (url.endsWith("/authorize")) return json({ error: "session_stale_relogin" }, 403);
    if (url === TOKEN_URL) return tokenOk(EMAIL);
    return json({}, 404);
  };
  const r = await ensureHealthy(vault, new FakeActive(), "beta", {
    env, fetchImpl, force: true, loginAgent: okAgent, magicLink: null, onNotify: () => {},
  });
  assert.equal(r.level, "refreshed", "control: L3 succeeded");
  const saved = vault.records.get("beta")!;
  assert.equal(saved.credential.claudeAiOauth.accessToken, "sk-ant-fake-access-new", "control: L3 tokens saved");
  assert.equal(saved.webSession?.stale, true, "stale mark must survive the L3 save");
});

// ---------------------------------------------------------------- #34 (L7)

type StartListener = (opts?: { expectedState?: string }) => ReturnType<typeof startCallbackListener>;
const startWithState = startCallbackListener as unknown as StartListener;

test("#34 callback: an OAuth error redirect with the expected state rejects the wait with that error", async () => {
  const l = await startWithState({ expectedState: "st" });
  const waiting = l.waitForCode();
  let err: unknown;
  waiting.catch((e: unknown) => {
    err = e;
  });
  await (await fetch(`http://127.0.0.1:${l.port}/callback?error=access_denied&error_description=denied+by+user&state=st`)).text();
  await l.close();
  await waiting.catch(() => {});
  assert.ok(err instanceof OAuthError, `wait ended with ${String(err)}, not the OAuth error`);
  assert.equal(err.code, "access_denied");
  assert.equal(err.description, "denied by user");
});

test("#34 callback guard: an error redirect with another state is ignored; the real code still lands", async () => {
  const l = await startWithState({ expectedState: "st" });
  const waiting = l.waitForCode();
  waiting.catch(() => {});
  const bad = await fetch(`http://127.0.0.1:${l.port}/callback?error=access_denied&state=forged`);
  assert.equal(bad.status, 400);
  await (await fetch(`http://127.0.0.1:${l.port}/callback?code=C1&state=st`)).text();
  assert.deepEqual(await waiting, { code: "C1", state: "st" });
  await l.close();
});

test("#34 pipeline: an OAuth error redirect is reported, with no --timeout tip", async (t) => {
  const env = await tmpEnv(t);
  const vault = new FakeVault();
  vault.records.set("beta", staleRec());
  const notes: string[] = [];
  // the authorize page redirects back with an error; the agent then reports whatever it saw (here: timeout)
  const agent: typeof runLoginAgent = async (url) => {
    const u = new URL(url);
    const cb = new URL(u.searchParams.get("redirect_uri")!);
    cb.searchParams.set("error", "access_denied");
    cb.searchParams.set("error_description", "denied by user");
    cb.searchParams.set("state", u.searchParams.get("state")!);
    await (await fetch(cb)).text();
    return { success: false, stage: "timeout", detail: "no authorization after 1ms (last page state: callback)" };
  };
  const r = await ensureHealthy(vault, new FakeActive(), "beta", {
    env, fetchImpl: async () => tokenOk(EMAIL), force: true, loginAgent: agent, magicLink: null,
    onNotify: (m) => notes.push(m),
  });
  assert.equal(r.level, "needs-manual-login");
  assert.equal(notes.some((m) => m.includes("--timeout")), false, `misleading tip shown: ${JSON.stringify(notes)}`);
  assert.ok(notes.some((m) => m.includes("access_denied")), `OAuth error not shown: ${JSON.stringify(notes)}`);
  assert.match(r.detail ?? "", /access_denied/);
});
