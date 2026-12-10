/** Codex CLI's live login: $CODEX_HOME/auth.json (default ~/.codex/auth.json).
 *
 * Codex keeps its ChatGPT sign-in in one JSON file: auth_mode, OPENAI_API_KEY,
 * tokens {id_token, access_token, refresh_token, account_id} and last_refresh
 * (codex-rs/login/src/auth/storage.rs). Its writers take an advisory flock on
 * auth.json.lock beside the file and compare-and-save (storage_commit.rs), so
 * macsub takes the same lock, checks the file is still what it read, and
 * replaces it atomically. The record is kept whole: keys macsub doesn't know
 * are written back as they were.
 *
 * Codex can keep the login in the OS keyring instead
 * (cli_auth_credentials_store = "keyring" | "auto" | "ephemeral" in
 * config.toml); then auth.json is not the live login and macsub refuses. */

import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../vault/store.js";
import { log } from "../util/log.js";

export type CodexAuth = Record<string, unknown>;

export interface LiveAuth {
  /** the file's exact text, for compare-before-write */
  text: string;
  auth: CodexAuth;
}

/** auth.json changed between macsub's read and its write (Codex refreshed a token) */
export class CodexChangedError extends Error {
  constructor() {
    super("Codex changed its login while macsub was writing it");
    this.name = "CodexChangedError";
  }
}

/** $MACSUB_CODEX_HOME, else $CODEX_HOME, else ~/.codex */
export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  for (const k of ["MACSUB_CODEX_HOME", "CODEX_HOME"]) {
    const v = env[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return join(env.HOME ?? env.USERPROFILE ?? homedir(), ".codex");
}

/** top-level cli_auth_credentials_store from config.toml ("file" when unset) */
export async function credentialsStoreMode(home: string): Promise<string> {
  let text: string;
  try {
    text = await readFile(join(home, "config.toml"), "utf8");
  } catch {
    return "file";
  }
  for (const line of text.split("\n")) {
    if (/^\s*\[/.test(line)) break; // a table starts: the rest is not top-level
    const m = /^\s*cli_auth_credentials_store\s*=\s*["']([^"']*)["']/.exec(line);
    if (m) return m[1]!;
  }
  return "file";
}

export interface LockOpts {
  /** how long to wait for a lock another process holds (default 5s, as Codex) */
  waitMs?: number;
}

/** Hold an exclusive flock on `lockPath` (the lock Codex's own writers take)
 *  while `fn` runs. Node has no flock, so a small perl child takes it and holds
 *  it until macsub closes its stdin. Without perl, `fn` runs unlocked and the
 *  compare-before-write still guards the file. */
export async function withAuthLock<T>(lockPath: string, fn: () => Promise<T>, opts: LockOpts = {}): Promise<T> {
  const waitMs = opts.waitMs ?? 5_000;
  const script =
    'open(my $f, ">>", $ARGV[0]) or die "open: $!\\n"; chmod 0600, $ARGV[0]; my $t = time; $| = 1; ' +
    "until (flock($f, LOCK_EX | LOCK_NB)) { if ((time - $t) * 1000 > $ARGV[1]) { print \"timeout\\n\"; exit 3 } select(undef, undef, undef, 0.01) } " +
    'print "locked\\n"; my $x = <STDIN>; exit 0;';
  const child = spawn("perl", ["-MFcntl=:flock", "-MTime::HiRes=time", "-e", script, lockPath, String(waitMs)], { stdio: ["pipe", "pipe", "pipe"] });
  const state = await new Promise<"locked" | "timeout" | "no-perl" | "error">((resolve) => {
    let out = "";
    child.stdout.on("data", (b: Buffer) => {
      out += b.toString();
      if (out.includes("locked\n")) resolve("locked");
      else if (out.includes("timeout\n")) resolve("timeout");
    });
    child.on("error", (e: NodeJS.ErrnoException) => resolve(e.code === "ENOENT" ? "no-perl" : "error"));
    child.on("exit", () => resolve("error"));
  });
  if (state === "timeout") throw new Error(`another process held ${lockPath} for more than ${Math.round(waitMs / 1000)}s (Codex writing its login?); try again`);
  if (state === "error") throw new Error(`could not take ${lockPath}`);
  if (state === "no-perl") log.warn(`perl not found: writing without Codex's lock (${lockPath}); the compare-before-write check still applies`);
  try {
    return await fn();
  } finally {
    if (state === "locked") {
      child.stdin.end();
      await new Promise((r) => (child.exitCode !== null ? r(null) : child.once("exit", r)));
    }
  }
}

export class CodexStore {
  constructor(readonly home: string = codexHome()) {}

  get authPath(): string {
    return join(this.home, "auth.json");
  }

  /** auth.json's real path (Codex locks beside the symlink target) */
  private target(): string {
    try {
      return realpathSync(this.authPath);
    } catch {
      return this.authPath;
    }
  }

  private async checkMode(): Promise<void> {
    const mode = await credentialsStoreMode(this.home);
    if (mode !== "file") {
      throw new Error(
        `Codex keeps its login outside auth.json here (cli_auth_credentials_store = "${mode}" in ${join(this.home, "config.toml")}); ` +
          'macsub codex needs cli_auth_credentials_store = "file". Set it, run codex login again, then retry',
      );
    }
  }

  /** the live login, or null when there is no auth.json */
  async read(): Promise<LiveAuth | null> {
    await this.checkMode();
    let text: string;
    try {
      text = await readFile(this.authPath, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw e;
    }
    let auth: unknown;
    try {
      auth = JSON.parse(text);
    } catch {
      throw new Error(`${this.authPath} is not valid JSON`);
    }
    if (typeof auth !== "object" || auth === null || Array.isArray(auth)) throw new Error(`${this.authPath} is not a JSON object`);
    return { text, auth: auth as CodexAuth };
  }

  /** Replace auth.json with `auth` (null: delete it) under Codex's lock, only
   *  if its text is still `expectedText` (null: the file must not exist).
   *  Throws CodexChangedError otherwise. Returns the text written. */
  async write(auth: CodexAuth | null, expectedText: string | null): Promise<string | null> {
    await this.checkMode();
    if (!existsSync(this.home)) throw new Error(`no Codex home at ${this.home}: run codex once (codex login) first`);
    const file = this.target();
    return withAuthLock(join(dirname(file), "auth.json.lock"), async () => {
      let now: string | null;
      try {
        now = await readFile(file, "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
        now = null;
      }
      if (now !== expectedText) throw new CodexChangedError();
      if (auth === null) {
        if (now !== null) await unlink(file);
        return null;
      }
      const text = JSON.stringify(auth, null, 2);
      await writeFileAtomic(file, text, 0o600);
      return text;
    });
  }
}
