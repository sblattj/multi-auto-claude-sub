/** Running Codex processes (ps). A running Codex keeps its tokens in memory
 * and re-reads auth.json only before a token refresh or after a 401, and then
 * refuses a file whose ChatGPT account id changed
 * (codex-rs/login/src/auth/manager.rs, reload_if_account_id_matches). So after
 * a swap a running session stays on the old account until it is restarted. */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export type DetectSessions = () => Promise<number[]>;

/** argv0 is a codex binary (or node running Codex's codex.js), and it is not a
 *  one-shot login/logout. Shells and editors that only mention codex don't count.
 *  (A path with spaces in argv0 is not matched.) */
export function isCodexProcess(command: string): boolean {
  const argv = command.trim().split(/\s+/);
  const base = (argv[0] ?? "").split("/").pop() ?? "";
  let rest = argv.slice(1);
  if (base === "node" || base === "bun") {
    if (!/\/codex\.js$/.test(argv[1] ?? "")) return false;
    rest = argv.slice(2);
  } else if (base !== "codex") return false;
  return !(rest[0] === "login" || rest[0] === "logout");
}

export function parseCodexPids(psOut: string, selfPid: number = process.pid): number[] {
  const pids: number[] = [];
  for (const line of psOut.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid !== selfPid && isCodexProcess(m[2]!)) pids.push(pid);
  }
  return pids;
}

export function psCodexSessions(): DetectSessions {
  return async () => {
    try {
      const { stdout } = await execFileP("ps", ["-axww", "-o", "pid=,command="], { maxBuffer: 16 << 20 });
      return parseCodexPids(stdout);
    } catch {
      return [];
    }
  };
}
