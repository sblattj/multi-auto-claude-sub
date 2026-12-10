/** What macsub asks the outside world about Kiro: who the live login is
 * (`kiro-cli whoami --format json`) and which Kiro chat sessions run (`ps`). */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { KiroIdentity } from "./vault.js";

const execFileP = promisify(execFile);

export type Whoami = () => Promise<KiroIdentity>;
export type DetectSessions = () => Promise<number[]>;

/** the kiro-cli binary: $MACSUB_KIRO_CLI, else kiro-cli on PATH */
export function kiroCliBin(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.MACSUB_KIRO_CLI;
  return typeof v === "string" && v.length > 0 ? v : "kiro-cli";
}

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** The first complete JSON object in `text` (string-aware brace matching), or
 *  null. kiro-cli prints a `Profile:` block after the JSON for Identity Center
 *  logins (#18), so the whole output is not JSON. */
export function firstJsonObject(text: string): string | null {
  const s = text.replace(ANSI_RE, "");
  for (let start = s.indexOf("{"); start !== -1; start = s.indexOf("{", start + 1)) {
    let depth = 0;
    let inStr = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (c === "\\") i++;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        const cand = s.slice(start, i + 1);
        try {
          JSON.parse(cand);
          return cand;
        } catch {
          break;
        }
      }
    }
  }
  return null;
}

export function parseWhoami(stdout: string): KiroIdentity {
  const json = firstJsonObject(stdout);
  let obj: { email?: unknown; provider?: unknown; accountType?: unknown };
  try {
    if (json === null) throw new Error("no JSON");
    obj = JSON.parse(json) as typeof obj;
  } catch {
    throw new Error("kiro-cli whoami did not print JSON (not logged in?)");
  }
  if (typeof obj.email !== "string" || obj.email.length === 0) throw new Error("kiro-cli whoami printed no email (not logged in?)");
  return {
    email: obj.email,
    provider: typeof obj.provider === "string" ? obj.provider : "",
    ...(typeof obj.accountType === "string" ? { accountType: obj.accountType } : {}),
  };
}

/** Runs `kiro-cli whoami --format json` with KIRO_API_KEY removed, so it reports
 *  the signed-in login. Note: whoami may refresh the live token in place. */
export function cliWhoami(env: NodeJS.ProcessEnv = process.env, timeoutMs = 20_000): Whoami {
  return async () => {
    const childEnv = { ...env };
    delete childEnv.KIRO_API_KEY;
    let stdout: string;
    try {
      ({ stdout } = await execFileP(kiroCliBin(env), ["whoami", "--format", "json"], {
        env: childEnv,
        timeout: timeoutMs,
        maxBuffer: 1 << 20,
      }));
    } catch (e) {
      const err = e as { stdout?: string; code?: unknown; message?: string };
      if (typeof err.stdout === "string" && firstJsonObject(err.stdout) !== null) return parseWhoami(err.stdout);
      throw new Error(`kiro-cli whoami failed: ${err.code === "ENOENT" ? "kiro-cli not found on PATH" : (err.message ?? String(e)).split("\n")[0]}`);
    }
    return parseWhoami(stdout);
  };
}

/** A Kiro chat session: argv0 is kiro-cli with a `chat` argument, or a
 *  kiro-cli-chat binary. Shells and editors that only mention it don't count.
 *  (A path with spaces in argv0 is not matched.) */
export function isKiroChat(command: string): boolean {
  const argv = command.trim().split(/\s+/);
  const base = (argv[0] ?? "").split("/").pop() ?? "";
  if (base === "kiro-cli-chat") return true;
  return base === "kiro-cli" && argv.slice(1).includes("chat");
}

export function parseKiroChatPids(psOut: string, selfPid: number = process.pid): number[] {
  const pids: number[] = [];
  for (const line of psOut.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid !== selfPid && isKiroChat(m[2]!)) pids.push(pid);
  }
  return pids;
}

export function psKiroSessions(): DetectSessions {
  return async () => {
    try {
      const { stdout } = await execFileP("ps", ["-axww", "-o", "pid=,command="], { maxBuffer: 16 << 20 });
      return parseKiroChatPids(stdout);
    } catch {
      return [];
    }
  };
}
