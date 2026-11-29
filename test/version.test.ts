import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { packageVersion } from "../src/version.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

test("packageVersion matches package.json", () => {
  assert.equal(packageVersion(), pkg.version);
});

test("macsub --version / -v / version print the package version and exit 0", () => {
  for (const flag of ["--version", "-v", "version"]) {
    const out = execFileSync(process.execPath, ["--import", "tsx", "src/cli.ts", flag], { encoding: "utf8" });
    assert.equal(out.trim(), pkg.version, flag);
  }
});
