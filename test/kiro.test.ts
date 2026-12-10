/** Kiro account switching (#17). Every test builds its own Kiro database under a
 * temp dir; nothing here opens the real Kiro database or runs the real kiro-cli. */
import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync, chmodSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { KiroChangedError, KiroStore, kiroDbPath, accessExpiry, loginMethod, type KiroLogin } from "../src/kiro/store.js";
import { KiroVault, kiroVaultHome, type KiroIdentity } from "../src/kiro/vault.js";
import { kiroAdd, kiroLogout, kiroSwap, kiroToggleTarget, type KiroDeps } from "../src/kiro/accounts.js";
import { cliWhoami, isKiroChat, parseKiroChatPids, parseWhoami } from "../src/kiro/cli-probe.js";
import { runKiro } from "../src/kiro/command.js";

// node:sqlite needs Node 22.13+; package.json allows older 22.x for the Claude commands
const sqlite = await import("node:sqlite").catch(() => null);
const dbTest = sqlite ? test : test.skip;

const execFileP = promisify(execFile);
const TMP = realpathSync(tmpdir());

function social(tag: string, provider = "github", expires = "2030-01-01T00:00:00Z"): string {
  return JSON.stringify({
    access_token: `fake-access-${tag}`,
    refresh_token: `fake-refresh-${tag}`,
    expires_at: expires,
    provider,
    profile_arn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/FAKE",
  });
}
function odic(tag: string): string {
  return JSON.stringify({ access_token: `fake-access-${tag}`, refresh_token: `fake-refresh-${tag}`, expires_at: "2030-01-01T00:00:00Z", region: "us-east-1" });
}
const PROFILE = JSON.stringify({ arn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/FAKE", profile_name: "fake" });
const PROFILE_B = JSON.stringify({ arn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/FAKE-B", profile_name: "fake-b" });
const IDC_STATE = {
  "api.codewhisperer.profile": PROFILE_B,
  "auth.idc.start-url": "https://example.awsapps.com/start",
  "auth.idc.region": "us-east-1",
};
const A: KiroIdentity = { email: "a@example.com", provider: "Github" };
const B: KiroIdentity = { email: "b@example.com", provider: "BuilderId" };
const C: KiroIdentity = { email: "c@example.com", provider: "Google" };
/** what kiro-cli 3.x prints after the JSON of `whoami -f json` for an Identity Center login (#18; made-up values) */
const PROFILE_BLOCK = "\nProfile:\nfake-profile\narn:aws:codewhisperer:us-east-1:000000000000:profile/FAKE\n\n";

interface Env {
  dir: string;
  db: string;
  store: KiroStore;
  vault: KiroVault;
  who: { id: KiroIdentity | Error; calls: number };
  deps: KiroDeps;
}

function openDb(path: string, readOnly = false) {
  return new sqlite!.DatabaseSync(path, { readOnly });
}

/** a temp home with a database shaped like kiro-cli 3.x's */
function setup(seed: Record<string, string> = { "kirocli:social:token": social("a") }): Env {
  const dir = mkdtempSync(join(TMP, "macsub-kiro-"));
  const db = join(dir, "Library", "Application Support", "kiro-cli", "data.sqlite3");
  assert.ok(db.startsWith(TMP), "test database must live under the temp dir");
  mkdirSync(join(db, ".."), { recursive: true });
  const d = openDb(db);
  d.exec(`CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT);
          CREATE TABLE state (key TEXT PRIMARY KEY, value BLOB);
          CREATE TABLE conversations (key TEXT PRIMARY KEY, value TEXT);`);
  const ins = d.prepare("INSERT INTO auth_kv VALUES (?, ?)");
  for (const [k, v] of Object.entries(seed)) ins.run(k, v);
  ins.run("kirocli:auth:last-forced-refresh-at", "12345");
  d.prepare("INSERT INTO state VALUES (?, ?)").run("api.codewhisperer.profile", PROFILE);
  d.prepare("INSERT INTO state VALUES (?, ?)").run("some.other.setting", "keep-me");
  d.prepare("INSERT INTO conversations VALUES (?, ?)").run("/work", "history");
  d.close();
  const store = new KiroStore(db);
  const vault = new KiroVault(join(dir, ".macsub", "kiro"));
  const who: Env["who"] = { id: A, calls: 0 };
  const deps: KiroDeps = {
    store,
    vault,
    whoami: async () => {
      who.calls++;
      if (who.id instanceof Error) throw who.id;
      return who.id;
    },
    detectSessions: async () => [],
    recheckMs: 0,
    sleep: async () => {},
  };
  return { dir, db, store, vault, who, deps };
}

function rows(db: string, table: string): Record<string, unknown> {
  const d = openDb(db, true);
  const out: Record<string, unknown> = {};
  for (const r of d.prepare(`SELECT key, value FROM ${table}`).all() as Array<{ key: string; value: unknown }>) out[r.key] = r.value;
  d.close();
  return out;
}
function accountRows(db: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(rows(db, "auth_kv")).filter(([k]) => /^kirocli:(social|odic|external-idp):/.test(k)));
}

/** replace the live login (all account rows, and the account state rows when given), as kiro-cli login would */
function setLive(db: string, auth: Record<string, string>, state?: Record<string, string>): void {
  const d = openDb(db);
  d.exec("DELETE FROM auth_kv WHERE key LIKE 'kirocli:social:%' OR key LIKE 'kirocli:odic:%' OR key LIKE 'kirocli:external-idp:%'");
  const ins = d.prepare("INSERT INTO auth_kv VALUES (?, ?)");
  for (const [k, v] of Object.entries(auth)) ins.run(k, v);
  if (state) {
    d.exec("DELETE FROM state WHERE key IN ('api.codewhisperer.profile','auth.idc.start-url','auth.idc.region','api.selectedCustomization')");
    for (const [k, v] of Object.entries(state)) d.prepare("INSERT INTO state VALUES (?, ?)").run(k, v);
  }
  d.close();
}

/** one row upserted, as a running session's token refresh does */
function upsert(db: string, key: string, value: string): void {
  const d = openDb(db);
  d.prepare("INSERT OR REPLACE INTO auth_kv VALUES (?, ?)").run(key, value);
  d.close();
}

/** saved: alpha (social/github, a@) and beta (odic + Identity Center state, b@); alpha live */
async function twoAccounts(e: Env): Promise<void> {
  await kiroAdd(e.deps, "alpha");
  setLive(e.db, { "kirocli:odic:token": odic("b"), "kirocli:odic:device-registration": '{"client_id":"fake"}' }, IDC_STATE);
  e.who.id = B;
  await kiroAdd(e.deps, "beta");
  setLive(e.db, { "kirocli:social:token": social("a") }, { "api.codewhisperer.profile": PROFILE });
  await e.vault.setActive("alpha");
  e.who.id = A;
  e.who.calls = 0;
}

/** adds gamma (social/google, c@) next to alpha (social/github): both use one method */
async function addGamma(e: Env): Promise<void> {
  if (!(await e.vault.get("alpha"))) {
    e.who.id = A;
    await kiroAdd(e.deps, "alpha");
  }
  setLive(e.db, { "kirocli:social:token": social("c", "google") });
  e.who.id = C;
  await kiroAdd(e.deps, "gamma");
  setLive(e.db, { "kirocli:social:token": social("a") }, { "api.codewhisperer.profile": PROFILE });
  await e.vault.setActive("alpha");
  e.who.id = A;
  e.who.calls = 0;
}

test("kiro paths: default database path comes from HOME; MACSUB_KIRO_DB overrides it", () => {
  assert.equal(kiroDbPath({ HOME: "/h" }, "darwin"), "/h/Library/Application Support/kiro-cli/data.sqlite3");
  assert.equal(kiroDbPath({ HOME: "/h" }, "linux"), "/h/.local/share/kiro-cli/data.sqlite3");
  assert.equal(kiroDbPath({ HOME: "/h", XDG_DATA_HOME: "/x" }, "linux"), "/x/kiro-cli/data.sqlite3");
  assert.equal(kiroDbPath({ HOME: "/h", MACSUB_KIRO_DB: "/stub.sqlite3" }, "darwin"), "/stub.sqlite3");
  assert.equal(kiroVaultHome({ HOME: "/h" }), "/h/.macsub/kiro");
  assert.equal(kiroVaultHome({ HOME: "/h", MACSUB_HOME: "/m" }), "/m/kiro");
});

dbTest("kiro add: saves only the account rows plus the account state rows, 0600, and marks it active", async () => {
  const e = setup();
  const { record, warnings } = await kiroAdd(e.deps, "alpha");
  assert.deepEqual(warnings, []);
  assert.deepEqual(Object.keys(record.login.auth), ["kirocli:social:token"]);
  assert.deepEqual(record.login.state, { "api.codewhisperer.profile": { type: "text", value: PROFILE } });
  assert.deepEqual(record.identity, A);
  assert.equal(await e.vault.activeAccount(), "alpha");
  const file = join(e.dir, ".macsub", "kiro", "accounts", "alpha.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(e.dir, ".macsub", "kiro")).mode & 0o777, 0o700);
  assert.equal(loginMethod(record.login), "social/github");
  assert.equal(accessExpiry(record.login), Date.parse("2030-01-01T00:00:00Z"));
});

dbTest("kiro add: no live login is an error naming kiro-cli login", async () => {
  const e = setup({});
  await assert.rejects(kiroAdd(e.deps, "x"), /kiro-cli login/);
});

dbTest("kiro add: whoami failing still saves, with a warning", async () => {
  const e = setup();
  e.who.id = new Error("kiro-cli whoami failed: offline");
  const { record, warnings } = await kiroAdd(e.deps, "alpha");
  assert.equal(record.identity, null);
  assert.match(warnings[0]!, /without an email/);
});

dbTest("kiro add: whoami runs before the rows are read, so a token it refreshes is the one saved", async () => {
  const e = setup();
  e.deps.whoami = async () => {
    upsert(e.db, "kirocli:social:token", social("a-by-whoami"));
    return A;
  };
  const { record } = await kiroAdd(e.deps, "alpha");
  assert.equal(record.login.auth["kirocli:social:token"], social("a-by-whoami"));
});

dbTest("kiro add: bad names and a name clash are refused", async () => {
  const e = setup();
  for (const bad of ["a b", "--help", "x.tmp", ".hidden", "a/b", ""]) {
    await assert.rejects(kiroAdd(e.deps, bad), /bad Kiro account name/, bad);
  }
  // what a case-insensitive file system does with "Work" then "work"
  mkdirSync(join(e.dir, ".macsub", "kiro", "accounts"), { recursive: true });
  writeFileSync(join(e.dir, ".macsub", "kiro", "accounts", "work.json"), JSON.stringify({ kind: "kiro", name: "Work" }));
  await assert.rejects(kiroAdd(e.deps, "work"), /clashes with the saved account "Work"/);
});

dbTest("kiro add: an existing name holding another account needs --force", async () => {
  const e = setup();
  await kiroAdd(e.deps, "alpha");
  setLive(e.db, { "kirocli:social:token": social("c", "google") });
  e.who.id = C;
  await assert.rejects(kiroAdd(e.deps, "alpha"), /"alpha" holds a@example\.com via Github, but the live login is c@example\.com via Google/);
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a"));
  e.who.id = new Error("offline");
  await assert.rejects(kiroAdd(e.deps, "alpha"), /can't confirm/);
  e.who.id = C;
  await kiroAdd(e.deps, "alpha", { force: true });
  assert.deepEqual((await e.vault.get("alpha"))!.identity, C);
  // the same account again (a refreshed token) needs no --force
  upsert(e.db, "kirocli:social:token", social("c2", "google"));
  await kiroAdd(e.deps, "alpha");
});

dbTest("kiro add: a live login with two methods' tokens is refused", async () => {
  const e = setup({ "kirocli:social:token": social("a"), "kirocli:odic:token": odic("b") });
  await assert.rejects(kiroAdd(e.deps, "x"), /tokens for odic and social/);
});

dbTest("kiro swap: installs the target's rows and state, drops the other method's rows, leaves everything else alone", async () => {
  const e = setup();
  await twoAccounts(e);
  const r = await kiroSwap(e.deps, "beta");
  assert.equal(r.from, "alpha");
  assert.equal(r.to, "beta");
  assert.equal(r.savedLiveAs, "alpha");
  assert.deepEqual(accountRows(e.db), { "kirocli:odic:token": odic("b"), "kirocli:odic:device-registration": '{"client_id":"fake"}' });
  assert.equal(rows(e.db, "auth_kv")["kirocli:auth:last-forced-refresh-at"], "12345", "non-account auth rows untouched");
  const state = rows(e.db, "state");
  assert.equal(state["some.other.setting"], "keep-me");
  assert.equal(state["api.codewhisperer.profile"], PROFILE_B);
  assert.equal(state["auth.idc.start-url"], "https://example.awsapps.com/start");
  assert.equal(state["auth.idc.region"], "us-east-1");
  assert.deepEqual(rows(e.db, "conversations"), { "/work": "history" });
  assert.equal(await e.vault.activeAccount(), "beta");
  // and back: the Identity Center rows go with beta
  await kiroSwap(e.deps, "alpha");
  const back = rows(e.db, "state");
  assert.equal(back["auth.idc.start-url"], undefined);
  assert.equal(back["auth.idc.region"], undefined);
  assert.equal(back["api.codewhisperer.profile"], PROFILE);
  assert.equal(back["some.other.setting"], "keep-me");
});

dbTest("kiro swap: the outgoing account is re-saved from the live rows (Kiro rotated its token)", async () => {
  const e = setup();
  await twoAccounts(e);
  upsert(e.db, "kirocli:social:token", social("a-rotated"));
  await kiroSwap(e.deps, "beta");
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a-rotated"));
  e.who.id = B;
  await kiroSwap(e.deps, "alpha");
  assert.equal(accountRows(e.db)["kirocli:social:token"], social("a-rotated"), "swapping back installs the rotated token");
});

dbTest("kiro swap: a token whoami refreshes is the one saved", async () => {
  const e = setup();
  await twoAccounts(e);
  upsert(e.db, "kirocli:social:token", social("a-rot1"));
  e.deps.whoami = async () => {
    upsert(e.db, "kirocli:social:token", social("a-rot2"));
    return A;
  };
  await kiroSwap(e.deps, "beta");
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a-rot2"));
});

dbTest("kiro swap: a token Kiro rotates between the read and the write is saved, not overwritten", async () => {
  const e = setup();
  await twoAccounts(e);
  let first = true;
  const real = e.store.write.bind(e.store);
  e.store.write = async (login: KiroLogin, expected?: KiroLogin) => {
    if (first) {
      first = false;
      upsert(e.db, "kirocli:social:token", social("a-rot3"));
    }
    return real(login, expected);
  };
  await kiroSwap(e.deps, "beta");
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a-rot3"));
  assert.deepEqual(Object.keys(accountRows(e.db)).sort(), ["kirocli:odic:device-registration", "kirocli:odic:token"]);
});

dbTest("kiro store: write with an expected login that no longer matches writes nothing", async () => {
  const e = setup();
  const live = (await e.store.read())!;
  upsert(e.db, "kirocli:social:token", social("moved"));
  await assert.rejects(e.store.write({ auth: { "kirocli:odic:token": odic("x") }, state: {} }, live), KiroChangedError);
  assert.deepEqual(accountRows(e.db), { "kirocli:social:token": social("moved") });
});

dbTest("kiro swap: a login made outside macsub stops the swap and changes nothing", async () => {
  const e = setup();
  await twoAccounts(e);
  setLive(e.db, { "kirocli:social:token": social("stranger", "google") });
  e.who.id = C;
  const before = rows(e.db, "auth_kv");
  const alphaBefore = await e.vault.get("alpha");
  await assert.rejects(kiroSwap(e.deps, "beta"), /c@example\.com via Google\) is not saved/);
  assert.deepEqual(rows(e.db, "auth_kv"), before);
  assert.deepEqual(await e.vault.get("alpha"), alphaBefore);
  assert.equal(await e.vault.activeAccount(), "alpha");
});

dbTest("kiro swap: a live login with two methods' tokens stops the swap", async () => {
  const e = setup();
  await twoAccounts(e);
  upsert(e.db, "kirocli:odic:token", odic("b"));
  const before = rows(e.db, "auth_kv");
  await assert.rejects(kiroSwap(e.deps, "beta"), /more than one sign-in method/);
  assert.deepEqual(rows(e.db, "auth_kv"), before);
  assert.equal(e.who.calls, 0);
});

dbTest("kiro swap: --discard-live swaps without saving an unmatched live login", async () => {
  const e = setup();
  await twoAccounts(e);
  setLive(e.db, { "kirocli:social:token": social("stranger", "google") });
  e.who.id = C;
  const r = await kiroSwap(e.deps, "beta", { discardLive: true });
  assert.equal(r.savedLiveAs, null);
  assert.equal(r.from, null);
  assert.match(r.warnings[0]!, /not saved/);
  assert.equal(accountRows(e.db)["kirocli:odic:token"], odic("b"));
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a"));
});

dbTest("kiro swap: a live login that belongs to another saved account is saved under that one", async () => {
  const e = setup();
  await twoAccounts(e);
  await addGamma(e);
  setLive(e.db, { "kirocli:social:token": social("c-new", "google") });
  e.who.id = C;
  const r = await kiroSwap(e.deps, "beta"); // the vault still thinks alpha is live
  assert.equal(r.savedLiveAs, "gamma");
  assert.equal((await e.vault.get("gamma"))!.login.auth["kirocli:social:token"], social("c-new", "google"));
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a"));
});

dbTest("kiro swap: whoami failing with changed rows refuses, naming --discard-live", async () => {
  const e = setup();
  await twoAccounts(e);
  upsert(e.db, "kirocli:social:token", social("a-rotated"));
  e.who.id = new Error("kiro-cli whoami failed: offline");
  await assert.rejects(kiroSwap(e.deps, "beta"), /--discard-live/);
  assert.equal(accountRows(e.db)["kirocli:social:token"], social("a-rotated"));
});

dbTest("kiro swap: unchanged live rows match their account without calling whoami", async () => {
  const e = setup();
  await twoAccounts(e);
  e.who.id = new Error("must not be called");
  const r = await kiroSwap(e.deps, "beta");
  assert.equal(r.savedLiveAs, "alpha");
  assert.equal(e.who.calls, 0);
});

dbTest("kiro swap: swapping to the live account only refreshes its saved copy", async () => {
  const e = setup();
  await twoAccounts(e);
  upsert(e.db, "kirocli:social:token", social("a-rotated"));
  const r = await kiroSwap(e.deps, "alpha");
  assert.equal(r.alreadyActive, true);
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a-rotated"));
});

dbTest("kiro swap: the old session writing its token back (one upsert) is saved into the old account and undone", async () => {
  const e = setup();
  await twoAccounts(e);
  e.who.id = new Error("not needed: the methods tell the accounts apart");
  let n = 0;
  e.deps.sleep = async () => {
    if (n++ === 0) upsert(e.db, "kirocli:social:token", social("a-refreshed"));
  };
  await kiroSwap(e.deps, "beta");
  assert.deepEqual(accountRows(e.db), { "kirocli:odic:token": odic("b"), "kirocli:odic:device-registration": '{"client_id":"fake"}' });
  const alpha = (await e.vault.get("alpha"))!;
  assert.deepEqual(alpha.login.auth, { "kirocli:social:token": social("a-refreshed") }, "the write-back is saved, alone");
  assert.deepEqual(alpha.login.state, { "api.codewhisperer.profile": { type: "text", value: PROFILE } });
  const beta = (await e.vault.get("beta"))!;
  assert.deepEqual(Object.keys(beta.login.auth).sort(), ["kirocli:odic:device-registration", "kirocli:odic:token"], "beta is not polluted");
  assert.equal(await e.vault.activeAccount(), "beta");
  assert.equal(e.who.calls, 0);
});

dbTest("kiro swap: the new account's own refresh during the recheck is kept, even with whoami down", async () => {
  const e = setup();
  await twoAccounts(e);
  e.who.id = new Error("offline");
  let n = 0;
  e.deps.sleep = async () => {
    if (n++ === 0) upsert(e.db, "kirocli:odic:token", odic("b-refreshed"));
  };
  await kiroSwap(e.deps, "beta");
  assert.equal(accountRows(e.db)["kirocli:odic:token"], odic("b-refreshed"));
  assert.equal((await e.vault.get("beta"))!.login.auth["kirocli:odic:token"], odic("b-refreshed"));
  assert.equal(await e.vault.activeAccount(), "beta");
});

dbTest("kiro swap: same sign-in method on both accounts: whoami tells a write-back from a refresh", async () => {
  // write-back from alpha's session
  const e = setup();
  await addGamma(e);
  let n = 0;
  e.deps.sleep = async () => {
    if (n++ === 0) upsert(e.db, "kirocli:social:token", social("a-refreshed"));
  };
  e.deps.whoami = async () => (n === 1 ? A : C);
  await kiroSwap(e.deps, "gamma");
  assert.equal(accountRows(e.db)["kirocli:social:token"], social("c", "google"));
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a-refreshed"));
  assert.equal((await e.vault.get("gamma"))!.login.auth["kirocli:social:token"], social("c", "google"));

  // gamma's own refresh
  const e2 = setup();
  await addGamma(e2);
  let m = 0;
  e2.deps.sleep = async () => {
    if (m++ === 0) upsert(e2.db, "kirocli:social:token", social("c-refreshed", "google"));
  };
  e2.who.id = C;
  await kiroSwap(e2.deps, "gamma");
  assert.equal(accountRows(e2.db)["kirocli:social:token"], social("c-refreshed", "google"));
  assert.equal((await e2.vault.get("gamma"))!.login.auth["kirocli:social:token"], social("c-refreshed", "google"));
  assert.equal((await e2.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a"));

  // whoami down: leave it, say so, don't move the active pointer
  const e3 = setup();
  await addGamma(e3);
  e3.deps.sleep = async () => upsert(e3.db, "kirocli:social:token", social("who-knows"));
  e3.who.id = new Error("offline");
  await assert.rejects(kiroSwap(e3.deps, "gamma"), /macsub wrote "gamma" into Kiro, then Kiro changed the login again/);
  assert.equal(await e3.vault.activeAccount(), "alpha");
});

dbTest("kiro swap: Kiro writing the old login back every time ends in an error after saving it", async () => {
  const e = setup();
  await twoAccounts(e);
  let k = 0;
  e.deps.sleep = async () => upsert(e.db, "kirocli:social:token", social(`a-again-${k++}`));
  await assert.rejects(kiroSwap(e.deps, "beta"), /kept writing the old login back/);
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social(`a-again-${k - 1}`));
  assert.equal(await e.vault.activeAccount(), "alpha");
});

dbTest("kiro swap: the old login's write-back keeps the old account's other rows and state", async () => {
  // beta (odic + registration + Identity Center state) live, swapping to alpha (social)
  const e = setup();
  await twoAccounts(e);
  e.who.id = B;
  await kiroSwap(e.deps, "beta");
  let n = 0;
  e.deps.sleep = async () => {
    if (n++ === 0) upsert(e.db, "kirocli:odic:token", odic("b-refreshed"));
  };
  await kiroSwap(e.deps, "alpha");
  assert.deepEqual(accountRows(e.db), { "kirocli:social:token": social("a") });
  const beta = (await e.vault.get("beta"))!;
  assert.deepEqual(beta.login.auth, { "kirocli:odic:token": odic("b-refreshed"), "kirocli:odic:device-registration": '{"client_id":"fake"}' });
  assert.equal(beta.login.state["auth.idc.start-url"]!.value, "https://example.awsapps.com/start");
});

dbTest("kiro swap: two Identity Center accounts: the old session's refresh is saved without the new account's rows", async () => {
  const e = setup({ "kirocli:odic:token": odic("x"), "kirocli:odic:device-registration": "REG-X" });
  setLive(e.db, { "kirocli:odic:token": odic("x"), "kirocli:odic:device-registration": "REG-X" }, { "auth.idc.start-url": "URL-X" });
  e.who.id = A;
  await kiroAdd(e.deps, "xx");
  setLive(e.db, { "kirocli:odic:token": odic("y"), "kirocli:odic:device-registration": "REG-Y" }, { "auth.idc.start-url": "URL-Y" });
  e.who.id = B;
  await kiroAdd(e.deps, "yy");
  setLive(e.db, { "kirocli:odic:token": odic("x"), "kirocli:odic:device-registration": "REG-X" }, { "auth.idc.start-url": "URL-X" });
  await e.vault.setActive("xx");
  let n = 0;
  e.deps.sleep = async () => {
    if (n++ === 0) upsert(e.db, "kirocli:odic:token", odic("x-refreshed"));
  };
  e.who.id = A; // whoami during the recheck: the token is xx's
  await kiroSwap(e.deps, "yy");
  assert.deepEqual(accountRows(e.db), { "kirocli:odic:token": odic("y"), "kirocli:odic:device-registration": "REG-Y" });
  const xx = (await e.vault.get("xx"))!;
  assert.deepEqual(xx.login.auth, { "kirocli:odic:token": odic("x-refreshed"), "kirocli:odic:device-registration": "REG-X" });
  assert.deepEqual(xx.login.state, { "auth.idc.start-url": { type: "text", value: "URL-X" } });
  assert.equal((await e.vault.get("yy"))!.login.auth["kirocli:odic:token"], odic("y"));
});

dbTest("kiro swap: same method: a token whoami refreshes during the recheck is the one saved", async () => {
  const e = setup();
  await addGamma(e);
  let n = 0;
  e.deps.sleep = async () => {
    if (n++ === 0) upsert(e.db, "kirocli:social:token", social("a-written-back"));
  };
  let calls = 0;
  e.deps.whoami = async () => {
    // one whoami is enough: a second call would mean the first pass missed the refresh
    if (calls++ > 0) throw new Error("whoami asked twice");
    upsert(e.db, "kirocli:social:token", social("a-by-whoami"));
    return A;
  };
  await kiroSwap(e.deps, "gamma");
  assert.equal(calls, 1);
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a-by-whoami"));
  assert.equal(accountRows(e.db)["kirocli:social:token"], social("c", "google"));
});

dbTest("kiro swap: with --discard-live, the unsaved login's refresh is not saved as the new account", async () => {
  const e = setup();
  await twoAccounts(e);
  await addGamma(e);
  setLive(e.db, { "kirocli:social:token": social("z", "google") });
  let n = 0;
  e.deps.sleep = async () => {
    if (n++ === 0) upsert(e.db, "kirocli:social:token", social("z2", "google"));
  };
  e.who.id = { email: "z@example.com", provider: "Google" };
  const r = await kiroSwap(e.deps, "gamma", { discardLive: true });
  assert.equal(accountRows(e.db)["kirocli:social:token"], social("c", "google"));
  assert.equal((await e.vault.get("gamma"))!.login.auth["kirocli:social:token"], social("c", "google"));
  assert.ok(r.warnings.some((w) => /not saved \(--discard-live\)/.test(w)), r.warnings.join("; "));
});

dbTest("kiro swap: a token row deleted during the recheck is put back, not saved as empty", async () => {
  const e = setup();
  await twoAccounts(e);
  let n = 0;
  e.deps.sleep = async () => {
    if (n++ === 0) setLive(e.db, {});
  };
  await kiroSwap(e.deps, "beta");
  assert.equal(accountRows(e.db)["kirocli:odic:token"], odic("b"));
  assert.equal((await e.vault.get("beta"))!.login.auth["kirocli:odic:token"], odic("b"));
});

dbTest("kiro swap: giving up after repeated write-backs leaves the new account installed and names --discard-live", async () => {
  const e = setup();
  await twoAccounts(e);
  let k = 0;
  e.deps.sleep = async () => upsert(e.db, "kirocli:social:token", social(`a-again-${k++}`));
  await assert.rejects(kiroSwap(e.deps, "beta"), /--discard-live/);
  assert.deepEqual(Object.keys(accountRows(e.db)).sort(), ["kirocli:odic:device-registration", "kirocli:odic:token"]);
  e.deps.sleep = async () => {};
  await kiroSwap(e.deps, "beta", { discardLive: true }); // the way out the error names works
  assert.equal(await e.vault.activeAccount(), "beta");
});

dbTest("kiro logout: a session writing its token back after the clear is saved and cleared again", async () => {
  const e = setup();
  await twoAccounts(e);
  let n = 0;
  e.deps.sleep = async () => {
    if (n++ === 0) upsert(e.db, "kirocli:social:token", social("a-late"));
  };
  await kiroLogout(e.deps);
  assert.deepEqual(accountRows(e.db), {});
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a-late"));
  assert.equal(await e.vault.activeAccount(), null);
});

dbTest("kiro swap: reports running sessions and when their token expires", async () => {
  const e = setup();
  await twoAccounts(e);
  setLive(e.db, { "kirocli:social:token": social("a", "github", "2030-06-01T12:00:00Z") });
  e.deps.detectSessions = async () => [111, 222];
  const r = await kiroSwap(e.deps, "beta");
  assert.deepEqual(r.runningSessions, [111, 222]);
  assert.equal(r.runningMoveBy, Date.parse("2030-06-01T12:00:00Z"));
});

dbTest("kiro swap: unknown account and bare-swap toggle", async () => {
  const e = setup();
  await assert.rejects(kiroToggleTarget(e.vault), /kiro add/);
  await twoAccounts(e);
  await assert.rejects(kiroSwap(e.deps, "nope"), /no saved Kiro account named "nope"/);
  assert.equal(await kiroToggleTarget(e.vault), "beta");
  await e.vault.setActive("beta");
  assert.equal(await kiroToggleTarget(e.vault), "alpha");
});

dbTest("kiro logout: saves the newest login, then clears only the account rows", async () => {
  const e = setup();
  await twoAccounts(e);
  upsert(e.db, "kirocli:social:token", social("a-rotated"));
  const r = await kiroLogout(e.deps);
  assert.equal(r.savedAs, "alpha");
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a-rotated"));
  assert.deepEqual(accountRows(e.db), {});
  assert.equal(rows(e.db, "state")["api.codewhisperer.profile"], undefined);
  assert.equal(rows(e.db, "state")["some.other.setting"], "keep-me");
  assert.equal(rows(e.db, "auth_kv")["kirocli:auth:last-forced-refresh-at"], "12345");
  assert.equal(await e.vault.activeAccount(), null);
  // a swap from the signed-out state needs nothing saved
  await kiroSwap(e.deps, "beta");
  assert.equal(accountRows(e.db)["kirocli:odic:token"], odic("b"));
});

dbTest("kiro logout: refuses to clear a login that isn't saved", async () => {
  const e = setup();
  e.who.id = C;
  await assert.rejects(kiroLogout(e.deps), /is not saved/);
  assert.equal(accountRows(e.db)["kirocli:social:token"], social("a"));
});

dbTest("kiro store: a blob state value round-trips byte for byte", async () => {
  const e = setup();
  const d = openDb(e.db);
  d.prepare("UPDATE state SET value = ? WHERE key = 'api.codewhisperer.profile'").run(Buffer.from([0, 1, 2, 255]));
  d.close();
  const login = (await e.store.read())!;
  assert.equal(login.state["api.codewhisperer.profile"]!.type, "blob");
  await e.store.write(login, login);
  const v = rows(e.db, "state")["api.codewhisperer.profile"] as Uint8Array;
  assert.deepEqual([...v], [0, 1, 2, 255]);
});

dbTest("kiro store: refuses non-account keys and a missing database", async () => {
  const e = setup();
  await assert.rejects(e.store.write({ auth: { "kirocli:auth:last-forced-refresh-at": "1" }, state: {} }), /non-account Kiro key/);
  await assert.rejects(e.store.write({ auth: {}, state: { "some.other.setting": { type: "text", value: "x" } } }), /non-account Kiro state key/);
  const missing = new KiroStore(join(e.dir, "missing.sqlite3"));
  await assert.rejects(missing.write({ auth: {}, state: {} }), /no Kiro database/);
  assert.equal(await missing.read(), null);
});

dbTest("kiro store: a database Kiro keeps locked gives a clear error, not a hang", async () => {
  const e = setup();
  const hold = openDb(e.db);
  hold.exec("BEGIN IMMEDIATE");
  try {
    await assert.rejects(e.store.write({ auth: {}, state: {} }), /Kiro is busy writing its database/);
  } finally {
    hold.exec("ROLLBACK");
    hold.close();
  }
});

dbTest("kiro rm clears the active pointer; list ignores files that aren't Kiro accounts", async () => {
  const e = setup();
  await kiroAdd(e.deps, "alpha");
  writeFileSync(join(e.dir, ".macsub", "kiro", "accounts", "junk.json"), '{"name":"x"}');
  writeFileSync(join(e.dir, ".macsub", "kiro", "accounts", "alpha.json.tmp-1.json"), "{}");
  assert.deepEqual((await e.vault.list()).map((r) => r.name), ["alpha"]);
  await e.vault.remove("alpha");
  assert.equal(await e.vault.activeAccount(), null);
  await assert.rejects(e.vault.remove("alpha"), /no saved Kiro account/);
});

test("kiro probes: whoami JSON parsing and kiro-cli chat process matching", () => {
  assert.deepEqual(parseWhoami('{"accountType":"x","provider":"Github","email":"a@example.com"}\n'), {
    email: "a@example.com",
    provider: "Github",
    accountType: "x",
  });
  assert.throws(() => parseWhoami("Not logged in"), /not logged in/);
  // #18: kiro-cli prints a Profile: block after the JSON for Identity Center logins
  assert.deepEqual(parseWhoami('{"accountType":"IamIdentityCenter","provider":"Internal","email":"a@example.com"}' + PROFILE_BLOCK), {
    email: "a@example.com",
    provider: "Internal",
    accountType: "IamIdentityCenter",
  });
  assert.equal(parseWhoami('\x1b[1m{"email":"a@example.com","provider":"x {y}"}\x1b[0m\nProfile:\n{odd}\n').provider, "x {y}");
  assert.throws(() => parseWhoami("Profile:\nfake-profile\n"), /did not print JSON/);
  const ps = [
    "  101 /Users/u/.local/bin/kiro-cli chat",
    "  102 kiro-cli chat --resume",
    "  103 kiro-cli --agent foo chat",
    "  104 kiro-cli whoami",
    "  105 /bin/sh -c /p/kiro-cli chat",
    "  106 vim notes-about-kiro-cli-chat.md",
    "  107 /opt/kiro/kiro-cli-chat",
    "  999 kiro-cli chat",
  ].join("\n");
  assert.deepEqual(parseKiroChatPids(ps, 999), [101, 102, 103, 107]);
  assert.equal(isKiroChat("grep kiro-cli chat"), false);
});

test("kiro probes: whoami runs the configured binary with KIRO_API_KEY removed and no secrets in argv", async () => {
  const dir = mkdtempSync(join(TMP, "macsub-kiro-bin-"));
  const bin = join(dir, "kiro-cli");
  writeFileSync(bin, `#!/bin/sh\nprintf '{"email":"%s","provider":"%s","accountType":"%s"}' "\${KIRO_API_KEY:-none}" "$*" x\n`);
  chmodSync(bin, 0o755);
  const id = await cliWhoami({ PATH: "/usr/bin:/bin", MACSUB_KIRO_CLI: bin, KIRO_API_KEY: "secret" })();
  assert.equal(id.email, "none", "KIRO_API_KEY must not reach kiro-cli");
  assert.equal(id.provider, "whoami --format json");
});

test("kiro probes: whoami reads the email when kiro-cli prints a Profile: block after the JSON (#18)", async () => {
  const dir = mkdtempSync(join(TMP, "macsub-kiro-bin-"));
  const bin = join(dir, "kiro-cli");
  const out = '{"accountType":"IamIdentityCenter","provider":"Internal","email":"a@example.com"}' + PROFILE_BLOCK;
  writeFileSync(join(dir, "out.txt"), out);
  writeFileSync(bin, `#!/bin/sh\ncat "${join(dir, "out.txt")}"\n`);
  chmodSync(bin, 0o755);
  const id = await cliWhoami({ PATH: "/usr/bin:/bin", MACSUB_KIRO_CLI: bin })();
  assert.equal(id.email, "a@example.com");
  // and when kiro-cli exits non-zero after printing it
  writeFileSync(bin, `#!/bin/sh\ncat "${join(dir, "out.txt")}"\nexit 3\n`);
  assert.equal((await cliWhoami({ PATH: "/usr/bin:/bin", MACSUB_KIRO_CLI: bin })()).email, "a@example.com");
});

dbTest("kiro CLI end to end on a stub home: add, ls, swap, current, logout", async () => {
  const e = setup();
  const binDir = mkdtempSync(join(TMP, "macsub-kiro-bin-"));
  const bin = join(binDir, "kiro-cli");
  const whoFile = join(binDir, "who.json");
  writeFileSync(bin, `#!/bin/sh\ncat "${whoFile}"\n`);
  chmodSync(bin, 0o755);
  // PATH has only the stub dir and the system dirs: the real kiro-cli can't be reached
  const env: NodeJS.ProcessEnv = {
    HOME: e.dir,
    PATH: `${binDir}:/usr/bin:/bin`,
    MACSUB_HOME: join(e.dir, ".macsub"),
    MACSUB_KIRO_DB: e.db,
    MACSUB_KIRO_CLI: bin,
    TMPDIR: TMP,
  };
  let all = "";
  const run = async (...args: string[]) => {
    let r: { code: number; out: string };
    try {
      const { stdout, stderr } = await execFileP(process.execPath, ["--import", "tsx", "src/cli.ts", "kiro", ...args], { env, encoding: "utf8" });
      r = { code: 0, out: stdout + stderr };
    } catch (err) {
      const x = err as { code: number; stdout: string; stderr: string };
      r = { code: x.code, out: x.stdout + x.stderr };
    }
    all += r.out;
    return r;
  };
  writeFileSync(whoFile, '{"email":"a@example.com","provider":"Github","accountType":"x"}');
  let r = await run("add", "alpha");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /saved Kiro account "alpha" \(a@example\.com, social\/github\)/);
  r = await run("logout");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /saved the live login as "alpha" and cleared it/);
  assert.deepEqual(accountRows(e.db), {});
  setLive(e.db, { "kirocli:odic:token": odic("b") }); // kiro-cli login as the second account
  writeFileSync(whoFile, '{"email":"b@example.com","provider":"BuilderId","accountType":"x"}');
  r = await run("add", "beta");
  assert.equal(r.code, 0, r.out);
  r = await run("ls");
  assert.match(r.out, /alpha\s+a@example\.com\s+social\/github/);
  assert.match(r.out, /beta \*\s+b@example\.com\s+odic/);
  r = await run("swap");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Kiro: beta → alpha/);
  assert.equal(accountRows(e.db)["kirocli:social:token"], social("a"));
  writeFileSync(whoFile, '{"email":"a@example.com","provider":"Github","accountType":"x"}');
  r = await run("current");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /active Kiro account: alpha/);
  assert.match(r.out, /kiro-cli login: a@example\.com via Github/);
  r = await run("bogus");
  assert.equal(r.code, 1);
  r = await run("add", "bad name");
  assert.equal(r.code, 1);
  assert.doesNotMatch(all + readFileSync(join(e.dir, ".macsub", "kiro", "config.json"), "utf8"), /fake-access|fake-refresh/, "no tokens printed by any command");
});

dbTest("kiro CLI with a Profile: block after whoami's JSON: add saves the email and a swap checks a rotated login (#18)", async () => {
  const e = setup();
  const binDir = mkdtempSync(join(TMP, "macsub-kiro-bin-"));
  const bin = join(binDir, "kiro-cli");
  const whoFile = join(binDir, "who.txt");
  writeFileSync(bin, `#!/bin/sh\ncat "${whoFile}"\n`);
  chmodSync(bin, 0o755);
  const env: NodeJS.ProcessEnv = {
    HOME: e.dir,
    PATH: `${binDir}:/usr/bin:/bin`,
    MACSUB_HOME: join(e.dir, ".macsub"),
    MACSUB_KIRO_DB: e.db,
    MACSUB_KIRO_CLI: bin,
    TMPDIR: TMP,
  };
  const run = async (...args: string[]) => {
    try {
      const { stdout, stderr } = await execFileP(process.execPath, ["--import", "tsx", "src/cli.ts", "kiro", ...args], { env, encoding: "utf8" });
      return { code: 0, out: stdout + stderr };
    } catch (err) {
      const x = err as { code: number; stdout: string; stderr: string };
      return { code: x.code, out: x.stdout + x.stderr };
    }
  };
  writeFileSync(whoFile, '{"accountType":"IamIdentityCenter","provider":"Internal","email":"a@example.com"}' + PROFILE_BLOCK);
  let r = await run("add", "alpha");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /saved Kiro account "alpha" \(a@example\.com,/);
  assert.equal((await e.vault.get("alpha"))!.identity?.email, "a@example.com");
  setLive(e.db, { "kirocli:odic:token": odic("b") });
  writeFileSync(whoFile, '{"accountType":"IamIdentityCenter","provider":"Internal","email":"b@example.com"}' + PROFILE_BLOCK);
  r = await run("add", "beta");
  assert.equal(r.code, 0, r.out);
  // Kiro rotates beta's token: the live rows no longer match the vault, so the swap must ask whoami whose they are
  upsert(e.db, "kirocli:odic:token", odic("b-rotated"));
  r = await run("swap", "alpha");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Kiro: beta → alpha/);
  assert.equal((await e.vault.get("beta"))!.login.auth["kirocli:odic:token"], odic("b-rotated"));
  writeFileSync(whoFile, '{"accountType":"IamIdentityCenter","provider":"Internal","email":"a@example.com"}' + PROFILE_BLOCK);
  r = await run("current");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /kiro-cli login: a@example\.com via Internal/);
});

dbTest("kiro swap: an account saved without an email gets it from whoami when its unchanged rows go out (#18)", async () => {
  const e = setup();
  e.who.id = new Error("kiro-cli whoami did not print JSON (not logged in?)"); // what 0.5.0 saw
  await kiroAdd(e.deps, "alpha");
  assert.equal((await e.vault.get("alpha"))!.identity, null);
  setLive(e.db, { "kirocli:odic:token": odic("b") }, IDC_STATE);
  e.who.id = B;
  await kiroAdd(e.deps, "beta");
  setLive(e.db, { "kirocli:social:token": social("a") }, { "api.codewhisperer.profile": PROFILE });
  await e.vault.setActive("alpha");
  e.who.id = A;
  const r = await kiroSwap(e.deps, "beta");
  assert.equal(r.savedLiveAs, "alpha");
  assert.deepEqual((await e.vault.get("alpha"))!.identity, A);
  // whoami down: the swap still goes through on the exact match, identity stays unknown
  const f = setup();
  f.who.id = new Error("offline");
  await kiroAdd(f.deps, "alpha");
  setLive(f.db, { "kirocli:odic:token": odic("b") }, IDC_STATE);
  await kiroAdd(f.deps, "beta");
  setLive(f.db, { "kirocli:social:token": social("a") }, { "api.codewhisperer.profile": PROFILE });
  await f.vault.setActive("alpha");
  assert.equal((await kiroSwap(f.deps, "beta")).savedLiveAs, "alpha");
  assert.equal((await f.vault.get("alpha"))!.identity, null);
});

dbTest("kiro current: fills in the email of the active account saved without one, when the live rows are its own (#18)", async () => {
  const e = setup();
  e.who.id = new Error("kiro-cli whoami did not print JSON (not logged in?)");
  await kiroAdd(e.deps, "alpha");
  e.who.id = A;
  const orig = console.log;
  console.log = () => {};
  try {
    assert.equal(await runKiro(["current"], e.deps), 0);
  } finally {
    console.log = orig;
  }
  assert.deepEqual((await e.vault.get("alpha"))!.identity, A);
});

dbTest("runKiro help exits 0 and names the running-session behaviour", async () => {
  const e = setup();
  const orig = console.log;
  let out = "";
  console.log = (s: string) => (out += s + "\n");
  try {
    assert.equal(await runKiro(["--help"], e.deps), 0);
  } finally {
    console.log = orig;
  }
  assert.match(out, /next token refresh/);
  assert.match(out, /macsub kiro logout/);
});
