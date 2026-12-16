/** macOS Keychain writes through the `security` tool. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

/** Keychain service of the passwords `macsub login --store-password` saves. */
export const PASSWORD_SERVICE = "macsub-password";

/** Store an account's claude.ai password (macsub login --store-password). */
export async function storeAccountPassword(name: string, password: string, service = PASSWORD_SERVICE): Promise<void> {
  await execFileP("security", ["add-generic-password", "-U", "-s", service, "-a", name, "-w", password]);
}
