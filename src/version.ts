import { readFileSync } from "node:fs";

/**
 * The package version, read from package.json at runtime so it can never drift
 * from the published package. src/version.ts and dist/version.js both sit one
 * level below the package root, so the same relative URL works for both.
 */
export function packageVersion(): string {
  const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  return String((JSON.parse(raw) as { version?: unknown }).version ?? "unknown");
}
