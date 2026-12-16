/** macOS Keychain writes through the `security` tool, with the secret on
 *  stdin (`security -i`) instead of argv, where `ps` would show it. */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

/** Keychain service of the passwords `macsub login --store-password` saves. */
export const PASSWORD_SERVICE = "macsub-password";

/** `security -i` reads each command into a 4096-byte buffer: a longer line is
 *  cut, the cut part is stored and the rest runs as another command. Stay
 *  under it, newline included. */
export const SECURITY_LINE_MAX_BYTES = 4000;

export interface GenericPasswordItem {
  service: string;
  account: string;
  secret: string;
}

/** One argument for the `security -i` command line: double quotes, with `\`
 *  and `"` escaped (byte-exact for spaces, quotes, `'`, `#`, `$`, tabs and
 *  non-ASCII). A line break or NUL would end the command, so it is refused. */
export function quoteSecurityArg(s: string): string {
  if (/[\n\r\0]/.test(s)) throw new Error("keychain field contains a line break or NUL");
  return `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

/** The `security -i` line that adds the item, or null when no form fits one
 *  line: `-X <hex>` (no quoting at all), else a quoted `-w` (about half the
 *  size). Throws when service or account can't be put on a line. */
export function addGenericPasswordLine(item: GenericPasswordItem): string | null {
  const head = `add-generic-password -U -s ${quoteSecurityArg(item.service)} -a ${quoteSecurityArg(item.account)}`;
  const fits = (line: string): boolean => Buffer.byteLength(line, "utf8") <= SECURITY_LINE_MAX_BYTES;
  const hex = `${head} -X ${Buffer.from(item.secret, "utf8").toString("hex")}\n`;
  if (fits(hex)) return hex;
  if (!/[\n\r\0]/.test(item.secret)) {
    const quoted = `${head} -w ${quoteSecurityArg(item.secret)}\n`;
    if (fits(quoted)) return quoted;
  }
  return null;
}

/** Error carrying security's exit code only: its argv, stdout and stderr can
 *  all contain the secret (`security -i` echoes a bad command line). */
function securityError(code: number | string | null | undefined): Error & { code?: number | string } {
  const err = new Error(`security exited ${code ?? "abnormally"}`) as Error & { code?: number | string };
  if (code !== null && code !== undefined) err.code = code;
  return err;
}

function runSecurityStdin(line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("security", ["-i"], { stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", (e: NodeJS.ErrnoException) => reject(securityError(e.code)));
    child.on("close", (code) => (code === 0 ? resolve() : reject(securityError(code))));
    child.stdin.on("error", () => undefined); // a dead child reports through close
    child.stdin.end(line);
  });
}

/** Check the item and return the step that adds it, so a caller that deletes
 *  first (writeCredential) can refuse a bad item before touching anything.
 *  A secret too long for any `security -i` line goes on argv as before (the
 *  whole value, never a cut one); every other write keeps it off argv. */
export function prepareAddGenericPassword(item: GenericPasswordItem): () => Promise<void> {
  const line = addGenericPasswordLine(item);
  if (line !== null) return () => runSecurityStdin(line);
  return async () => {
    try {
      await execFileP("security", ["add-generic-password", "-U", "-s", item.service, "-a", item.account, "-w", item.secret]);
    } catch (e) {
      throw securityError((e as { code?: number | string }).code);
    }
  };
}

export async function addGenericPassword(item: GenericPasswordItem): Promise<void> {
  await prepareAddGenericPassword(item)();
}

/** Store an account's claude.ai password (macsub login --store-password). */
export async function storeAccountPassword(name: string, password: string, service = PASSWORD_SERVICE): Promise<void> {
  try {
    await addGenericPassword({ service, account: name, secret: password });
  } catch (e) {
    throw new Error(`storing the password in the Keychain failed (${e instanceof Error ? e.message : String(e)})`);
  }
}

/** The secret from `security find-generic-password -g`'s stderr line:
 *  `password: "<text>"`, or `password: 0x<HEX>  "<escaped>"` once it holds
 *  non-ASCII bytes, quotes or backslashes. (`-w` prints bare hex for
 *  non-ASCII only, which can't be told apart from a password like
 *  "cafe1234".) */
export function parseSecurityPasswordLine(stderr: string): string | undefined {
  const line = stderr.split("\n").find((l) => l.startsWith("password: "));
  if (line === undefined) return undefined;
  const v = line.slice("password: ".length);
  const hex = /^0x((?:[0-9A-Fa-f]{2})*)(?:\s|$)/.exec(v);
  if (hex) return Buffer.from(hex[1]!, "hex").toString("utf8");
  const plain = /^"(.*)"$/.exec(v);
  return plain ? plain[1] : undefined;
}

/** The password `macsub login --store-password` saved for an account. */
export async function readStoredPassword(name: string, service = PASSWORD_SERVICE): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  try {
    const { stderr } = await execFileP("security", ["find-generic-password", "-s", service, "-a", name, "-g"]);
    return parseSecurityPasswordLine(stderr)?.trim() || undefined;
  } catch {
    return undefined;
  }
}
