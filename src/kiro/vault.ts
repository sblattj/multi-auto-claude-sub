/** Kiro accounts vault: <macsubHome>/kiro/accounts/<slug>.json (0600, dirs
 * 0700) plus <macsubHome>/kiro/config.json {"activeAccount": ...}. Kept apart
 * from the Claude vault, whose readers treat every file in accounts/ as a
 * Claude record. */

import { chmod, mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pathsFor } from "../paths.js";
import { writeFileAtomic } from "../vault/store.js";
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
  /** from `kiro-cli whoami` when the login was vaulted; null if that failed */
  identity: KiroIdentity | null;
  savedAt: number;
}

function slugify(name: string): string {
  const s = name.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^\.+/, "");
  return s.length > 0 ? s : "account";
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
      if (!f.endsWith(".json") || f.includes(".tmp")) continue;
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
    await this.ensure(this.home);
    await this.ensure(this.accountsDir);
    await writeFileAtomic(join(this.accountsDir, `${slugify(rec.name)}.json`), JSON.stringify(rec, null, 2) + "\n", 0o600);
  }

  async remove(name: string): Promise<void> {
    if (!(await this.get(name))) throw new Error(`no vaulted Kiro account named "${name}"`);
    await unlink(join(this.accountsDir, `${slugify(name)}.json`));
    if ((await this.activeAccount()) === name) await this.setActive(null);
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
