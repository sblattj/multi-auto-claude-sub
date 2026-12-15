/**
 * A swap between two personal gmail accounts must also cover Claude Code
 * sessions that resume after it. Claude Code keeps the account a session
 * started as (the transcript's last `session-owner` row); a resume or the next
 * request under another login stops on "This session belongs to another
 * account" unless `approvedAccountMoves["<from>><to>"] === true` in the global
 * config (SPEC §13). So the swap writes that approval, for vaulted personal
 * gmail accounts only, and never touches anything else.
 */
import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { swap } from "../src/swap/swap.js";
import { createActiveState } from "../src/vault/credentials.js";
import { moveKey } from "../src/watch.js";
import type { AccountRecord, ActiveState, CredentialBlob, OauthAccount, Vault } from "../src/types.js";

// invented identities only
const ANN: OauthAccount = {
  emailAddress: "first.fake@googlemail.com",
  accountUuid: "aaaaaaaa-0000-4000-8000-000000000001",
  organizationUuid: "aaaaaaaa-0000-4000-8000-0000000000a1",
};
const BEN: OauthAccount = {
  emailAddress: "Second.Fake@GoogleMail.com",
  accountUuid: "BBBBBBBB-0000-4000-8000-000000000002",
  organizationUuid: "bbbbbbbb-0000-4000-8000-0000000000b2",
};
const CAT: OauthAccount = {
  emailAddress: "third.fake@googlemail.com",
  accountUuid: "cccccccc-0000-4000-8000-000000000003",
  organizationUuid: "cccccccc-0000-4000-8000-0000000000c3",
};
const WORK: OauthAccount = {
  emailAddress: "dee@example.com",
  accountUuid: "dddddddd-0000-4000-8000-000000000004",
  organizationUuid: "dddddddd-0000-4000-8000-0000000000d4",
};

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

function rec(name: string, oauthAccount: OauthAccount): AccountRecord {
  return { name, credential: blob(name), oauthAccount, savedAt: 1_000 };
}

class FakeVault implements Vault {
  records = new Map<string, AccountRecord>();
  active: string | null = null;
  constructor(recs: AccountRecord[], active: string | null) {
    for (const r of recs) this.records.set(r.name, r);
    this.active = active;
  }
  async list() { return [...this.records.values()]; }
  async get(name: string) { return this.records.get(name) ?? null; }
  async save(r: AccountRecord) { this.records.set(r.name, r); }
  async remove(name: string) { this.records.delete(name); }
  async activeAccount() { return this.active; }
  async setActive(name: string | null) { this.active = name; }
}

/** Credentials in memory (no keychain); the config file is the real
 *  createActiveState's, so the test reads what Claude Code would read. */
function activeOn(claudeJson: string, dir: string, live: CredentialBlob): ActiveState {
  const real = createActiveState({ configDir: dir, claudeJsonPath: claudeJson, env: { HOME: dir } });
  let cred: CredentialBlob | null = live;
  return {
    platform: () => "darwin",
    readCredential: async () => cred,
    writeCredential: async (b) => { cred = b; },
    readOauthAccount: () => real.readOauthAccount(),
    mergeOauthAccount: (a) => real.mergeOauthAccount(a),
    approveAccountMoves: (keys: string[]) => (real as ActiveState).approveAccountMoves!(keys),
  } as ActiveState;
}

async function setup(liveAcc: OauthAccount, extra: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "macsub-approve-"));
  const claudeJson = join(dir, ".claude.json");
  await writeFile(claudeJson, JSON.stringify({ theme: "dark", oauthAccount: liveAcc, ...extra }, null, 2));
  return { dir, claudeJson, env: { HOME: dir, CLAUDE_CONFIG_DIR: dir } as NodeJS.ProcessEnv };
}

/** What Claude Code checks on resume: the transcript's last session-owner row
 *  against the signed-in oauthAccount, bypassed by an approved move. */
async function resumeWouldAsk(claudeJson: string, transcript: string): Promise<boolean> {
  const cfg = JSON.parse(await readFile(claudeJson, "utf8")) as {
    oauthAccount: OauthAccount;
    approvedAccountMoves?: Record<string, unknown>;
  };
  let owner: OauthAccount | null = null;
  for (const ln of (await readFile(transcript, "utf8")).split("\n")) {
    if (!ln.includes('"session-owner"')) continue;
    const row = JSON.parse(ln) as { type: string } & OauthAccount;
    if (row.type === "session-owner") owner = row;
  }
  assert.ok(owner, "fixture has an owner row");
  if (owner!.accountUuid.toLowerCase() === cfg.oauthAccount.accountUuid.toLowerCase() &&
      owner!.organizationUuid!.toLowerCase() === cfg.oauthAccount.organizationUuid!.toLowerCase()) return false;
  const moves = Object.fromEntries(
    Object.entries(cfg.approvedAccountMoves ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return moves[moveKey(owner!, cfg.oauthAccount)] !== true;
}

async function parkedLane(dir: string, owner: OauthAccount): Promise<string> {
  const p = join(dir, "projects", "-tmp-lane");
  await mkdir(p, { recursive: true });
  const sid = "11111111-2222-4333-8444-555555555555";
  const f = join(p, `${sid}.jsonl`);
  await writeFile(f, [
    { type: "session-owner", accountUuid: owner.accountUuid, organizationUuid: owner.organizationUuid, via: "login", sessionId: sid },
    { type: "user", sessionId: sid, message: { role: "user", content: "hello" } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  return f;
}

const noSessions = async (): Promise<string[]> => [];

test("approve: a lane started under ann, parked, resumes after a swap to ben without the account dialog", async (t) => {
  const { dir, claudeJson, env } = await setup(ANN);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = await parkedLane(dir, ANN);
  const vault = new FakeVault([rec("ann", ANN), rec("ben", BEN)], "ann");
  assert.equal(await resumeWouldAsk(claudeJson, lane), false, "control: same account, no dialog before the swap");

  const res = await swap(vault, activeOn(claudeJson, dir, blob("ann")), "ben", { env, detectSessions: noSessions });
  assert.match(res.outcome, /^swapped/);
  assert.equal(await resumeWouldAsk(claudeJson, lane), false, "resumed lane must not stop on the account dialog");

  // and back: a lane started under ben resumes after ben -> ann
  const lane2 = await parkedLane(join(dir, "b"), BEN);
  await swap(vault, activeOn(claudeJson, dir, blob("ben")), "ann", { env, detectSessions: noSessions });
  assert.equal(await resumeWouldAsk(claudeJson, lane2), false);
});

test("approve: every other vaulted gmail account is approved into the target (a lane from an older swap)", async (t) => {
  const { dir, claudeJson, env } = await setup(BEN);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = await parkedLane(dir, ANN); // started under ann, two swaps ago
  const vault = new FakeVault([rec("ann", ANN), rec("ben", BEN), rec("cat", CAT)], "ben");
  await swap(vault, activeOn(claudeJson, dir, blob("ben")), "cat", { env, detectSessions: noSessions });
  assert.equal(await resumeWouldAsk(claudeJson, lane), false);
  const cfg = JSON.parse(await readFile(claudeJson, "utf8")) as { approvedAccountMoves: Record<string, boolean> };
  assert.deepEqual(Object.keys(cfg.approvedAccountMoves).sort(), [moveKey(ANN, CAT), moveKey(BEN, CAT)].sort());
});

test("approve: control: a non-gmail account on either side gets no approval, so the dialog still asks", async (t) => {
  const { dir, claudeJson, env } = await setup(ANN);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = await parkedLane(dir, ANN);
  const vault = new FakeVault([rec("ann", ANN), rec("work", WORK)], "ann");
  await swap(vault, activeOn(claudeJson, dir, blob("ann")), "work", { env, detectSessions: noSessions });
  assert.equal(await resumeWouldAsk(claudeJson, lane), true);
  const lane2 = await parkedLane(join(dir, "w"), WORK);
  await swap(vault, activeOn(claudeJson, dir, blob("work")), "ann", { env, detectSessions: noSessions });
  assert.equal(await resumeWouldAsk(claudeJson, lane2), true);
  const cfg = JSON.parse(await readFile(claudeJson, "utf8")) as Record<string, unknown>;
  assert.equal(cfg.approvedAccountMoves, undefined, "nothing written");
});

test("approve: merge keeps unrelated keys and earlier moves, including a move set to false", async (t) => {
  const earlier = { "login:x:y>login:z:w": true, [moveKey(ANN, BEN)]: false };
  const { dir, claudeJson, env } = await setup(ANN, { mcpServers: { a: { command: "x" } }, approvedAccountMoves: earlier });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = new FakeVault([rec("ann", ANN), rec("ben", BEN)], "ann");
  await swap(vault, activeOn(claudeJson, dir, blob("ann")), "ben", { env, detectSessions: noSessions });
  const cfg = JSON.parse(await readFile(claudeJson, "utf8")) as Record<string, any>;
  assert.equal(cfg.theme, "dark");
  assert.deepEqual(cfg.mcpServers, { a: { command: "x" } });
  assert.equal(cfg.approvedAccountMoves["login:x:y>login:z:w"], true);
  assert.equal(cfg.approvedAccountMoves[moveKey(ANN, BEN)], true);
  assert.deepEqual(cfg.oauthAccount, BEN);
});

test("approve: an ActiveState without the method (older fakes) still swaps", async (t) => {
  const { dir, env } = await setup(ANN);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = new FakeVault([rec("ann", ANN), rec("ben", BEN)], "ann");
  let cred: CredentialBlob | null = blob("ann");
  let acc: OauthAccount | null = ANN;
  const bare: ActiveState = {
    platform: () => "darwin",
    readCredential: async () => cred,
    writeCredential: async (b) => { cred = b; },
    readOauthAccount: async () => acc,
    mergeOauthAccount: async (a) => { acc = a; },
  };
  const res = await swap(vault, bare, "ben", { env, detectSessions: noSessions });
  assert.match(res.outcome, /^swapped/);
});
