# Changelog

## 0.8.2 - 2026-12-28

- **`macsub statusline` loads only what it renders with.** The entry file now
  imports nothing up front, so the status line no longer loads the sign-in,
  browser, mail and watcher code on every redraw: 11 of the package's modules
  instead of 41, and 11 to 16 MB less peak memory (two measurements on macOS,
  Node 24). The printed line is unchanged.

## 0.8.1 - 2026-12-17

- **A swap now says which live sessions it can't move** (fixes #57). A Claude
  Code session started with `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY` or
  `CLAUDE_CODE_OAUTH_TOKEN` in its environment signs in with that before the
  keychain, so no swap reaches it; 0.8.0 still logged a clean `swapped`. Now
  `swap` reads each live session's environment (variable names only) and lists
  such pids as not moved: a warning per pid, `notMoved` on the result, outcome
  `swapped-with-warnings`. `best --auto` and the watcher add "N live sessions
  not moved (env VAR): pids ..." to the `auto.log` line, `watch status --json`
  gains `pinnedSessions`, and `doctor` warns about them.

## 0.8.0 - 2026-12-17

- **The leave-at line moves to 98% and is configurable** (fixes #56). An account
  is now left once 98% of its week is used, whatever its reset time; 0.7.x left
  at 95% only when the reset was more than 24h away and otherwise ran into the
  limit. `macsub watch start --leave-at N` (91 to 100) sets it; `usage`, `best`,
  `best --auto`, the watcher and the status line all use it. `usage --json`
  shows it as `leaveAt`.
- **`--leave-via fleet`**: an outside coordinator (an agent fleet) moves
  sessions off an account that still works. The watcher and `best --auto` then
  log such moves as deferred; macsub still leaves an account at its limit.
  Optional `--leave-hook /abs/path` is started with `<from> <to> <usedPct>` when
  the line is reached (detached, 30s cap, never on a dry run).
- `macsub watch status --json` for tools that check the watcher's settings
  (`on`, `leaveVia`, `leaveAt`, ...); `watch status` and `watch start` print the
  leave-at line and who moves.

## 0.7.3 - 2026-12-16

- `macsub doctor` names the CDP browser from `$CDP_BROWSER_APP`
  (`CDP browser (Vivaldi) debug endpoint: ...`) instead of always saying
  Chrome, and its not-found hint says to start that browser. With the variable
  unset it says "CDP browser" (fixes #55).
- The login agent's no-endpoint message names the same browser and says whether
  `$CDP_BASE` was set but not answering, instead of always "CDP_BASE unset".
  The result's stage id stays `no-chrome` for callers that match on it.
- Help, README and SPEC describe any Chromium-based browser, not Chrome only.

## 0.7.2 - 2026-12-15

- A Keychain secret too long for one `security -i` line (about 3.9 KB) is now
  refused with a clear error instead of being passed on `security`'s command
  line, where `ps` would show it. The check runs before the old item is
  deleted, so the stored credential stays as it was (finishes #49).
- No em dashes left in the source, docs, tests or package description; a test
  now fails on any.

## 0.7.1 - 2026-12-15

- An automatic or on-limit swap that fails or throws now takes its `lastSwap`
  record back, like a manual swap does since 0.7.0, so a late limit hook still
  blames the account the last real swap left (finishes #51).

## 0.7.0 - 2026-12-15

Fixes from an audit of 0.6.1. Every fix has a test that failed on 0.6.1.

Accounts and the vault
- `add` and `rename` refuse a name whose file already holds another account
  (`work 1` and `work-1`, or `Work` and `work`), instead of overwriting it (fixes #21).
- Account names containing `.tmp` are listed again (fixes #22).
- `config.json` updates run under a lock, so two writers no longer drop each
  other's change, including two watch settings changed at once (fixes #23).
- `rm` of the active account clears the active pointer (fixes #26).
- `rename` moves the recorded limit, last swap and cached usage to the new name (fixes #39).

Swaps
- A placeholder active record no longer takes in another saved account's live
  login; that login is saved into the record it belongs to (fixes #24).
- Breaking a stale lock takes a guard and checks again, so two macsub processes
  can't both hold the lock (fixes #25).
- A gmail address in a Team or Enterprise org is not a personal account: swaps
  into or out of it keep Claude Code's account dialog. Two personal gmail
  accounts (Pro, Max or Free) are still pre-approved as in 0.6.1 (fixes #27).
- The account password and the credential JSON go to `security` on stdin, not
  on the command line where `ps` shows them, and a failed store no longer prints
  the password (fixes #49).
- A swap whose new tokens don't work exits 1, even when other warnings were
  printed (fixes #50).
- A failed manual swap puts back the previous last-swap record, so a late limit
  hook blames the right account (fixes #51).
- `best --auto` rejects a bad `--live` value instead of using the default (fixes #52).
- A live credential or stored password with non-ASCII text is read back correctly
  instead of failing or coming back as hex (fixes #53, #54).

Re-login
- Both claude.ai web-session requests time out after 30 s, and browser-login
  tokens are saved before the cookie check (fixes #28).
- A refresh that lost a race to another writer no longer reports the account as
  needing a browser login (fixes #29).
- Web-session and browser re-logins keep `subscriptionType`, `rateLimitTier` and
  the other stored fields (fixes #30).
- Refreshing the active account keeps the other keys in the live credential
  (fixes #31).
- A web-session re-login uses the account's own organization, not the first
  membership, and falls back to the browser login when the cookie has none
  (fixes #32).
- A web-session cookie marked stale stays marked through the browser login that
  follows (fixes #33).
- An OAuth error redirect ends the wait and is reported, instead of the
  `--timeout` tip (fixes #34).
- A sign-in-link tab on `about:blank` or the claude.ai login page no longer
  counts as signed in (fixes #35).
- When one Gmail inbox fails and the others have no mail, the failing inbox is
  named (fixes #36).

Watch and status line
- Concurrent status lines start one usage refresher, not several (fixes #37).
- A failed `watch start` leaves the watcher as it was before (fixes #38).
- `watch start --dry-run` shows the saved `--every` interval (fixes #40).
- `watch status` reports `MACSUB_WATCH=off` set in the installed agent (fixes #41).
- `watch status` shows only watcher lines, and `--lines 0` shows none (fixes #42).

Codex and Kiro
- A Codex swap between two names of the same account keeps the newest tokens
  instead of installing a spent copy (fixes #43).
- `macsub codex logout --discard-live` removes a live login that can't be saved
  (fixes #44).
- A Codex swap lists `codex app-server` processes (the Codex app, IDE extensions)
  apart, with advice to restart the app instead of `codex resume` (fixes #45).
- `macsub kiro add` while `whoami` fails keeps the saved email (fixes #46).
- `macsub kiro current` exits 2 when it can't confirm the live login (fixes #47).

Docs
- `macsub --help` lists `codex logout` and `kiro logout`, and the README says
  when the stored password is used (fixes #48).

## 0.6.1 - 2026-12-15

- A swap between two personal gmail accounts also covers Claude Code sessions that
  resume after it (fixes #20). Claude Code stops a session started under another
  account on "This session belongs to another account" unless that move is approved
  in its config. A swap to a personal gmail account (`gmail.com`, `googlemail.com`)
  now approves the move into it from every other vaulted gmail account
  (`approvedAccountMoves`, what "Continue, and don't ask again" stores), keeping
  every other key in the config. Work accounts and other pairs still get the dialog.
  If writing the approval fails, the swap still succeeds and says so in a warning.

## 0.6.0 - 2026-12-10

- New `macsub codex`: Codex CLI (ChatGPT sign-in) accounts, managed like Claude ones
  (#19). `add`, `ls`, `current`, `logout` and `rm` vault the logins under
  `~/.macsub/codex/`; `health` checks each saved login and refreshes saved, not-live
  ones that are due; `usage` shows the plan and the 5-hour and weekly limits;
  `swap [name|--best]` installs another account, and `--best` picks it with the same
  ranking rule as Claude accounts.
- A swap writes `auth.json` under Codex's own lock and only over the file it read,
  saves the outgoing login into its account first, and saves anything a running
  session writes back. The live login is never refreshed by macsub. Running `codex`
  sessions are listed so they can be restarted on the new account.

## 0.5.1 - 2026-12-10

- `macsub kiro` reads the email again for Identity Center logins (#18). `kiro-cli
  whoami --format json` prints a `Profile:` block after the JSON for them, so 0.5.0
  saved those accounts with no email, and a swap could not check whose login was live
  once Kiro had rotated its token. macsub now reads the first JSON object and skips
  the rest.
- Accounts 0.5.0 saved without an email get it the next time their unchanged login
  goes out in a swap, or when `macsub kiro current` runs while they are live. If Kiro
  already rotated the token, `macsub kiro add <name> --force` while it is live.

## 0.5.0 - 2026-12-09

- New `macsub kiro add|ls|current|swap|logout|rm` switches between Kiro CLI accounts (#17).
  `macsub kiro add work` saves the current `kiro-cli` login, and `macsub kiro swap work`
  puts it back. A swap rewrites only the login rows of Kiro's database and keeps chat
  history and settings. Before replacing the live login it saves the newest copy into
  its own account, and it stops with nothing changed if that login isn't saved under
  any name (`--discard-live` drops it). New `kiro-cli` sessions use the swapped account
  at once; running ones move at their next token refresh, which the swap prints, or
  on `kiro-cli chat --resume`. `macsub kiro logout` saves the live login and clears it
  on this machine only, so a second account can sign in without ending the first
  one's session. Needs Node 22.13 or newer.

## 0.4.0 - 2026-12-06

- macsub leaves a nearly spent account before its limit when the reset is days away
  (#16). With alpha 97% used and resetting in 3 days, 0.3.1 stayed until a request was
  refused, which stops running sessions. Now it moves once under 5% of the week is
  left, if the reset is more than 24 hours away and another account has at least 10%
  left. In the last 24 hours an account is still used up to its limit.
- The automatic checks make that early move only when no Claude Code session is
  running or the move is already approved in Claude Code, even with `--live always`.
  Otherwise they wait, and move at the limit as before.
- `macsub on-limit` doesn't make the early move on a temporary 429, as it doesn't check
  for other running sessions.

## 0.3.1 - 2026-12-06

- A missing weekly number no longer makes macsub leave the account in use (#15).
  With alpha in use and no weekly number in its usage reply, 0.3.0 moved to beta at
  98% used. Now only a real limit counts: the week at 100%, or a refused session.

## 0.3.0 - 2026-12-06

- An account is used up before macsub leaves it (#14). 0.2.0 picked the account
  whose week resets soonest but left it at under 5% of the week, so the rest could
  expire: A 97% used, resetting in 10h, lost to B 0% used, resetting in 165h. Now
  macsub stays on A until it is at a limit, then moves to B. Little left (under 10%
  of the week) only stops a move *to* an account while a better one is usable.
- The 5-hour window is gone from macsub, as Claude plans no longer have that limit:
  from the ranking, `usage`, `ls`, the swap summary and the status line, which now
  prints `7d alpha* 84% · beta 0%`.
- `macsub on-limit` counts the refusal itself, even when the usage numbers still
  show room. The account is blocked in `~/.macsub/limits.json` for an hour, or until
  its spent per-model limit resets, so the watcher doesn't move straight back.
  Temporary 429s are not counted. It also waits for a check that is already running,
  and uses the cached numbers when usage can't be read in time.
- README: the `on-limit` hook timeout is now 120 seconds, not 30. Change it in your
  settings too: a token refresh killed halfway can leave an account needing a login.
- If the best account needs a login, the automatic commands try the next one.
- The watcher's 30-minute wait between swaps no longer keeps the login on an
  account that is at its limit.
- README: what to expect when a session hits a limit. It does not carry on by
  itself after the swap.
- `macsub usage --json`: `rank.tier` is no longer `"low"` (such accounts are
  `"ready"`), `rank.tired` is gone, `usage.session` is no longer filled in,
  and an account with a recorded limit has `limitedUntil`.

## 0.2.0 - 2026-12-05

- The best account is now the usable one whose week resets soonest (#13). The
  old score (weekly % left ÷ hours to reset) preferred a fresh account over one
  whose leftover allowance was about to expire: A 84% used, resetting in 75.5h
  scored 0.21, B 0% used, resetting in 165.5h scored 0.60, so macsub picked B
  and A's 16% expired unused. Now A wins and B's week is still there after A
  resets. Usable still means not at a limit, 5%+ of the week left and a 5-hour
  window that isn't nearly spent; a week not started yet counts as 7 days away.
  The current account stays unless the other week resets 6h+ sooner (or the
  current one is down to under 10%).
- `macsub watch start|stop|status|run` (#13): a background watcher (a launchd
  agent) that checks usage every 10 minutes (`--every`) and moves to the best
  account without waiting for a limit. A swap makes running Claude Code sessions
  (2.1.x) stop on "This session belongs to another account", so while sessions run it
  waits unless every account's move to the pick was approved with "Continue,
  and don't ask again" (`--live approved`, the default; `--live defer` always
  waits, `--live always` swaps anyway). It also waits when it can't read the
  sessions folder, and after a swap for 30 minutes (`--min-dwell`). Off by
  default; `macsub watch stop` or `MACSUB_WATCH=off` turns it off. Decisions go
  to `~/.macsub/auto.log` as `watch kept|swapped|deferred|skipped`.
- `macsub best --auto` keeps the current account while other Claude Code
  sessions are running, unless the move is approved (same `--live` policy as the
  watcher), and no longer says running sessions keep their account after a swap;
  they ask whether to continue as the new one. The README section on
  automation explains what a swap does to running sessions.

## 0.1.16 - 2026-11-29

- `macsub swap` no longer files a login made outside macsub under the wrong
  name (#9). Before re-vaulting the outgoing account it checks the live
  `oauthAccount` (email, and organization uuid when both have one) against the
  active record. On a mismatch it saves the live login under the one vaulted
  record it does match, with a warning, or stops with
  `failed-live-account-mismatch` before changing anything and tells you to
  `macsub add` it. A vault copy with other tokens that expire later than the
  live ones (see `--no-install`) is kept.
- `macsub add <name>` merges into an existing record instead of replacing it
  (#10): the saved claude.ai web session, `lastRefreshedAt` and other fields
  survive. `--session-key` still replaces the web session. If the name held a
  different account, its web session is dropped (with a warning). With no live
  identity, the existing identity is kept rather than the `(unknown)`
  placeholder.
- `macsub login <name> --no-install` (#11): run the re-login ladder and save the
  result in the vault only. The live credential, the live `oauthAccount` and the
  active account stay as they are. The success message now says whether the
  login was installed.
- The browser login checks the account the token endpoint reports: tokens for a
  different account than `<name>` are not saved or installed (stage
  `needs-manual-login`, with a `--force-browser` hint).

## 0.1.15 - 2026-11-28

- `macsub login` finishes claude.ai's emailed sign-in step unattended. After
  the email submit claude.ai mails a sign-in link (no code) and shows "To
  continue, click the link sent to…" with a verification-code box; v0.1.14
  classified that as `otp-wait` and waited for a human. The agent now reads
  the newest matching claude.ai mail from your Gmail (read-only; token files
  from `MACSUB_GMAIL_TOKEN_FILE`, `APINJ_GMAIL_TOKEN_FILE`, or
  `~/.google_workspace_mcp/credentials`), opens its link in a background tab,
  and types the code that page shows into the login tab, then clicks "Verify
  email address". When the link page offers "Continue as" instead, it presses
  that and restarts the authorize page, now signed in.
- New stage `needs-manual`: no sign-in mail within 2 minutes, a link page that
  asks for a second factor or rejects the link, or one that shows nothing
  usable within 45s. The detail says which. Codes, links and mail bodies are
  never printed.
- Fixtures of today's code form and magic-link page guard the selectors.
- `macsub login <name> --force-browser`: skip the saved web session for this
  run (it is not marked stale) and run the browser agent in a fresh,
  cookie-less browser context (`Target.createBrowserContext`), disposed after
  the login. The browser profile's own claude.ai session is never used or
  changed, and the magic-link tab opens in the same context. If the browser
  can't make a context, the login stops instead of falling back to the profile.
- Error details from opening the link or typing the code never carry the
  link, its nonce or the code.
- With a mail reader configured, the agent waits up to 10s for the code box
  to render after "check your email" instead of telling you to enter the code
  by hand (and then never saying it reads the mail itself).

## 0.1.14 - 2026-11-28

- Fix `macsub login` sitting on claude.ai's email step until it timed out. The
  email went in, but the agent never clicked Continue: the submit button holds
  two labels, "Continue with email" and a hidden "Continue with SSO", and its
  `textContent` joins both, so the filter that skips Google/Apple/SSO buttons
  threw out the only real submit. The agent now matches on the button's shown
  text. A fixture of today's login form guards it.
- The login now gives up after 60s on a field it already filled, with stage
  `stuck` and the reason the submit missed (for example "no submit button
  found"), instead of waiting out the whole timeout (12 minutes in one run).

## 0.1.13 - 2026-11-28

- Fix `macsub login` hanging in Vivaldi at `Emulation.setFocusEmulationEnabled`.
  Vivaldi wedges a tab that anything attaches to in its first milliseconds, and
  the old code connected to the tab straight after `/json/new`. The login tab
  now opens with `Target.createTarget` (in the background), waits for the tab's
  first `Target.targetInfoChanged` (up to 2s), then attaches a flat session, the
  way cdp-toolkit's `createSettledTarget` does. The tab closes with
  `Target.closeTarget`, falling back to `/json/close`.
- The port change in this release (the docs' default CDP port 9333 -> 9222) does
  not explain the hang: it changed only SPEC.md, the code already probed 9222
  first, and the old tab-opening code hung on 9222 too.
- Fix the email fill on Vivaldi: `Input.insertText` changes nothing on a tab that
  never had a trusted click, so when the trusted insert does not land the agent
  now commits it in-page with `execCommand('insertText')`.
- `macsub --version` (also `-v`, `version`) prints the installed version.

## 0.1.12 - 2026-10-23

- A successful browser login now saves the claude.ai session cookie
  automatically (after checking it belongs to the account's email), so the next
  re-login can use the headless web-session path. `macsub add --session-key`
  still works.

## 0.1.11 - 2026-10-14

- Releases now publish to npm from GitHub Actions over npm trusted publishing
  (OIDC), with a provenance attestation. No code changes; this version exists
  to prove the new publish path.

## 0.1.10 - 2026-10-08

- `macsub login <name> --timeout <duration>` sets how long the browser agent
  waits (default 3m). `MACSUB_LOGIN_TIMEOUT` sets it for every browser login,
  swaps included. A bad flag is rejected; a bad env value is warned about and
  ignored.
- When claude.ai asks for an emailed one-time code, the agent now waits at
  least 10 minutes from that point instead of timing out at the original
  3-minute deadline.
- A login that times out now suggests `--timeout`.

## 0.1.9 - 2026-10-08

- Fix browser auto-login stalling on a blank tab. The login agent opened its
  tab with `/json/new?url=<encoded>`, but Chrome reads the whole query string
  as the URL, so the tab stayed on `about:blank` and `macsub login` timed out
  after 180s with `last page state: unknown at blank`. The tab now opens at
  the authorize URL. A live CDP regression test covers it.

## 0.1.8 - 2026-09-29

- Warn about environment credential overrides in `current` and `doctor`.
  Claude Code authenticates with env vars (`ANTHROPIC_AUTH_TOKEN` >
  `ANTHROPIC_API_KEY` > apiKeyHelper > `CLAUDE_CODE_OAUTH_TOKEN` > … >
  keychain) before the keychain subscription login, so a shell exporting any of
  `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` or
  `ANTHROPIC_BASE_URL` made `claude` silently bill a different account while
  `macsub current` reported the vault account as live. `current` now prints a
  warning block naming each set var, and `doctor` gains an env-override check
  that exits 2 (warnings only) when any is set.
