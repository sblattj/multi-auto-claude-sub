/** Small decisions of the CLI, kept pure so tests can reach them (cli.ts runs
 *  main() as soon as it is imported). */

/** Exit code of `macsub swap` once the swap itself went through:
 *  0 ok · 2 warnings only · 1 failure (HELP "Exit codes"). New tokens that
 *  don't work are a failure, whatever else was warned about. */
export function swapExitCode(healthy: boolean, warningCount: number): 0 | 1 | 2 {
  if (!healthy) return 1;
  return warningCount > 0 ? 2 : 0;
}
