/** The usage cache file, read on its own so the status line needs no more. */
import { readFile } from "node:fs/promises";
import type { UsageSnapshot } from "./usage.js";

type Cache = Record<string, UsageSnapshot>;

export async function readUsageCache(file: string): Promise<Cache> {
  try {
    const obj: unknown = JSON.parse(await readFile(file, "utf8"));
    return typeof obj === "object" && obj !== null && !Array.isArray(obj) ? (obj as Cache) : {};
  } catch {
    return {};
  }
}
