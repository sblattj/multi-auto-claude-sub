import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import {
  buildAuthorizeUrl,
  DEFAULT_LOGIN_TIMEOUT_MS,
  DEFAULT_OTP_TIMEOUT_MS,
  ensureHealthy,
  refreshAccount,
} from "../src/pipeline.js";
import { CLIENT_ID, type FetchImpl } from "../src/oauth/client.js";
import type { TokenRefresher } from "../src/oauth/health.js";
import type { runLoginAgent } from "../src/cdp/agent.js";
import type {
  AccountRecord,
  ActiveState,
  ClaudeAiOauth,
  CredentialBlob,
  OauthAccount,
  Vault,
} from "../src/types.js";

const HOUR = 3_600_000;

// The pipeline logs progress with console.log. In a test child that is the same stdout pipe the
// runner reads v8-serialized report frames from, and raw text landing mid-frame can corrupt them
// ("Unable to deserialize cloned data"). Keep the code under test off the real stdout.
mock.method(console, "log", () => {});

function oauth(tag: string, expiresAt: number): ClaudeAiOauth {
  return {
    accessToken: `sk-ant-fake-access-${tag}`,
    refreshToken: `sk-ant-fake-refresh-${tag}`,
    expiresAt,
    refreshTokenExpiresAt: Date.now() + 100 * HOUR,
    scopes: ["user:inference"],
  };
}

function acc(email: string): OauthAccount {
  return { emailAddress: email, accountUuid: `uuid-${email}`, organizationUuid: `org-${email}` };
}

/** vaulted record whose access token has expired (needs L1) */
function staleRec(name = "beta"): AccountRecord {
  return {
    name,
    credential: { claudeAiOauth: oauth(`${name}-old`, Date.now() - HOUR) },
    oauthAccount: acc(`${name}@example.com`),
    savedAt: 1_000,
  };
}

class FakeVault implements Vault {
  records = new Map<string, AccountRecord>();
  active: string | null = null;
  async list(): Promise<AccountRecord[]> {
    return [...this.records.values()];
  }
  async get(name: string): Promise<AccountRecord | null> {
    return this.records.get(name) ?? null;
  }
  async save(r: AccountRecord): Promise<void> {
    this.records.set(r.name, r);
  }
  async remove(name: string): Promise<void> {
    this.records.delete(name);
  }
  async activeAccount(): Promise<string | null> {
    return this.active;
  }
  async setActive(name: string | null): Promise<void> {
    this.active = name;
  }
}

class FakeActive implements ActiveState {
  writes: CredentialBlob[] = [];
  merges: OauthAccount[] = [];
  constructor(
    public cred: CredentialBlob | null = null,
    public account: OauthAccount | null = null,
  ) {}
  platform(): NodeJS.Platform {
    return "darwin";
  }
  async readCredential(): Promise<CredentialBlob | null> {
    return this.cred;
  }
  async writeCredential(b: CredentialBlob): Promise<void> {
    this.writes.push(b);
    this.cred = b;
  }
  async readOauthAccount(): Promise<OauthAccount | null> {
    return this.account;
  }
  async mergeOauthAccount(a: OauthAccount): Promise<void> {
    this.merges.push(a);
  }
}

class FakeRefresher implements TokenRefresher {
  calls: string[] = [];
  onCall: () => void = () => {};
  constructor(private readonly result: ClaudeAiOauth | Error) {}
  async refreshTokens(refreshToken: string): Promise<ClaudeAiOauth> {
    this.calls.push(refreshToken);
    this.onCall();
    if (this.result instanceof Error) throw this.result;
    return this.result;
  }
}

async function tmpEnv(): Promise<{ env: NodeJS.ProcessEnv; home: string; refreshLock: string; claudeLock: string }> {
  const home = await mkdtemp(join(tmpdir(), "macsub-pipeline-"));
  return {
    env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, "cc") },
    home,
    refreshLock: join(home, "cc", ".oauth_refresh.lock"),
    claudeLock: join(home, ".claude.lock"),
  };
}

test("buildAuthorizeUrl: claude.ai subscription login, as Claude Code builds it", () => {
  const url = new URL(
    buildAuthorizeUrl({
      redirectUri: "http://localhost:4242/callback",
      codeChallenge: "chal",
      state: "st",
      loginHint: "me@example.com",
    }),
  );
  assert.equal(url.origin + url.pathname, "https://claude.com/cai/oauth/authorize");
  const p = url.searchParams;
  assert.equal(p.get("code"), "true");
  assert.equal(p.get("client_id"), CLIENT_ID);
  assert.equal(p.get("response_type"), "code");
  assert.equal(p.get("redirect_uri"), "http://localhost:4242/callback");
  assert.equal(p.get("code_challenge"), "chal");
  assert.equal(p.get("code_challenge_method"), "S256");
  assert.equal(p.get("state"), "st");
  assert.equal(p.get("login_hint"), "me@example.com");
  const scopes = (p.get("scope") ?? "").split(" ");
  for (const s of ["user:profile", "user:inference", "user:sessions:claude_code", "user:mcp_servers"]) {
    assert.ok(scopes.includes(s), `scope ${s}`);
  }
});

test("buildAuthorizeUrl: no login_hint for a placeholder identity", () => {
  const base = { redirectUri: "http://localhost:1/callback", codeChallenge: "c", state: "s" };
  assert.equal(new URL(buildAuthorizeUrl({ ...base, loginHint: "(unknown)" })).searchParams.has("login_hint"), false);
  assert.equal(new URL(buildAuthorizeUrl(base)).searchParams.has("login_hint"), false);
});

test("refreshAccount (live account): a newer live credential is adopted, no refresh token spent", async (t) => {
  const { env, home } = await tmpEnv();
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = new FakeVault();
  vault.records.set("beta", staleRec());
  vault.active = "beta";
  // a running Claude Code session already refreshed the installed token
  const live = { claudeAiOauth: oauth("beta-refreshed-by-cc", Date.now() + 8 * HOUR) };
  const active = new FakeActive(live, acc("beta@example.com"));
  const client = new FakeRefresher(new Error("must not be called"));

  const r = await refreshAccount(vault, active, "beta", client, { env });

  assert.equal(r.level, "fresh");
  assert.match(r.detail ?? "", /adopted the live credential/);
  assert.equal(client.calls.length, 0);
  assert.deepEqual(vault.records.get("beta")!.credential, live);
  assert.equal(active.writes.length, 0, "live state already holds it");
});

test("refreshAccount (live account): refresh runs under Claude Code's refresh locks, then installs", async (t) => {
  const { env, home, refreshLock, claudeLock } = await tmpEnv();
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = new FakeVault();
  const rec = staleRec();
  vault.records.set("beta", rec);
  vault.active = "beta";
  const active = new FakeActive(rec.credential, acc("beta@example.com"));
  const fresh = oauth("beta-new", Date.now() + 8 * HOUR);
  const client = new FakeRefresher(fresh);
  let lockedDuringPost = false;
  client.onCall = () => {
    lockedDuringPost = existsSync(refreshLock) && existsSync(claudeLock);
  };

  const r = await refreshAccount(vault, active, "beta", client, { env });

  assert.equal(r.level, "refreshed");
  assert.ok(lockedDuringPost, "no Claude Code session can spend the same refresh token meanwhile");
  assert.deepEqual(client.calls, ["sk-ant-fake-refresh-beta-old"]);
  assert.deepEqual(vault.records.get("beta")!.credential.claudeAiOauth, fresh);
  assert.deepEqual(active.writes, [{ claudeAiOauth: fresh }]);
  assert.deepEqual(active.merges, [rec.oauthAccount]);
  assert.ok(!existsSync(refreshLock) && !existsSync(claudeLock), "locks released");
});

test("refreshAccount (live account): a live credential for another email is never adopted", async (t) => {
  const { env, home } = await tmpEnv();
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = new FakeVault();
  vault.records.set("beta", staleRec());
  vault.active = "beta";
  const active = new FakeActive(
    { claudeAiOauth: oauth("someone-else", Date.now() + 8 * HOUR) },
    acc("other@example.com"),
  );
  const client = new FakeRefresher(oauth("beta-new", Date.now() + 8 * HOUR));

  const r = await refreshAccount(vault, active, "beta", client, { env });

  assert.equal(r.level, "refreshed");
  assert.deepEqual(client.calls, ["sk-ant-fake-refresh-beta-old"]);
});

test("refreshAccount (vault-only account): no locks, no live writes", async (t) => {
  const { env, home, refreshLock } = await tmpEnv();
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = new FakeVault();
  vault.records.set("beta", staleRec());
  vault.active = "alpha";
  const active = new FakeActive();
  const client = new FakeRefresher(oauth("beta-new", Date.now() + 8 * HOUR));
  let locked = true;
  client.onCall = () => {
    locked = existsSync(refreshLock);
  };

  const r = await refreshAccount(vault, active, "beta", client, { env });

  assert.equal(r.level, "refreshed");
  assert.equal(locked, false);
  assert.equal(active.writes.length, 0);
});

test("ensureHealthy: failed refresh + failed browser login -> both reasons in the detail", async (t) => {
  const { env, home } = await tmpEnv();
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = new FakeVault();
  vault.records.set("beta", staleRec());
  vault.active = "alpha";
  const fetchImpl: FetchImpl = async () =>
    new Response(JSON.stringify({ error: { type: "rate_limit_error", message: "Rate limited." } }), { status: 429 });

  let authorizeUrl = "";
  let listenerAfterTimeout = "";
  const loginAgent: typeof runLoginAgent = async (url, opts, deps) => {
    authorizeUrl = url;
    const handle = await deps!.startCallbackListener!();
    // the listener must outlive the agent's own deadline, or it masks the agent's detail
    listenerAfterTimeout = await Promise.race([
      handle.done.then(
        () => "code",
        (e: Error) => `rejected: ${e.message}`,
      ),
      new Promise<string>((r) => setTimeout(() => r("pending"), (opts.timeoutMs ?? 0) * 3)),
    ]);
    handle.close();
    return { success: false, stage: "timeout", detail: "no authorization after 20ms (last page state: otp-wait at claude.ai/magic-link)" };
  };

  const r = await ensureHealthy(vault, new FakeActive(), "beta", {
    env,
    fetchImpl,
    loginAgent,
    loginTimeoutMs: 20,
    onNotify: () => {},
  });

  assert.equal(r.level, "needs-manual-login");
  assert.match(r.detail ?? "", /refresh: oauth error rate_limit_error \(HTTP 429\): Rate limited\./);
  assert.match(r.detail ?? "", /browser: .*last page state: otp-wait at claude\.ai\/magic-link/);
  assert.equal(listenerAfterTimeout, "pending");
  const u = new URL(authorizeUrl);
  assert.equal(u.origin + u.pathname, "https://claude.com/cai/oauth/authorize");
  assert.equal(u.searchParams.get("login_hint"), "beta@example.com");
});

test("ensureHealthy: invalid_grant from the token endpoint reaches the final detail", async (t) => {
  const { env, home } = await tmpEnv();
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = new FakeVault();
  vault.records.set("beta", staleRec());
  const fetchImpl: FetchImpl = async () =>
    new Response(JSON.stringify({ error: "invalid_grant", error_description: "Refresh token revoked" }), { status: 400 });
  const loginAgent: typeof runLoginAgent = async () => ({ success: false, stage: "no-chrome", detail: "no Chrome" });

  const r = await ensureHealthy(vault, new FakeActive(), "beta", { env, fetchImpl, loginAgent, onNotify: () => {} });
  assert.match(r.detail ?? "", /refresh: oauth error invalid_grant \(HTTP 400\): Refresh token revoked/);
  assert.match(r.detail ?? "", /browser: no Chrome/);
});

test("ensureHealthy: login timeout comes from loginTimeoutMs, else MACSUB_LOGIN_TIMEOUT, else the default", async (t) => {
  const { env, home } = await tmpEnv();
  t.after(() => rm(home, { recursive: true, force: true }));
  const fetchImpl: FetchImpl = async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
  const seen: { timeoutMs: number | undefined; otpTimeoutMs: number | undefined }[] = [];
  const notes: string[] = [];
  const loginAgent: typeof runLoginAgent = async (_url, opts) => {
    seen.push({ timeoutMs: opts.timeoutMs, otpTimeoutMs: opts.otpTimeoutMs });
    return { success: false, stage: "timeout", detail: "no authorization after 1ms (last page state: otp-wait)" };
  };
  const run = async (e: NodeJS.ProcessEnv, extra: { loginTimeoutMs?: number } = {}) => {
    const vault = new FakeVault();
    vault.records.set("beta", staleRec());
    return ensureHealthy(vault, new FakeActive(), "beta", {
      env: e,
      fetchImpl,
      loginAgent,
      onNotify: (m) => notes.push(m),
      ...extra,
    });
  };

  await run(env);
  await run({ ...env, MACSUB_LOGIN_TIMEOUT: "7m" });
  await run({ ...env, MACSUB_LOGIN_TIMEOUT: "7m" }, { loginTimeoutMs: 1234 });

  assert.deepEqual(seen, [
    { timeoutMs: DEFAULT_LOGIN_TIMEOUT_MS, otpTimeoutMs: DEFAULT_OTP_TIMEOUT_MS },
    { timeoutMs: 420_000, otpTimeoutMs: DEFAULT_OTP_TIMEOUT_MS },
    { timeoutMs: 1234, otpTimeoutMs: DEFAULT_OTP_TIMEOUT_MS },
  ]);
  assert.ok(notes.some((n) => /macsub login beta --timeout 10m/.test(n)), "timeout failure suggests --timeout");
});

// ---- browser login captures the claude.ai session cookie ----

const TEST_SESSION_KEY = "sk-ant-test-session-new";

function routedFetch(accountEmail: string | Error): FetchImpl {
  return async (url, init) => {
    if (url === "https://platform.claude.com/v1/oauth/token") {
      const body = JSON.parse(init.body ?? "{}") as { grant_type?: string };
      if (body.grant_type === "authorization_code") {
        return new Response(
          JSON.stringify({
            access_token: "sk-ant-fake-access-new",
            refresh_token: "sk-ant-fake-refresh-new",
            expires_in: 3600,
            refresh_token_expires_in: 86400,
            scope: "user:inference",
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    }
    if (url === "https://claude.ai/api/account") {
      if (accountEmail instanceof Error) throw accountEmail;
      return new Response(
        JSON.stringify({ account: { email_address: accountEmail }, memberships: [{ organization: { uuid: "org-beta@example.com" } }] }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 404 });
  };
}

async function browserLoginWith(
  t: { after: (fn: () => Promise<void>) => void },
  agentSessionKey: string | undefined,
  accountEmail: string | Error,
  existing?: AccountRecord["webSession"],
): Promise<{ r: Awaited<ReturnType<typeof ensureHealthy>>; saved: AccountRecord }> {
  const { env, home } = await tmpEnv();
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = new FakeVault();
  vault.records.set("beta", { ...staleRec(), ...(existing ? { webSession: existing } : {}) });
  const loginAgent: typeof runLoginAgent = async (url) => {
    const state = new URL(url).searchParams.get("state") ?? "";
    return {
      success: true,
      stage: "authorized",
      callback: { code: "CODE", state },
      ...(agentSessionKey !== undefined ? { sessionKey: agentSessionKey } : {}),
    };
  };
  const r = await ensureHealthy(vault, new FakeActive(), "beta", {
    env,
    fetchImpl: routedFetch(accountEmail),
    loginAgent,
    onNotify: () => {},
  });
  return { r, saved: vault.records.get("beta")! };
}

test("browser login: matching-email sessionKey is saved as webSession (fresh, replaces stale)", async (t) => {
  const { r, saved } = await browserLoginWith(t, TEST_SESSION_KEY, "Beta@Example.com", {
    sessionKey: "sk-ant-test-session-old",
    savedAt: 5,
    stale: true,
  });
  assert.equal(r.level, "refreshed");
  assert.equal(saved.webSession?.sessionKey, TEST_SESSION_KEY);
  assert.equal(saved.webSession?.stale, undefined);
  assert.ok((saved.webSession?.savedAt ?? 0) > 5);
});

test("browser login: sessionKey for another email is NOT saved, existing webSession untouched", async (t) => {
  const existing = { sessionKey: "sk-ant-test-session-old", savedAt: 5, stale: true };
  const { r, saved } = await browserLoginWith(t, TEST_SESSION_KEY, "someone-else@example.com", existing);
  assert.equal(r.level, "refreshed");
  assert.deepEqual(saved.webSession, existing);
});

test("browser login: account lookup failure -> not saved, still refreshed", async (t) => {
  const { r, saved } = await browserLoginWith(t, TEST_SESSION_KEY, new Error("network down"));
  assert.equal(r.level, "refreshed");
  assert.equal(saved.webSession, undefined);
});

test("browser login: no sessionKey from the agent -> record has no webSession", async (t) => {
  const { r, saved } = await browserLoginWith(t, undefined, "beta@example.com");
  assert.equal(r.level, "refreshed");
  assert.equal("webSession" in saved, false);
});

test("ensureHealthy forceBrowser: skips refresh AND the saved web session (not marked stale), agent runs isolated", async (t) => {
  const { env, home } = await tmpEnv();
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = new FakeVault();
  const ws = { sessionKey: "sk-ant-sid-fake-saved", savedAt: 5 };
  vault.records.set("beta", { ...staleRec(), webSession: ws });
  const fetched: string[] = [];
  const fetchImpl: FetchImpl = async (url) => {
    fetched.push(String(url));
    return new Response("{}", { status: 500 });
  };
  let agentIsolated: boolean | undefined;
  const loginAgent: typeof runLoginAgent = async (_url, opts) => {
    agentIsolated = opts.isolated;
    return { success: false, stage: "no-chrome", detail: "no Chrome" };
  };
  const r = await ensureHealthy(vault, new FakeActive(), "beta", {
    env, fetchImpl, loginAgent, force: true, forceBrowser: true, magicLink: null, onNotify: () => {},
  });
  assert.equal(r.level, "needs-manual-login");
  assert.equal(agentIsolated, true);
  assert.deepEqual(fetched, [], "no token refresh and no web-session request");
  assert.deepEqual(vault.records.get("beta")!.webSession, ws, "saved web session untouched, not stale");
});

test("ensureHealthy force (no forceBrowser): agent runs in the profile, not isolated", async (t) => {
  const { env, home } = await tmpEnv();
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = new FakeVault();
  vault.records.set("beta", staleRec());
  let agentIsolated: boolean | undefined = true;
  const loginAgent: typeof runLoginAgent = async (_url, opts) => {
    agentIsolated = opts.isolated;
    return { success: false, stage: "no-chrome", detail: "no Chrome" };
  };
  await ensureHealthy(vault, new FakeActive(), "beta", { env, loginAgent, force: true, magicLink: null, onNotify: () => {} });
  assert.equal(agentIsolated, undefined);
});

// ---- #11: macsub login --no-install ----

/** routedFetch plus claude.ai's PKCE authorize (L2 web-session login) */
function websessionFetch(): FetchImpl {
  const base = routedFetch("beta@example.com");
  return async (url, init) => {
    if (String(url).startsWith("https://claude.ai/v1/oauth/") && String(url).endsWith("/authorize")) {
      return new Response(JSON.stringify({ authorization_code: "CODE" }), { status: 200 });
    }
    return base(url, init);
  };
}

async function activeBrowserLogin(
  t: { after: (fn: () => Promise<void>) => void },
  install: boolean | undefined,
): Promise<{ r: Awaited<ReturnType<typeof ensureHealthy>>; vault: FakeVault; active: FakeActive }> {
  const { env, home } = await tmpEnv();
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = new FakeVault();
  vault.records.set("beta", staleRec());
  vault.active = "beta";
  const liveCred = { claudeAiOauth: oauth("beta-live", Date.now() + HOUR) };
  const active = new FakeActive(liveCred, acc("beta@example.com"));
  const loginAgent: typeof runLoginAgent = async (url) => ({
    success: true,
    stage: "authorized",
    callback: { code: "CODE", state: new URL(url).searchParams.get("state") ?? "" },
  });
  const r = await ensureHealthy(vault, active, "beta", {
    env, fetchImpl: routedFetch("beta@example.com"), loginAgent, force: true, magicLink: null, onNotify: () => {},
    ...(install !== undefined ? { install } : {}),
  });
  return { r, vault, active };
}

test("ensureHealthy install:false (#11): active account re-login saved in the vault only, live state untouched", async (t) => {
  const { r, vault, active } = await activeBrowserLogin(t, false);
  assert.equal(r.level, "refreshed");
  assert.equal(vault.records.get("beta")!.credential.claudeAiOauth.accessToken, "sk-ant-fake-access-new");
  assert.deepEqual(active.writes, [], "no credential installed");
  assert.deepEqual(active.merges, [], "no identity merged");
  assert.equal(active.cred!.claudeAiOauth.accessToken, oauth("beta-live", 0).accessToken);
  assert.equal(vault.active, "beta", "active account unchanged");
});

test("ensureHealthy (default): active account re-login is installed", async (t) => {
  const { r, active } = await activeBrowserLogin(t, undefined);
  assert.equal(r.level, "refreshed");
  assert.equal(active.writes.length, 1);
});

test("ensureHealthy install:false (#11): web-session (L2) re-login is not installed either", async (t) => {
  const { env, home } = await tmpEnv();
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = new FakeVault();
  vault.records.set("beta", { ...staleRec(), webSession: { sessionKey: "sk-ant-sid-fake-saved", savedAt: 5 } });
  vault.active = "beta";
  const active = new FakeActive();
  const r = await ensureHealthy(vault, active, "beta", {
    env, fetchImpl: websessionFetch(), force: true, install: false, magicLink: null, onNotify: () => {},
    loginAgent: async () => ({ success: false, stage: "no-chrome", detail: "agent must not run" }),
  });
  assert.equal(r.level, "refreshed", JSON.stringify(r));
  assert.deepEqual(active.writes, []);
  assert.deepEqual(active.merges, []);
});

// ---- the browser login is checked against the account it is for ----

function fetchReportingAccount(email: string): FetchImpl {
  return async (url) => {
    if (url === "https://platform.claude.com/v1/oauth/token") {
      return new Response(
        JSON.stringify({
          access_token: "sk-ant-fake-access-new",
          refresh_token: "sk-ant-fake-refresh-new",
          expires_in: 3600,
          account: { uuid: "u-1", email_address: email },
        }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 404 });
  };
}

for (const install of [true, false]) {
  test(`browser login (install ${install}): tokens for ANOTHER account are not saved or installed`, async (t) => {
    const { env, home } = await tmpEnv();
    t.after(() => rm(home, { recursive: true, force: true }));
    const vault = new FakeVault();
    const before = staleRec();
    vault.records.set("beta", structuredClone(before));
    vault.active = "beta";
    const active = new FakeActive();
    const loginAgent: typeof runLoginAgent = async (url) => ({
      success: true, stage: "authorized", callback: { code: "CODE", state: new URL(url).searchParams.get("state") ?? "" },
    });
    const r = await ensureHealthy(vault, active, "beta", {
      env, fetchImpl: fetchReportingAccount("someone-else@example.com"), loginAgent, force: true, install, magicLink: null, onNotify: () => {},
    });
    assert.equal(r.level, "needs-manual-login");
    assert.match(r.detail ?? "", /someone-else@example\.com/);
    assert.deepEqual(vault.records.get("beta"), before, "vault record unchanged");
    assert.deepEqual(active.writes, []);
  });
}

test("browser login: token response naming the same account (any case) is saved", async (t) => {
  const { env, home } = await tmpEnv();
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = new FakeVault();
  vault.records.set("beta", staleRec());
  const loginAgent: typeof runLoginAgent = async (url) => ({
    success: true, stage: "authorized", callback: { code: "CODE", state: new URL(url).searchParams.get("state") ?? "" },
  });
  const r = await ensureHealthy(vault, new FakeActive(), "beta", {
    env, fetchImpl: fetchReportingAccount("Beta@Example.com"), loginAgent, force: true, magicLink: null, onNotify: () => {},
  });
  assert.equal(r.level, "refreshed");
  assert.equal(vault.records.get("beta")!.credential.claudeAiOauth.accessToken, "sk-ant-fake-access-new");
});
