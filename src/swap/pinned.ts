/** Live sessions a swap can't reach (SPEC §13): a Claude Code process whose own
 *  environment holds a credential variable authenticates with it before the
 *  keychain login, so a swap never moves it. An environment is fixed when the
 *  process starts: only a restart without the variable lets it follow swaps.
 *
 *  Values are never returned or logged: only the variable names. */

import { execFile } from "node:child_process";

/** Credential variables Claude Code reads before the keychain login, in its
 *  precedence order (see util/envwarn.ts). ANTHROPIC_BASE_URL is not a credential. */
export const CREDENTIAL_ENV_VARS = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] as const;
export type CredentialEnvVar = (typeof CREDENTIAL_ENV_VARS)[number];

export interface PinnedSession {
  pid: number;
  vars: CredentialEnvVar[];
}

/** A pinned session as other modules carry it (SwapResult.notMoved). */
export interface PinnedLike {
  pid: number;
  vars: readonly string[];
}

/** Reads `ps eww -o pid=,command=` lines for these pids: pid -> its command
 *  line followed by its environment. */
export type PsEnvReader = (pids: number[]) => Promise<Map<number, string>>;

/** The credential variables set and non-empty in one `ps eww` line (command plus
 *  environment, space separated). Names only. */
export function credentialVarsInPsLine(line: string): CredentialEnvVar[] {
  const words = line.split(/\s+/);
  return CREDENTIAL_ENV_VARS.filter((v) => words.some((w) => w.startsWith(`${v}=`) && w.length > v.length + 1));
}

/** Split `ps eww -o pid=,command=` output into pid -> rest of the line. */
export function parsePsEnvLines(out: string): Map<number, string> {
  const m = new Map<number, string>();
  for (const line of out.split("\n")) {
    const hit = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (hit) m.set(Number(hit[1]), hit[2] ?? "");
  }
  return m;
}

/** One `ps` call for every pid. macOS shows another process's environment only
 *  for the same user, which is the case for the user's own Claude Code sessions. */
export const psEnvReader: PsEnvReader = (pids) =>
  new Promise((resolve, reject) => {
    execFile(
      "ps",
      ["eww", "-o", "pid=,command=", "-p", pids.join(",")],
      { timeout: 5_000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        // ps exits 1 when some pid is gone; what it printed for the rest still counts
        if (err && !stdout) return reject(err);
        resolve(parsePsEnvLines(stdout));
      },
    );
  });

/** The live sessions among `pids` whose environment pins them to a credential. */
export async function detectPinnedSessions(pids: number[], read: PsEnvReader = psEnvReader): Promise<PinnedSession[]> {
  if (pids.length === 0) return [];
  const lines = await read(pids);
  const out: PinnedSession[] = [];
  for (const pid of pids) {
    const vars = credentialVarsInPsLine(lines.get(pid) ?? "");
    if (vars.length > 0) out.push({ pid, vars });
  }
  return out;
}

/** One warning line per pinned session. */
export function pinnedWarnings(pinned: readonly PinnedLike[]): string[] {
  return pinned.map(
    (p) =>
      `live Claude Code session (pid ${p.pid}) not moved: it signs in with ${p.vars.join(", ")} from its environment, ` +
      `which Claude Code reads before the keychain login, so no swap reaches it; restart it without ${p.vars.length > 1 ? "those variables" : "that variable"}`,
  );
}

/** Short form for one-line logs: "2 live sessions not moved (env CLAUDE_CODE_OAUTH_TOKEN): pids 101, 202". */
export function describeNotMoved(pinned: readonly PinnedLike[]): string {
  if (pinned.length === 0) return "";
  const vars = [...new Set(pinned.flatMap((p) => p.vars))].join(", ");
  const n = pinned.length;
  return `${n} live session${n === 1 ? "" : "s"} not moved (env ${vars}): pid${n === 1 ? "" : "s"} ${pinned.map((p) => p.pid).join(", ")}`;
}
