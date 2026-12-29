#!/usr/bin/env node
/** macsub - multi-auto-claude-sub CLI. Node ≥22, zero runtime deps.
 *
 *  Claude Code runs `statusline` often, so this entry imports nothing up front:
 *  that command loads only what it renders with, every other one loads main.ts. */

// awaited outside the handler below: a module that fails to load goes to stderr,
// never to stdout, which the status line shows
const run =
  process.argv[2] === "statusline"
    ? (await import("./statusline-command.js")).runStatusline
    : (await import("./main.js")).main;

run().then(
  (code) => process.exit(code),
  async (err) => {
    const [{ log }, { describeError }] = await Promise.all([import("./util/log.js"), import("./util/net.js")]);
    log.err(describeError(err));
    process.exit(1);
  },
);
