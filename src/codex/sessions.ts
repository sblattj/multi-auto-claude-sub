/** Running Codex processes (ps). A running Codex keeps its tokens in memory
 * and re-reads auth.json only before a token refresh or after a 401, and then
 * refuses a file whose ChatGPT account id changed
 * (codex-rs/login/src/auth/manager.rs, reload_if_account_id_matches). So after
 * a swap a running session stays on the old account until it is restarted. */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export type DetectSessions = () => Promise<number[]>;

/** What a ps command line is: a Codex session (interactive or exec), a Codex
 *  app server (the Codex desktop app and IDE extension run `codex app-server`;
 *  `codex resume` doesn't apply to it), or neither. argv0 must be a codex binary
 *  (or node running Codex's codex.js); one-shot login/logout, and shells and
 *  editors that only mention codex, are neither. (A path with spaces in argv0 is
 *  not matched.) */
export type CodexProcessKind = "session" | "app-server" | null;

export function codexProcessKind(command: string): CodexProcessKind {
  const argv = command.trim().split(/\s+/);
  const base = (argv[0] ?? "").split("/").pop() ?? "";
  let rest = argv.slice(1);
  if (base === "node" || base === "bun") {
    if (!/\/codex\.js$/.test(argv[1] ?? "")) return null;
    rest = argv.slice(2);
  } else if (base !== "codex") return null;
  if (rest[0] === "login" || rest[0] === "logout") return null;
  return rest[0] === "app-server" ? "app-server" : "session";
}

/** a Codex session a user can restart with codex resume */
export function isCodexProcess(command: string): boolean {
  return codexProcessKind(command) === "session";
}

function parsePids(psOut: string, kind: CodexProcessKind, selfPid: number): number[] {
  const pids: number[] = [];
  for (const line of psOut.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid !== selfPid && codexProcessKind(m[2]!) === kind) pids.push(pid);
  }
  return pids;
}

export function parseCodexPids(psOut: string, selfPid: number = process.pid): number[] {
  return parsePids(psOut, "session", selfPid);
}

export function parseCodexAppServerPids(psOut: string, selfPid: number = process.pid): number[] {
  return parsePids(psOut, "app-server", selfPid);
}

async function psOutput(): Promise<string | null> {
  try {
    const { stdout } = await execFileP("ps", ["-axww", "-o", "pid=,command="], { maxBuffer: 16 << 20 });
    return stdout;
  } catch {
    return null;
  }
}

export function psCodexSessions(): DetectSessions {
  return async () => {
    const out = await psOutput();
    return out === null ? [] : parseCodexPids(out);
  };
}

/** running Codex app servers (the Codex app, IDE extensions) */
export function psCodexAppServers(): DetectSessions {
  return async () => {
    const out = await psOutput();
    return out === null ? [] : parseCodexAppServerPids(out);
  };
}
