import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const DASH = String.fromCharCode(0x2014);

/** every tracked text file: the sources that build dist/, the docs npm ships
 *  (README, SPEC), package.json, the tests and the changelog */
function trackedTextFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" });
  return out.split("\0").filter((f) => /\.(ts|mts|js|mjs|json|md|ya?ml|sh|txt)$/.test(f));
}

test("no em dash (U+2014) in any tracked text file, shipped src and docs included", () => {
  const files = trackedTextFiles();
  assert.ok(files.includes("src/help.ts") && files.includes("README.md") && files.includes("package.json"), "scan sees the shipped files");
  const hits: string[] = [];
  for (const f of files) {
    readFileSync(join(ROOT, f), "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (line.includes(DASH)) hits.push(`${f}:${i + 1}`);
      });
  }
  assert.deepEqual(hits, [], `em dash found in ${hits.length} line(s)`);
});
