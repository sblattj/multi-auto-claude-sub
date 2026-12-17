/** Text of `macsub --help` (its own module so tests can read it without running the CLI). */
export const HELP = `macsub - switch between multiple Claude Code subscription accounts, with auto-login on swap

Usage:
  macsub add <name> [--session-key <sk-ant-…>]   vault the CURRENT Claude Code login under <name>
  macsub ls                                      list vaulted accounts: token expiry + usage
  macsub usage [--json]                          weekly usage for every account, and which one
                                                 is best to use right now
  macsub current                                 show the active account + live login email
                                                  (warns when env vars override auth)
  macsub swap [name]     (alias: use)            switch accounts; with no name: the mode's pick
  macsub swap --best     (alias: best)           switch to the best account by usage (see below)
  macsub swap --toggle                           with exactly two accounts, switch to the other one
  macsub mode [toggle|best]                      show or set what a bare \`macsub swap\` does
                                                 (default toggle)
  macsub best --auto [--max-age 5m] [--timeout 4s] [--live approved|defer|always]
                                                 unattended best swap for a \`claude\` launcher:
                                                 silent unless it swaps, never opens a browser;
                                                 with other sessions running, follows --live
                                                 (default: the watcher's setting, else approved)
  macsub on-limit                                Claude Code StopFailure hook (rate_limit):
                                                 swap to the best account and notify
  macsub watch start [--every 10m] [--live approved|defer|always] [--min-dwell 30m]
                     [--leave-at 98] [--leave-via macsub|fleet] [--leave-hook /abs/path|none] [--dry-run]
                                                 start a background watcher (launchd agent) that moves
                                                 to the best account without waiting for a limit;
                                                 --leave-at: % of the week used at which an account is
                                                 left (91 to 100, default 98); --leave-via fleet: an
                                                 outside coordinator moves off a working account, macsub
                                                 only leaves one at its limit; --leave-hook: started as
                                                 <hook> <from> <to> <usedPct> when the fleet should move
  macsub watch stop                              stop it and remove the agent (the off switch;
                                                 MACSUB_WATCH=off also skips every run)
  macsub watch status [--lines 10] [--json]      is it on, its settings, its last decisions
  macsub watch run [--dry-run]                   one check now (what the agent runs)
  macsub statusline                              status-line segment from cached usage (no network)
  macsub rm <name>                               remove an account from the vault
  macsub rename <old> <new>                      rename a vaulted account
  macsub refresh [name]                          refresh tokens (L1) for account (default: active)
  macsub login <name> [--store-password] [--timeout 10m] [--force-browser] [--no-install]
                                                 force re-login: saved web session, then browser agent
                                                 (--force-browser: skip the saved session; fresh
                                                 cookie-less browser context, profile untouched)
                                                 (--no-install: save the new login in the vault only;
                                                 the live login and active account stay as they are)
                                                 (browser wait: --timeout, else $MACSUB_LOGIN_TIMEOUT,
                                                 else 3m; at least 10m once an email code is asked for)
  macsub kiro add|logout|ls|current|swap|rm     Kiro CLI accounts: vault and swap them the same way
                                                 (macsub kiro --help)
  macsub codex add|logout|ls|current|health|usage|swap|rm
                                                 Codex CLI (ChatGPT) accounts: vault, check, rank and
                                                 swap them (macsub codex --help)
  macsub --version                               print the installed macsub version
  macsub doctor                                  check config paths, keychain, locks, CDP browser port,
                                                  env overrides

Exit codes: 0 ok · 2 warnings only · 1 failure

Best account: weekly allowance is use-it-or-lose-it, so the pick is the usable account
whose week resets SOONEST. It is used up to the leave-at line (98% of the week used by
default, watch start --leave-at), then left before the limit, whatever its reset time.
E.g. A 97% used, resets in 10h vs B 0% used, resets in 7d → A until 98%, then B.
A 98% used, resets in 3d vs B 0% used, resets in 7d → B.
Otherwise a usable account is only left for one whose week resets 6h+ sooner. Either way the
other account needs 10%+ of its week left.
A week not started yet counts as 7d away.

Watcher and running sessions: a swap makes running Claude Code sessions stop at their next
request on "This session belongs to another account". So while any session runs, the
watcher waits (--live defer), or swaps only once every account's move to the target was
approved with "Continue, and don't ask again" in Claude Code (--live approved, the default),
or swaps anyway (--live always; leaving an account that is only nearly spent still needs the
approval). Log: ~/.macsub/auto.log

Auto-login ladder: valid token → refresh token → saved claude.ai web session (headless)
→ CDP browser agent in a background tab (needs a Chromium-based browser, named by
$CDP_BROWSER_APP, with --remote-debugging-port; see macsub doctor). Password autofill only when stored via: macsub login <name> --store-password`;
