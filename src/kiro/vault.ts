/** Kiro accounts vault: <macsubHome>/kiro/accounts/<name>.json (0600, dirs
 * 0700) plus <macsubHome>/kiro/config.json {"activeAccount": ...}. Kept apart
 * from the Claude vault, whose readers treat every file in accounts/ as a
 * Claude record. */

import { chmod, mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pathsFor } from "../paths.js";
import { writeFileAtomic } from "../vault/store.js";
import { acquireDirLock } from "../swap/locks.js";
import type { KiroLogin } from "./store.js";

export interface KiroIdentity {
  email: string;
  provider: string;
  accountType?: string;
}

export interface KiroRecord {
  kind: "kiro";
  name: string;
  login: KiroLogin;
  /** from `kiro-cli whoami` when the login was saved; null if that failed */
  identity: KiroIdentity | null;
  savedAt: number;
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** account names are file names: letters, digits, - and _, starting with a letter or digit */
export function checkKiroName(name: string): string {
  if (!NAME_RE.test(name)) {
    throw new Error(`bad Kiro account name "${name}": use up to 64 letters, digits, - or _, starting with a letter or digit`);
  }
  return name;
}

export function kiroVaultHome(env: NodeJS.ProcessEnv = process.env): string {
  return join(pathsFor(env).macsubHome, "kiro");
}

export class KiroVault {
  constructor(readonly home: string = kiroVaultHome()) {}

  private get accountsDir(): string {
    return join(this.home, "accounts");
  }

  private async ensure(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o700);
  }

  async list(): Promise<KiroRecord[]> {
    let files: string[];
    try {
      files = await readdir(this.accountsDir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      throw e;
    }
    const recs: KiroRecord[] = [];
    for (const f of files) {
      if (!f.endsWith(".json") || !NAME_RE.test(f.slice(0, -5))) continue;
      try {
        const r = JSON.parse(await readFile(join(this.accountsDir, f), "utf8")) as KiroRecord;
        if (r && r.kind === "kiro" && typeof r.name === "string") recs.push(r);
      } catch {
        // skip unparseable files
      }
    }
    return recs.sort((a, b) => a.name.localeCompare(b.name));
  }

  async get(name: string): Promise<KiroRecord | null> {
    return (await this.list()).find((r) => r.name === name) ?? null;
  }

  async save(rec: KiroRecord): Promise<void> {
    checkKiroName(rec.name);
    await this.ensure(this.home);
    await this.ensure(this.accountsDir);
    const file = join(this.accountsDir, `${rec.name}.json`);
    // case-insensitive file systems map "Work" and "work" to one file
    try {
      const prev = JSON.parse(await readFile(file, "utf8")) as { name?: unknown };
      if (prev.name !== rec.name) throw new Error(`Kiro account name "${rec.name}" clashes with the saved account "${String(prev.name)}"`);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && !(e instanceof SyntaxError)) throw e;
    }
    await writeFileAtomic(file, JSON.stringify(rec, null, 2) + "\n", 0o600);
  }

  async remove(name: string): Promise<void> {
    if (!(await this.get(name))) throw new Error(`no saved Kiro account named "${name}"`);
    await unlink(join(this.accountsDir, `${name}.json`));
    if ((await this.activeAccount()) === name) await this.setActive(null);
  }

  /** one macsub kiro add/swap/rm/logout at a time */
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensure(this.home);
    const lock = await acquireDirLock(join(this.home, "lock"), { staleMs: 120_000, waitMs: 60_000 });
    try {
      return await fn();
    } finally {
      await lock.release();
    }
  }

  async activeAccount(): Promise<string | null> {
    try {
      const obj = JSON.parse(await readFile(join(this.home, "config.json"), "utf8")) as { activeAccount?: string | null };
      return obj.activeAccount ?? null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw e;
    }
  }

  async setActive(name: string | null): Promise<void> {
    await this.ensure(this.home);
    await writeFileAtomic(join(this.home, "config.json"), JSON.stringify({ activeAccount: name }, null, 2) + "\n", 0o600);
  }
}
