/** Codex CLI (ChatGPT) account switching (#19). Every test builds its own
 * CODEX_HOME and macsub home under a temp dir, with made-up accounts and fake
 * tokens; nothing here reads the real ~/.codex or calls OpenAI. */
import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { CodexChangedError, CodexStore, codexHome, withAuthLock } from "../src/codex/store.js";
import { accessExpiry, decodeJwt, identityOf, sameLogin } from "../src/codex/identity.js";
import { CodexVault, codexVaultHome } from "../src/codex/vault.js";
import { CODEX_CLIENT_ID, CODEX_TOKEN_URL, applyRefresh } from "../src/codex/oauth.js";
import { CODEX_USAGE_URL, parseCodexUsage, toCandidate } from "../src/codex/usage.js";
import { codexAdd, codexHealth, codexLogout, codexSwap, codexToggleTarget, codexUsageAll, type CodexDeps } from "../src/codex/accounts.js";
import { parseCodexPids } from "../src/codex/sessions.js";
import { runCodex } from "../src/codex/command.js";
import { rankAccounts } from "../src/usage/rank.js";

const TMP = realpathSync(tmpdir());
const NOW = Date.parse("2030-01-10T12:00:00Z");
const DAY = 86_400_000;

function b64url(o: unknown): string {
  return Buffer.from(JSON.stringify(o)).toString("base64url");
}
function jwt(claims: Record<string, unknown>): string {
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url(claims)}.fakesig`;
}

interface Acct {
  email: string;
  accountId: string;
  plan?: string;
}
const A: Acct = { email: "user-a@example.com", accountId: "00000000-0000-4000-8000-00000000000a", plan: "pro" };
const B: Acct = { email: "user-b@example.com", accountId: "00000000-0000-4000-8000-00000000000b", plan: "plus" };
const C: Acct = { email: "user-c@example.com", accountId: "00000000-0000-4000-8000-00000000000c", plan: "plus" };

/** a fake auth.json for `acct`, its tokens tagged `tag`, access token expiring at `exp` (ms) */
function authFor(acct: Acct, tag: string, exp = NOW + 5 * DAY): Record<string, unknown> {
  const authClaim = { chatgpt_account_id: acct.accountId, chatgpt_plan_type: acct.plan ?? "plus", chatgpt_user_id: `user-${tag}` };
  return {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt({ email: acct.email, exp: Math.floor(NOW / 1000) + 3600, "https://api.openai.com/auth": authClaim }),
      access_token: jwt({ exp: Math.floor(exp / 1000), tag, "https://api.openai.com/auth": authClaim }),
      refresh_token: `fake-refresh-${tag}`,
      account_id: acct.accountId,
    },
    last_refresh: new Date(NOW - DAY).toISOString(),
  };
}

function setup(opts: { config?: string } = {}) {
  const root = mkdtempSync(join(TMP, "macsub-codex-"));
  const cx = join(root, "codex-home");
  mkdirSync(cx);
  if (opts.config !== undefined) writeFileSync(join(cx, "config.toml"), opts.config);
  const macsub = join(root, "macsub");
  const env = { HOME: root, MACSUB_HOME: macsub, CODEX_HOME: cx } as NodeJS.ProcessEnv;
  return { root, cx, macsub, env, authFile: join(cx, "auth.json") };
}

function putLive(authFile: string, auth: Record<string, unknown>): void {
  writeFileSync(authFile, JSON.stringify(auth, null, 2), { mode: 0o600 });
}
function readLive(authFile: string): Record<string, unknown> {
  return JSON.parse(readFileSync(authFile, "utf8")) as Record<string, unknown>;
}
function refreshTok(auth: Record<string, unknown> | null | undefined): string | undefined {
  return (auth?.tokens as { refresh_token?: string } | undefined)?.refresh_token;
}

type FetchCall = { url: string; init: { method?: string; headers?: Record<string, string>; body?: string } };

function fakeFetch(handler: (url: string, init: FetchCall["init"]) => { status: number; body: unknown }) {
  const calls: FetchCall[] = [];
  const fn = async (url: string, init: FetchCall["init"] = {}) => {
    calls.push({ url, init });
    const r = handler(url, init);
    const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => text, json: async () => JSON.parse(text) };
  };
  return { fn, calls };
}

function usageBody(primaryPct: number, secondaryPct: number, secondaryResetIn = 3 * DAY, plan = "pro") {
  return {
    plan_type: plan,
    rate_limit: {
      allowed: true,
      limit_reached: primaryPct >= 100 || secondaryPct >= 100,
      primary_window: { used_percent: primaryPct, limit_window_seconds: 18_000, reset_after_seconds: 3600, reset_at: Math.floor((NOW + 3_600_000) / 1000) },
      secondary_window: { used_percent: secondaryPct, limit_window_seconds: 604_800, reset_after_seconds: secondaryResetIn / 1000, reset_at: Math.floor((NOW + secondaryResetIn) / 1000) },
    },
  };
}

function deps(s: ReturnType<typeof setup>, over: Partial<CodexDeps> = {}): CodexDeps {
  return {
    store: new CodexStore(codexHome(s.env)),
    vault: new CodexVault(codexVaultHome(s.env)),
    fetch: fakeFetch(() => ({ status: 500, body: "no network in tests" })).fn,
    detectSessions: async () => [],
    now: () => NOW,
    sleep: async () => {},
    recheckMs: 0,
    ...over,
  };
}

/* ------------------------------------------------------------ identity */

test("identityOf reads email, account id and plan from the id_token claims", () => {
  const id = identityOf(authFor(A, "a1"));
  assert.deepEqual(id, { email: A.email, accountId: A.accountId, plan: "pro" });
  assert.equal(identityOf({ auth_mode: "apikey", OPENAI_API_KEY: "sk-fake" }), null);
  assert.equal(decodeJwt("not-a-jwt"), null);
});

test("accessExpiry is the access token's exp in ms; sameLogin compares the tokens", () => {
  const a = authFor(A, "a1", NOW + DAY);
  assert.equal(accessExpiry(a), Math.floor((NOW + DAY) / 1000) * 1000);
  assert.ok(sameLogin(a, JSON.parse(JSON.stringify(a))));
  assert.ok(!sameLogin(a, authFor(A, "a2")));
});

/* --------------------------------------------------------------- store */

test("codexHome: MACSUB_CODEX_HOME, then CODEX_HOME, then ~/.codex", () => {
  assert.equal(codexHome({ HOME: "/h" }), "/h/.codex");
  assert.equal(codexHome({ HOME: "/h", CODEX_HOME: "/c" }), "/c");
  assert.equal(codexHome({ HOME: "/h", CODEX_HOME: "/c", MACSUB_CODEX_HOME: "/m" }), "/m");
});

test("store writes auth.json atomically at 0600, and refuses when the file changed since it was read", async () => {
  const s = setup();
  const store = new CodexStore(s.cx);
  assert.equal(await store.read(), null);
  await store.write(authFor(A, "a1"), null);
  assert.equal(statSync(s.authFile).mode & 0o777, 0o600);
  const live = await store.read();
  assert.equal(refreshTok(live!.auth), "fake-refresh-a1");
  putLive(s.authFile, authFor(A, "a2")); // Codex refreshed meanwhile
  await assert.rejects(store.write(authFor(B, "b1"), live!.text), CodexChangedError);
  assert.equal(refreshTok(readLive(s.authFile)), "fake-refresh-a2");
  await store.write(null, (await store.read())!.text);
  assert.equal(existsSync(s.authFile), false);
});

test("store refuses keyring, auto and ephemeral credential stores", async () => {
  for (const mode of ["keyring", "auto", "ephemeral"]) {
    const s = setup({ config: `model = "x"\ncli_auth_credentials_store = "${mode}"\n` });
    putLive(s.authFile, authFor(A, "a1"));
    await assert.rejects(new CodexStore(s.cx).read(), new RegExp(`cli_auth_credentials_store = "${mode}"`));
  }
  const ok = setup({ config: `cli_auth_credentials_store = "file"\n[profiles.x]\nmodel = "y"\n` });
  putLive(ok.authFile, authFor(A, "a1"));
  assert.ok(await new CodexStore(ok.cx).read());
});

test("withAuthLock takes the same flock Codex takes on auth.json.lock", async () => {
  const s = setup();
  const lockFile = join(s.cx, "auth.json.lock");
  // another process (standing in for Codex) holds the lock for a moment
  const holder = spawn("perl", ["-MFcntl=:flock", "-e", 'open(F,">>",$ARGV[0]) or die; flock(F,LOCK_EX) or die; print "held\\n"; $|=1; select(undef,undef,undef,0.6);', lockFile], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((r) => holder.stdout.once("data", () => r()));
  const t0 = Date.now();
  await withAuthLock(lockFile, async () => {});
  assert.ok(Date.now() - t0 >= 300, "waited for the other holder");
  await assert.rejects(
    (async () => {
      const h2 = spawn("perl", ["-MFcntl=:flock", "-e", 'open(F,">>",$ARGV[0]) or die; flock(F,LOCK_EX) or die; print "held\\n"; $|=1; select(undef,undef,undef,3);', lockFile], { stdio: ["ignore", "pipe", "inherit"] });
      await new Promise<void>((r) => h2.stdout.once("data", () => r()));
      try {
        await withAuthLock(lockFile, async () => {}, { waitMs: 300 });
      } finally {
        h2.kill();
      }
    })(),
    /auth\.json\.lock/,
  );
});

/* ----------------------------------------------------------------- add */

test("add saves the live login under its own codex/ dir and leaves the Claude vault alone", async () => {
  const s = setup();
  putLive(s.authFile, authFor(A, "a1"));
  const d = deps(s);
  const { record } = await codexAdd(d, "alpha");
  assert.equal(record.identity?.email, A.email);
  assert.equal(await d.vault.activeAccount(), "alpha");
  const file = join(s.macsub, "codex", "accounts", "alpha.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(existsSync(join(s.macsub, "accounts")), false, "no Claude accounts dir created");
  // the record keeps every key of auth.json, unknown ones included
  putLive(s.authFile, { ...authFor(A, "a2"), future_key: { x: 1 } });
  const again = await codexAdd(d, "alpha");
  assert.deepEqual((again.record.auth as { future_key?: unknown }).future_key, { x: 1 });
});

test("add refuses another account's name without --force, and needs a ChatGPT login", async () => {
  const s = setup();
  const d = deps(s);
  await assert.rejects(codexAdd(d, "alpha"), /codex login/);
  putLive(s.authFile, { auth_mode: "apikey", OPENAI_API_KEY: "sk-fake" });
  await assert.rejects(codexAdd(d, "alpha"), /ChatGPT/);
  putLive(s.authFile, authFor(A, "a1"));
  await codexAdd(d, "alpha");
  putLive(s.authFile, authFor(B, "b1"));
  await assert.rejects(codexAdd(d, "alpha"), /holds user-a@example.com/);
  await codexAdd(d, "alpha", { force: true });
  assert.equal((await d.vault.get("alpha"))!.identity!.email, B.email);
  await assert.rejects(codexAdd(d, "../x"), /bad Codex account name/);
});

/* ---------------------------------------------------------------- swap */

async function twoAccounts() {
  const s = setup();
  const d = deps(s);
  putLive(s.authFile, authFor(B, "b1"));
  await codexAdd(d, "beta");
  putLive(s.authFile, authFor(A, "a1"));
  await codexAdd(d, "alpha");
  return { s, d };
}

test("swap saves the live login (rotated by Codex) into its account, then installs the target", async () => {
  const { s, d } = await twoAccounts();
  putLive(s.authFile, authFor(A, "a2")); // Codex rotated alpha's tokens in place
  const r = await codexSwap(d, "beta");
  assert.equal(r.from, "alpha");
  assert.equal(r.to, "beta");
  assert.equal(refreshTok(readLive(s.authFile)), "fake-refresh-b1");
  assert.equal(refreshTok((await d.vault.get("alpha"))!.auth), "fake-refresh-a2");
  assert.equal(await d.vault.activeAccount(), "beta");
  assert.equal(statSync(s.authFile).mode & 0o777, 0o600);
  // bare swap with two accounts toggles back
  assert.equal(await codexToggleTarget(d.vault), "alpha");
  await codexSwap(d, "alpha");
  assert.equal(refreshTok(readLive(s.authFile)), "fake-refresh-a2");
});

test("swap never files a login made outside macsub under the wrong name", async () => {
  const { s, d } = await twoAccounts();
  putLive(s.authFile, authFor(C, "c1")); // codex login as an unsaved account
  await assert.rejects(codexSwap(d, "beta"), /not saved/);
  assert.equal(refreshTok(readLive(s.authFile)), "fake-refresh-c1", "live login untouched");
  assert.equal(refreshTok((await d.vault.get("alpha"))!.auth), "fake-refresh-a1", "alpha untouched");
  const r = await codexSwap(d, "beta", { discardLive: true });
  assert.ok(r.warnings.some((w) => /not saved/.test(w)));
  assert.equal(refreshTok(readLive(s.authFile)), "fake-refresh-b1");
});

test("swap to the account that is already live only updates its vault copy", async () => {
  const { s, d } = await twoAccounts();
  putLive(s.authFile, authFor(A, "a3"));
  const r = await codexSwap(d, "alpha");
  assert.equal(r.alreadyActive, true);
  assert.equal(refreshTok((await d.vault.get("alpha"))!.auth), "fake-refresh-a3");
});

test("a login a running session writes back right after the swap is saved to its account and the swap redone", async () => {
  const { s, d } = await twoAccounts();
  let wrote = false;
  d.sleep = async () => {
    if (!wrote) {
      wrote = true;
      putLive(s.authFile, authFor(A, "a9")); // alpha's session refreshed over the swap
    }
  };
  d.detectSessions = async () => [4242];
  const r = await codexSwap(d, "beta");
  assert.equal(refreshTok(readLive(s.authFile)), "fake-refresh-b1");
  assert.equal(refreshTok((await d.vault.get("alpha"))!.auth), "fake-refresh-a9");
  assert.deepEqual(r.runningSessions, [4242]);
});

/* -------------------------------------------------------------- logout */

test("logout saves the live login into its account and removes auth.json", async () => {
  const { s, d } = await twoAccounts();
  putLive(s.authFile, authFor(A, "a4"));
  const r = await codexLogout(d);
  assert.equal(r.savedAs, "alpha");
  assert.equal(existsSync(s.authFile), false);
  assert.equal(refreshTok((await d.vault.get("alpha"))!.auth), "fake-refresh-a4");
  assert.equal(await d.vault.activeAccount(), null);
});

/* ------------------------------------------------------- refresh/health */

test("applyRefresh replaces only the tokens the server returned and stamps last_refresh", () => {
  const before = authFor(A, "a1");
  const after = applyRefresh(before, { access_token: "new-access", refresh_token: "new-refresh" }, NOW);
  const t = after.tokens as Record<string, string>;
  assert.equal(t.access_token, "new-access");
  assert.equal(t.refresh_token, "new-refresh");
  assert.equal(t.id_token, (before.tokens as Record<string, string>).id_token);
  assert.equal(after.last_refresh, new Date(NOW).toISOString());
});

test("health refreshes an expired saved account, but never refreshes the live one", async () => {
  const s = setup();
  putLive(s.authFile, authFor(B, "b1", NOW - DAY)); // beta: expired access token
  const d0 = deps(s);
  await codexAdd(d0, "beta");
  putLive(s.authFile, authFor(A, "a1", NOW - DAY)); // alpha live, also expired
  await codexAdd(d0, "alpha");
  const f = fakeFetch((url, init) => {
    if (url === CODEX_TOKEN_URL) {
      const body = JSON.parse(init.body ?? "{}") as Record<string, string>;
      assert.equal(body.grant_type, "refresh_token");
      assert.equal(body.client_id, CODEX_CLIENT_ID);
      assert.equal(body.refresh_token, "fake-refresh-b1", "only beta is refreshed");
      return { status: 200, body: { access_token: jwt({ exp: Math.floor((NOW + 10 * DAY) / 1000) }), refresh_token: "fake-refresh-b2" } };
    }
    if (url === CODEX_USAGE_URL) return { status: 200, body: usageBody(10, 20) };
    return { status: 404, body: "" };
  });
  const rows = await codexHealth(deps(s, { fetch: f.fn }));
  const by = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.equal(by.beta!.level, "refreshed");
  assert.equal(by.alpha!.level, "live");
  assert.equal(refreshTok((await d0.vault.get("beta"))!.auth), "fake-refresh-b2");
  assert.equal(f.calls.filter((c) => c.url === CODEX_TOKEN_URL).length, 1);
  // the usage probe carries the account id header
  const probe = f.calls.find((c) => c.url === CODEX_USAGE_URL && c.init.headers?.["chatgpt-account-id"] === B.accountId);
  assert.ok(probe, "probed beta with its account id");
});

test("health reports needs-login when the refresh token is refused, and exits 1", async () => {
  const s = setup();
  putLive(s.authFile, authFor(B, "b1", NOW - DAY));
  const d0 = deps(s);
  await codexAdd(d0, "beta");
  putLive(s.authFile, authFor(A, "a1"));
  await codexAdd(d0, "alpha");
  const f = fakeFetch((url) =>
    url === CODEX_TOKEN_URL ? { status: 401, body: { error: { code: "refresh_token_reused" } } } : { status: 200, body: usageBody(0, 0) },
  );
  const rows = await codexHealth(deps(s, { fetch: f.fn }));
  assert.equal(rows.find((r) => r.name === "beta")!.level, "needs-login");
  assert.equal(await runCodex(["health"], deps(s, { fetch: f.fn })), 1);
  assert.equal(await runCodex(["health", "alpha"], deps(s, { fetch: f.fn })), 0);
});

test("health never refreshes an account that became live after it looked (a swap in between)", async () => {
  const s = setup();
  putLive(s.authFile, authFor(B, "b1", NOW - DAY)); // beta: expired, due a refresh
  const d0 = deps(s);
  await codexAdd(d0, "beta");
  putLive(s.authFile, authFor(A, "a1"));
  await codexAdd(d0, "alpha");
  const f = fakeFetch((url) => (url === CODEX_TOKEN_URL ? { status: 200, body: { access_token: "x", refresh_token: "y" } } : { status: 200, body: usageBody(0, 0) }));
  const d = deps(s, { fetch: f.fn });
  // health reads alpha as live, then a swap installs beta before beta's refresh
  const realRead = d.store.read.bind(d.store);
  let reads = 0;
  d.store.read = async () => {
    const r = await realRead();
    if (++reads === 1) putLive(s.authFile, authFor(B, "b1", NOW - DAY));
    return r;
  };
  const rows = await codexHealth(d);
  assert.equal(f.calls.filter((c) => c.url === CODEX_TOKEN_URL).length, 0, "the now-live beta was not refreshed");
  assert.equal(rows.find((r) => r.name === "beta")!.level, "live");
  assert.equal(refreshTok((await d0.vault.get("beta"))!.auth), "fake-refresh-b1");
});

test("health spends a shared refresh token once when two names hold the same login", async () => {
  const s = setup();
  putLive(s.authFile, authFor(B, "b1", NOW - DAY));
  const d0 = deps(s);
  await codexAdd(d0, "beta");
  const dup = await codexAdd(d0, "beta2");
  assert.match(dup.warnings.join("\n"), /also saved as "beta"/);
  putLive(s.authFile, authFor(A, "a1"));
  await codexAdd(d0, "alpha");
  let spent = false;
  const f = fakeFetch((url) => {
    if (url !== CODEX_TOKEN_URL) return { status: 200, body: usageBody(0, 0) };
    if (spent) return { status: 401, body: { error: { code: "refresh_token_reused" } } };
    spent = true;
    return { status: 200, body: { access_token: jwt({ exp: Math.floor((NOW + 10 * DAY) / 1000) }), refresh_token: "fake-refresh-b2" } };
  });
  const rows = await codexHealth(deps(s, { fetch: f.fn }));
  assert.equal(f.calls.filter((c) => c.url === CODEX_TOKEN_URL).length, 1);
  for (const n of ["beta", "beta2"]) {
    assert.equal(rows.find((r) => r.name === n)!.level, "refreshed", n);
    assert.equal(refreshTok((await d0.vault.get(n))!.auth), "fake-refresh-b2", n);
  }
});

test("a 403 from the usage probe is a probe error, not a refused login (no refresh)", async () => {
  const s = setup();
  putLive(s.authFile, authFor(B, "b1"));
  const d0 = deps(s);
  await codexAdd(d0, "beta");
  putLive(s.authFile, authFor(A, "a1"));
  await codexAdd(d0, "alpha");
  const f = fakeFetch((url) => (url === CODEX_USAGE_URL ? { status: 403, body: "" } : { status: 200, body: {} }));
  const rows = await codexHealth(deps(s, { fetch: f.fn }));
  const beta = rows.find((r) => r.name === "beta")!;
  assert.equal(beta.level, "fresh");
  assert.match(beta.probeError ?? "", /403/);
  assert.equal(f.calls.filter((c) => c.url === CODEX_TOKEN_URL).length, 0);
});

/* --------------------------------------------------------- usage/rank */

test("parseCodexUsage reads the live shape: one 7-day primary window, no secondary", () => {
  const body = {
    plan_type: "pro",
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: { used_percent: 9, limit_window_seconds: 604800, reset_after_seconds: 3 * 86400, reset_at: Math.floor((NOW + 3 * DAY) / 1000) },
      secondary_window: null,
    },
    credits: { has_credits: false, unlimited: false, balance: "0" },
  };
  const u = parseCodexUsage(body, NOW);
  assert.equal(u.short, undefined);
  assert.equal(u.weekly?.pct, 9);
  assert.equal(u.weekly?.resetsAt, NOW + 3 * DAY);
  assert.equal(toCandidate("alpha", u).limitedUntil, undefined);
  // the server saying the limit is reached blocks it until the window resets, whatever the percent
  const blocked = parseCodexUsage({ ...body, rate_limit: { ...body.rate_limit, allowed: false, limit_reached: true } }, NOW);
  assert.equal(toCandidate("alpha", blocked).limitedUntil, NOW + 3 * DAY);
});

test("parseCodexUsage maps the weekly window to weekly and a spent short window to limitedUntil", () => {
  const u = parseCodexUsage(usageBody(100, 40), NOW);
  assert.equal(u.plan, "pro");
  assert.equal(u.weekly?.pct, 40);
  assert.equal(u.short?.pct, 100);
  const c = toCandidate("alpha", u);
  assert.equal(c.usage?.weekly?.pct, 40);
  assert.equal(c.limitedUntil, NOW + 3_600_000);
  // windows are picked by length, not position
  const swapped = usageBody(5, 70);
  const rl = swapped.rate_limit as Record<string, unknown>;
  [rl.primary_window, rl.secondary_window] = [rl.secondary_window, rl.primary_window];
  assert.equal(parseCodexUsage(swapped, NOW).weekly?.pct, 70);
});

test("usage ranks accounts with the Claude rule: soonest weekly reset first", async () => {
  const { s } = await twoAccounts();
  const f = fakeFetch((url, init) => {
    if (url !== CODEX_USAGE_URL) return { status: 404, body: "" };
    const acct = init.headers?.["chatgpt-account-id"];
    return { status: 200, body: acct === A.accountId ? usageBody(0, 80, 6 * DAY) : usageBody(0, 30, 1 * DAY, "plus") };
  });
  const rows = await codexUsageAll(deps(s, { fetch: f.fn }));
  const ranked = rankAccounts(rows.map((r) => toCandidate(r.name, r.usage!)), NOW);
  assert.equal(ranked[0]!.name, "beta");
  assert.equal(await runCodex(["usage", "--json"], deps(s, { fetch: f.fn })), 0);
  assert.equal(await runCodex(["swap", "--best"], deps(s, { fetch: f.fn })), 0);
  assert.equal(refreshTok(readLive(s.authFile)), "fake-refresh-b1");
});

/* ------------------------------------------------------------ sessions */

test("parseCodexPids counts codex binaries, not shells or editors that mention codex", () => {
  const ps = [
    "  101 /usr/local/bin/codex --model x",
    "  102 /opt/codex/releases/0.174.0/bin/codex app-server",
    "  103 bash /tmp/bin/codex",
    "  104 vim codex.md",
    "  105 /usr/local/bin/codex login",
    "  106 node /usr/local/lib/node_modules/@openai/codex/bin/codex.js",
  ].join("\n");
  // 102 is an app server (Codex app, IDE extension): listed apart, not a session to resume (#45)
  assert.deepEqual(parseCodexPids(ps, 1), [101, 106]);
});

/* ------------------------------------------------------------- command */

test("runCodex ls/current/rm round trip and help", async () => {
  const { s, d } = await twoAccounts();
  assert.equal(await runCodex(["ls"], d), 0);
  assert.equal(await runCodex(["current"], d), 0);
  putLive(s.authFile, authFor(C, "c1"));
  assert.equal(await runCodex(["current"], d), 2, "warns when the live login is not the active account");
  assert.equal(await runCodex(["rm", "beta"], d), 0);
  assert.equal(await d.vault.get("beta"), null);
  assert.equal(await runCodex(["--help"], d), 0);
  assert.equal(await runCodex([], d), 1);
});
