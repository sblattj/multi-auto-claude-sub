import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { swap } from "../src/swap/swap.js";
import {
  credentialVarsInPsLine,
  detectPinnedSessions,
  parsePsEnvLines,
  pinnedWarnings,
} from "../src/swap/pinned.js";
import type { AccountRecord, ActiveState, CredentialBlob, OauthAccount, Vault } from "../src/types.js";

const SECRET = "sk-ant-oat01-NEVER-PRINT-ME";

// --------------------------------------------------------------- ps parsing

test("credentialVarsInPsLine: finds a credential var in a ps eww line, never its value", () => {
  const line = `/usr/local/bin/claude --model opus HOME=/h CLAUDE_CODE_OAUTH_TOKEN=${SECRET} PATH=/bin`;
  const vars = credentialVarsInPsLine(line);
  assert.deepEqual(vars, ["CLAUDE_CODE_OAUTH_TOKEN"]);
  assert.ok(!JSON.stringify(vars).includes(SECRET));
});

test("credentialVarsInPsLine: an empty value, a longer name or a plain line is no pin", () => {
  assert.deepEqual(credentialVarsInPsLine("claude CLAUDE_CODE_OAUTH_TOKEN= PATH=/bin"), []);
  assert.deepEqual(credentialVarsInPsLine(`claude XCLAUDE_CODE_OAUTH_TOKEN=${SECRET}`), []);
  assert.deepEqual(credentialVarsInPsLine(`claude MY_ANTHROPIC_API_KEY=${SECRET}`), []);
  assert.deepEqual(credentialVarsInPsLine("claude --resume abc HOME=/h"), []);
});

test("credentialVarsInPsLine: reports every credential var, in Claude Code's precedence order", () => {
  const line = `claude CLAUDE_CODE_OAUTH_TOKEN=a ANTHROPIC_API_KEY=b ANTHROPIC_AUTH_TOKEN=c`;
  assert.deepEqual(credentialVarsInPsLine(line), ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]);
});

test("parsePsEnvLines: splits `ps eww -o pid=,command=` output by pid", () => {
  const out = `  101 claude HOME=/h CLAUDE_CODE_OAUTH_TOKEN=${SECRET}\n 2202 claude HOME=/h\n`;
  const m = parsePsEnvLines(out);
  assert.deepEqual([...m.keys()], [101, 2202]);
  assert.deepEqual(credentialVarsInPsLine(m.get(101) ?? ""), ["CLAUDE_CODE_OAUTH_TOKEN"]);
  assert.deepEqual(credentialVarsInPsLine(m.get(2202) ?? ""), []);
});

test("detectPinnedSessions: only sessions whose env holds a credential var are pinned", async () => {
  const pinned = await detectPinnedSessions([101, 2202, 303], async (pids) => {
    assert.deepEqual(pids, [101, 2202, 303]);
    return parsePsEnvLines(`101 claude CLAUDE_CODE_OAUTH_TOKEN=${SECRET}\n2202 claude HOME=/h\n`);
  });
  assert.deepEqual(pinned, [{ pid: 101, vars: ["CLAUDE_CODE_OAUTH_TOKEN"] }]);
});

test("detectPinnedSessions: no live pids means no ps call", async () => {
  let called = false;
  const pinned = await detectPinnedSessions([], async () => {
    called = true;
    return new Map();
  });
  assert.deepEqual(pinned, []);
  assert.equal(called, false);
});

test("pinnedWarnings: names the pid and the var, says the swap does not reach it, never the value", () => {
  const w = pinnedWarnings([{ pid: 101, vars: ["CLAUDE_CODE_OAUTH_TOKEN"] }]);
  assert.equal(w.length, 1);
  assert.match(w[0] ?? "", /pid 101/);
  assert.match(w[0] ?? "", /CLAUDE_CODE_OAUTH_TOKEN/);
  assert.match(w[0] ?? "", /not moved/);
  assert.ok(!(w[0] ?? "").includes(SECRET));
});

// ------------------------------------------------------------- swap reports it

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
function rec(name: string): AccountRecord {
  return { name, credential: blob(name), oauthAccount: acc(`${name}@example.com`), savedAt: 1_000 };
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
  cred: CredentialBlob | null = null;
  acc: OauthAccount | null = null;
  platform(): NodeJS.Platform {
    return "darwin";
  }
  async readCredential(): Promise<CredentialBlob | null> {
    return this.cred;
  }
  async writeCredential(b: CredentialBlob): Promise<void> {
    this.cred = b;
  }
  async readOauthAccount(): Promise<OauthAccount | null> {
    return this.acc;
  }
  async mergeOauthAccount(a: OauthAccount): Promise<void> {
    this.acc = a;
  }
}

async function setup(): Promise<{ v: FakeVault; a: FakeActive; env: NodeJS.ProcessEnv; done: () => Promise<void> }> {
  const home = await mkdtemp(join(tmpdir(), "macsub-pinned-"));
  const v = new FakeVault();
  const a = new FakeActive();
  const from = rec("a");
  v.records.set("a", from);
  v.records.set("b", rec("b"));
  v.active = "a";
  a.cred = from.credential;
  a.acc = from.oauthAccount;
  return { v, a, env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, "cc") }, done: () => rm(home, { recursive: true, force: true }) };
}

test("swap: a live session that signs in from its env is reported as not moved (#57)", async () => {
  const s = await setup();
  try {
    const r = await swap(s.v, s.a, "b", {
      env: s.env,
      detectSessions: async () => [],
      detectPinned: async () => [{ pid: 23265, vars: ["CLAUDE_CODE_OAUTH_TOKEN"] }],
    });
    assert.equal(r.outcome, "swapped-with-warnings");
    assert.deepEqual(r.notMoved, [{ pid: 23265, vars: ["CLAUDE_CODE_OAUTH_TOKEN"] }]);
    assert.ok(r.warnings.some((w) => w.includes("pid 23265") && w.includes("not moved")));
  } finally {
    await s.done();
  }
});

test("swap: no pinned session leaves notMoved empty and the swap clean", async () => {
  const s = await setup();
  try {
    const r = await swap(s.v, s.a, "b", { env: s.env, detectSessions: async () => [], detectPinned: async () => [] });
    assert.equal(r.outcome, "swapped");
    assert.deepEqual(r.notMoved ?? [], []);
  } finally {
    await s.done();
  }
});

test("swap: a failing pinned scan is a warning, never a failed swap", async () => {
  const s = await setup();
  try {
    const r = await swap(s.v, s.a, "b", {
      env: s.env,
      detectSessions: async () => [],
      detectPinned: async () => {
        throw new Error("ps went away");
      },
    });
    assert.equal(r.outcome, "swapped-with-warnings");
    assert.ok(r.warnings.some((w) => w.includes("ps went away")));
  } finally {
    await s.done();
  }
});
