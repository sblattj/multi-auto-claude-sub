import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { HELP } from "../src/help.js";
import { swapExitCode } from "../src/cli-rules.js";
import { resolveLivePolicy, validateLiveFlag } from "../src/live-flag.js";
import { recordSwapAround } from "../src/swap/record-swap.js";
import { readStoredPassword, storeAccountPassword } from "../src/vault/keychain.js";
import { createActiveState } from "../src/vault/credentials.js";
import { readLimits, recordLimit, recordSwap } from "../src/usage/limits.js";
import type { CredentialBlob } from "../src/types.js";

const execFileP = promisify(execFile);
const TEST_SERVICE = "macsub-test-credentials";
/** real-keychain tests share TEST_SERVICE with vault-credentials.test.ts, and
 *  test files run in parallel: opt in, and run this file alone */
const keychainTests = process.platform === "darwin" && process.env.MACSUB_KEYCHAIN_TESTS === "1";
const hex = (s: string): string => Buffer.from(s, "utf8").toString("hex");

function blob(tag: string, extra: Record<string, unknown> = {}): CredentialBlob {
  return {
    claudeAiOauth: {
      accessToken: `sk-ant-fake-access-${tag}`,
      refreshToken: `sk-ant-fake-refresh-${tag}`,
      expiresAt: 1_900_000_000_000,
      refreshTokenExpiresAt: 1_950_000_000_000,
      scopes: ["user:inference", "user:sessions:claude_code"],
    },
    ...extra,
  } as CredentialBlob;
}

// ------------------------------------------------------------------ #48 help

/** subcommands a dispatcher accepts, from its `case "x":` labels */
async function dispatched(file: string): Promise<string[]> {
  const src = await readFile(new URL(file, import.meta.url), "utf8");
  const skip = new Set(["-h", "--help", "help", "use"]);
  return [...src.matchAll(/case "([^"]+)":/g)].map((m) => m[1]!).filter((c) => !skip.has(c));
}

for (const tool of ["codex", "kiro"] as const) {
  test(`#48 main --help lists every ${tool} subcommand the dispatcher accepts (incl. logout)`, async () => {
    const line = HELP.split("\n").find((l) => l.trimStart().startsWith(`macsub ${tool} `));
    assert.ok(line, `no "macsub ${tool}" line in HELP`);
    const listed = new Set(line.trim().split(/\s+/)[2]!.split("|"));
    const missing = (await dispatched(`../src/${tool}/command.ts`)).filter((c) => !listed.has(c));
    assert.deepEqual(missing, [], `help line "${line.trim()}" omits: ${missing.join(", ")}`);
  });
}

// --------------------------------------------------- S1 secrets never in argv

interface FakeSecurity {
  dir: string;
  argv(): Promise<string[][]>;
  stdin(): Promise<string>;
  /** what find-generic-password prints for a stored value, as measured on the
   *  real tool: -w gives bare lowercase hex once a byte is non-ASCII or a
   *  control char; -g (stderr) gives `password: 0x<HEX>  "..."` for those and
   *  also for `"` or `\\`, else `password: "<value>"` */
  setItem(value: string): Promise<void>;
}

/** A fake `security` that is the ONLY thing on PATH (the real one can't be
 *  reached): logs argv (one call per line, args split by \x1f) and stdin.
 *  delete-generic-password answers "not found"; FAKE_SECURITY_FAIL=1 makes
 *  every add fail while echoing its arguments to stderr. */
async function fakeSecurity(t: { after: (fn: () => Promise<void> | void) => void }): Promise<FakeSecurity> {
  const dir = await mkdtemp(join(tmpdir(), "macsub-fakesec-"));
  const script = [
    "#!/bin/sh",
    'd="' + dir + '"',
    "for a in \"$@\"; do printf '%s\\037' \"$a\" >> \"$d/argv.log\"; done",
    "printf '\\n' >> \"$d/argv.log\"",
    'if [ "$1" = "-i" ]; then /bin/cat >> "$d/stdin.log"; [ -n "$FAKE_SECURITY_FAIL" ] && { echo "security: unknown command" >&2; exit 1; }; exit 0; fi',
    'if [ "$1" = "find-generic-password" ]; then [ -f "$d/find-w" ] || { echo "security: The specified item could not be found in the keychain." >&2; exit 44; }; case " $* " in *" -w "*) /bin/cat "$d/find-w";; *" -g "*) echo "keychain: \"test\""; /bin/cat "$d/find-g" >&2;; esac; exit 0; fi',
    'if [ "$1" = "delete-generic-password" ]; then echo "security: The specified item could not be found in the keychain." >&2; exit 44; fi',
    'if [ -n "$FAKE_SECURITY_FAIL" ]; then echo "security: failed: $*" >&2; exit 1; fi',
    "exit 0",
    "",
  ].join("\n");
  await writeFile(join(dir, "security"), script);
  await chmod(join(dir, "security"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = dir;
  t.after(async () => {
    process.env.PATH = savedPath;
    delete process.env.FAKE_SECURITY_FAIL;
    await rm(dir, { recursive: true, force: true });
  });
  return {
    dir,
    argv: async () =>
      (await readFile(join(dir, "argv.log"), "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\x1f").filter((a, i, all) => i < all.length - 1 || a !== "")),
    stdin: async () => readFile(join(dir, "stdin.log"), "utf8").catch(() => ""),
    setItem: async (value: string) => {
      const bytes = Buffer.from(value, "utf8");
      const odd = bytes.some((c) => c < 0x20 || c > 0x7e);
      await writeFile(join(dir, "find-w"), (odd ? bytes.toString("hex") : value) + "\n");
      const gHex = odd || /["\\]/.test(value);
      await writeFile(join(dir, "find-g"), gHex ? `password: 0x${bytes.toString("hex").toUpperCase()}  "..."\n` : `password: "${value}"\n`);
    },
  };
}

/** the secret a `security -i` add line carries, from -X <hex> or a quoted -w */
function secretFromLine(line: string): string {
  const x = / -X ([0-9a-f]+)$/.exec(line);
  if (x) return Buffer.from(x[1]!, "hex").toString("utf8");
  const w = / -w "((?:[^"\\]|\\.)*)"$/.exec(line);
  if (w) return w[1]!.replace(/\\(.)/g, "$1");
  throw new Error(`no secret in line: ${line.slice(0, 60)}`);
}

test("#S1 writeCredential never puts the credential JSON on security's argv", async (t) => {
  const fake = await fakeSecurity(t);
  const dir = await mkdtemp(join(tmpdir(), "macsub-s1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = createActiveState({ platform: "darwin", keychainService: TEST_SERVICE, configDir: dir, claudeJsonPath: join(dir, ".claude.json"), env: { HOME: dir } });
  const b = blob("s1secret", { note: `a "quoted" \\ back` });
  await state.writeCredential(b);
  const calls = await fake.argv();
  assert.ok(calls.length >= 2, "security was called");
  const token = b.claudeAiOauth.accessToken;
  for (const args of calls) {
    const joined = args.join(" ");
    assert.ok(!joined.includes(token) && !joined.includes(hex(token)), `token on argv: security ${args[0]} ...`);
  }
  const lines = (await fake.stdin()).split("\n").filter(Boolean);
  assert.equal(lines.length, 1, "one add command on stdin");
  assert.ok(lines[0]!.startsWith(`add-generic-password -U -s "${TEST_SERVICE}" -a `), lines[0]!.slice(0, 60));
  assert.equal(secretFromLine(lines[0]!), JSON.stringify(b));
});

test("#S1 storeAccountPassword keeps the password off argv and out of its error", async (t) => {
  const fake = await fakeSecurity(t);
  const pw = `hunter2 "x" \\ y`;
  await storeAccountPassword(`me "work"`, pw, TEST_SERVICE);
  for (const args of await fake.argv()) assert.ok(!args.join(" ").includes(pw) && !args.join(" ").includes(hex(pw)), "password on argv");
  const lines = (await fake.stdin()).split("\n").filter(Boolean);
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.startsWith(`add-generic-password -U -s "${TEST_SERVICE}" -a "me \\"work\\"" `), lines[0]);
  assert.equal(secretFromLine(lines[0]!), pw);

  process.env.FAKE_SECURITY_FAIL = "1";
  const err = await storeAccountPassword("me", pw, TEST_SERVICE).then(
    () => assert.fail("a failing security must reject"),
    (e: unknown) => e as Error,
  );
  assert.ok(!String(err.message).includes(pw), `error message shows the password: ${err.message.replace(pw, "<pw>")}`);
});

test("#S1 a newline in an account name cannot inject a second security command", async (t) => {
  const fake = await fakeSecurity(t);
  await assert.rejects(() => storeAccountPassword("me\ndelete-generic-password -s x", "pw", TEST_SERVICE), /line break/);
  assert.deepEqual(await fake.argv(), [], "security was not run");
});

test("#S1 a blob too long for one `security -i` line is never cut and never goes on argv: fails closed", async (t) => {
  const fake = await fakeSecurity(t);
  const dir = await mkdtemp(join(tmpdir(), "macsub-s1b-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = createActiveState({ platform: "darwin", keychainService: TEST_SERVICE, configDir: dir, claudeJsonPath: join(dir, ".claude.json"), env: { HOME: dir } });
  // 3 KB fits a quoted line (not hex): still on stdin
  const mid = blob("mid", { pad: `say "hi" \\ there `.repeat(100) });
  assert.ok(Buffer.byteLength(JSON.stringify(mid)) * 2 > 4000, "too big for a hex line");
  await state.writeCredential(mid);
  const midLines = (await fake.stdin()).split("\n").filter(Boolean);
  assert.equal(midLines.length, 1);
  assert.ok(Buffer.byteLength(midLines[0]!) < 4000, "line stays under the -i buffer");
  assert.ok(/ -w "/.test(midLines[0]!), "quoted -w form");
  assert.equal(secretFromLine(midLines[0]!), JSON.stringify(mid));
  const callsBefore = (await fake.argv()).length;
  // 6 KB can't fit any line: refused before anything runs, the old item stays
  const big = blob("big", { pad: "x".repeat(6000) });
  await assert.rejects(() => state.writeCredential(big), /too long.*command line/);
  assert.equal((await fake.stdin()).split("\n").filter(Boolean).length, 1, "nothing more on stdin");
  const after = (await fake.argv()).slice(callsBefore);
  assert.deepEqual(after.map((a) => a[0]), [], "no security call at all: no delete, no argv add");
  for (const a of await fake.argv()) assert.ok(!a.join(" ").includes("sk-ant-fake-access-big"), "secret on argv");
});

test("#S1 a password too long for one `security -i` line fails closed, off argv", async (t) => {
  const fake = await fakeSecurity(t);
  const pw = "p".repeat(5000);
  await assert.rejects(() => storeAccountPassword("acct", pw, TEST_SERVICE), (e: Error) => /too long/.test(e.message) && !e.message.includes(pw));
  assert.deepEqual(await fake.argv(), [], "security was not run");
});

// real keychain, test service only: values with quotes, spaces, backslashes and
// non-ASCII, short (hex line) and 3 KB (quoted line); 6 KB is refused
test("#S1 keychain round-trip on macsub-test-credentials: quotes, spaces, backslashes, sizes (guard)", async (t) => {
  if (!keychainTests) return t.skip("real keychain: set MACSUB_KEYCHAIN_TESTS=1 on macOS");
  const dir = await mkdtemp(join(tmpdir(), "macsub-s1kc-"));
  const cleanup = async () => {
    for (let i = 0; i < 20; i++) {
      try {
        await execFileP("/usr/bin/security", ["delete-generic-password", "-s", TEST_SERVICE]);
      } catch {
        return;
      }
    }
  };
  t.after(async () => {
    await cleanup();
    await rm(dir, { recursive: true, force: true });
  });
  await cleanup();
  const state = createActiveState({ keychainService: TEST_SERVICE, configDir: dir, claudeJsonPath: join(dir, ".claude.json"), env: { HOME: dir }, platform: "darwin" });
  for (const b of [blob(`a b "c" \\d 'e' $HOME #`), blob("mid", { pad: `say "hi" \\ it's #1 $HOME \`x\` Zoë `.repeat(70) })]) {
    await state.writeCredential(b);
    assert.deepEqual(await state.readCredential(), b, `round trip of a ${JSON.stringify(b).length}-byte blob`);
  }
  const before = await state.readCredential();
  await assert.rejects(() => state.writeCredential(blob("big", { pad: "x".repeat(6000) })), /too long/);
  assert.deepEqual(await state.readCredential(), before, "a refused write leaves the stored item alone");
  const pw = `p "w" \\ x y 'z'`;
  const acct = `acct "q" \\ s`;
  await storeAccountPassword(acct, pw, TEST_SERVICE);
  const { stdout } = await execFileP("/usr/bin/security", ["find-generic-password", "-s", TEST_SERVICE, "-a", acct, "-w"]);
  assert.equal(stdout.replace(/\n$/, ""), pw);
  for (const p of [pw, "pässword", "cafe1234"]) {
    await storeAccountPassword(acct, p, TEST_SERVICE);
    assert.equal(await readStoredPassword(acct, TEST_SERVICE), p, "password read back");
  }
});

test("#S5 readCredential reads a blob with non-ASCII text (security -w prints it as hex)", async (t) => {
  if (!keychainTests) return t.skip("real keychain: set MACSUB_KEYCHAIN_TESTS=1 on macOS");
  const dir = await mkdtemp(join(tmpdir(), "macsub-s5-"));
  const cleanup = async () => {
    for (let i = 0; i < 20; i++) {
      try {
        await execFileP("/usr/bin/security", ["delete-generic-password", "-s", TEST_SERVICE]);
      } catch {
        return;
      }
    }
  };
  t.after(async () => {
    await cleanup();
    await rm(dir, { recursive: true, force: true });
  });
  await cleanup();
  const state = createActiveState({ keychainService: TEST_SERVICE, configDir: dir, claudeJsonPath: join(dir, ".claude.json"), env: { HOME: dir }, platform: "darwin" });
  const b = blob("s5", { note: "Zoë é ü" });
  await state.writeCredential(b);
  assert.deepEqual(await state.readCredential(), b);
});

test("#S5 readCredential decodes the hex security -w prints for a blob with non-ASCII text", async (t) => {
  const fake = await fakeSecurity(t);
  const dir = await mkdtemp(join(tmpdir(), "macsub-s5f-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = createActiveState({ platform: "darwin", keychainService: TEST_SERVICE, configDir: dir, claudeJsonPath: join(dir, ".claude.json"), env: { HOME: dir } });
  const b = blob("s5", { note: "Zoë é ü" });
  await fake.setItem(JSON.stringify(b));
  assert.deepEqual(await state.readCredential(), b);
  // plain ASCII output is read as before
  await fake.setItem(JSON.stringify(blob("ascii")));
  assert.deepEqual(await state.readCredential(), blob("ascii"));
});

test("#S6 a stored password with non-ASCII text reads back as itself, not as hex", async (t) => {
  if (process.platform !== "darwin") return t.skip("readStoredPassword is macOS-only");
  const fake = await fakeSecurity(t);
  await fake.setItem("pässword");
  assert.equal(await readStoredPassword("me", TEST_SERVICE), "pässword");
});

test("#S6 hex-looking and quoted passwords read back unchanged (guard)", async (t) => {
  if (process.platform !== "darwin") return t.skip("readStoredPassword is macOS-only");
  const fake = await fakeSecurity(t);
  for (const pw of ["cafe1234", `a "q" \\ b`, "plain pass"]) {
    await fake.setItem(pw);
    assert.equal(await readStoredPassword("me", TEST_SERVICE), pw);
  }
});

// ------------------------------------------------------------ S2 exit code

test("#S2 swap exit code: tokens not working is a failure (1) even with unrelated warnings", () => {
  assert.equal(swapExitCode(false, 1), 1);
  assert.equal(swapExitCode(false, 0), 1);
  assert.equal(swapExitCode(true, 1), 2);
  assert.equal(swapExitCode(true, 0), 0);
});

// ---------------------------------------------- S3 failed swap and lastSwap

test("#S3 a failed manual swap leaves the previous lastSwap in place for late limit hooks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "macsub-s3-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "limits.json");
  const t0 = 1_800_000_000_000;
  await recordSwap(file, "c", "a", t0); // a real swap c → a
  const failed = (r: { outcome: string }) => r.outcome.startsWith("failed");
  // 30s later a swap a → b fails, and another one throws
  const r = await recordSwapAround(file, "a", "b", t0 + 30_000, async () => ({ outcome: "failed-keychain-push" }), failed);
  assert.equal(r.outcome, "failed-keychain-push");
  await assert.rejects(() => recordSwapAround(file, "a", "b", t0 + 40_000, (): Promise<{ outcome: string }> => Promise.reject(new Error("boom")), failed), /boom/);
  // a session still on c is refused 60s after c → a: that limit belongs to c
  assert.equal(await recordLimit(file, "a", {}, t0 + 60_000), "c");
});

test("#S3 a failed first swap leaves no lastSwap that blames the wrong account", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "macsub-s3b-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "limits.json");
  const t0 = 1_800_000_000_000;
  await recordSwapAround(file, "a", "b", t0, async () => ({ outcome: "failed-live-account-mismatch" }), (x) => x.outcome.startsWith("failed"));
  const s = (await readLimits(file)).lastSwap;
  assert.ok(s === undefined || t0 + 10_000 - s.at >= 120_000, `lastSwap of a failed swap still active: ${JSON.stringify(s)}`);
  // and a successful swap is recorded as before
  await recordSwapAround(file, "a", "b", t0 + 20_000, async () => ({ outcome: "swapped" }), (x) => x.outcome.startsWith("failed"));
  assert.deepEqual((await readLimits(file)).lastSwap, { from: "a", to: "b", at: t0 + 20_000 });
});

// ------------------------------------------------- S4 swap --auto --live bad

test("#S4 best --auto --live <bad value> is rejected, not silently replaced by the default", () => {
  assert.throws(() => validateLiveFlag("bogus"), /--live must be one of approved, defer, always/);
  assert.equal(validateLiveFlag("defer"), "defer");
  assert.equal(validateLiveFlag(undefined), undefined);
  // a bad value stored in the watcher config still falls back quietly
  assert.equal(resolveLivePolicy(undefined, "bogus"), "approved");
  assert.equal(resolveLivePolicy("always", "defer"), "always");
});
