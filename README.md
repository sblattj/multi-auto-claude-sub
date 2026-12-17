# multi-auto-claude-sub (`macsub`) - Claude Code account switcher with auto-login

**Switch between multiple Claude Code subscription accounts** - and when a saved
account's tokens have expired, `macsub` **logs back in for you**: first headlessly
from a saved claude.ai web session, then by driving your browser in a background
tab using CDP focus emulation (no window stealing, no manual clicking).

```sh
npm install -g multi-auto-claude-sub

macsub add personal        # vault the account you're logged into right now
# …log into your other account with `claude auth login`, then:
macsub add work
macsub swap work           # switch Claude Code accounts; auto-heals expired tokens
macsub swap                # two accounts vaulted? bare swap toggles to the other one
macsub ls                  # every account: token expiry plus weekly usage
macsub usage               # usage bars for every account, and which one to use now
macsub best                # swap to the usable account whose week resets soonest
macsub watch start         # keep moving to the best account in the background
```

`macsub` is for people juggling **multiple Claude accounts** - a personal Pro and a
work Max, a team plan and a solo plan - and want a **claude code account switcher**
that does the whole job: vault, **swap Claude subscription accounts** without
re-login, refresh tokens, and re-login automatically when refresh dies.

## Why this one

| | claude-swap / cswap | cc-switch | caam | **macsub** |
|---|---|---|---|---|
| Vault + swap subscription accounts | ✓ | ✓ (desktop) | ✓ | ✓ |
| Token refresh (keeps vault fresh) | ✓ | ✗ | ✗ | ✓ (CAS-safe) |
| Headless re-login from saved web session | ✗ | ✗ | ✗ | ✓ |
| **Auto-login on swap via browser agent** | ✗ | ✗ | partial¹ | ✓ |
| Background-tab OAuth (focus emulation) | ✗ | ✗ | ✗ | ✓ |

¹ caam can click through an already-logged-in browser; nobody else combines vault
swap + automatic re-login when tokens die.

## How it works

- **Vault** (`~/.macsub/accounts/`, 0600): each account stores its OAuth
  credential blob (macOS Keychain / `~/.claude/.credentials.json`) and identity
  (`oauthAccount` in `~/.claude.json`).
- **Swap**: takes Claude Code's own file locks, re-vaults the outgoing account
  (Claude Code rotates tokens in place - the live copy is the truth), installs the
  target's credentials + identity, never touches your other settings. If you
  logged Claude Code in to another account outside macsub, the swap saves that
  login under the vaulted account it belongs to, or stops and asks you to
  `macsub add` it; it never files it under the wrong name.
- **Auto-login ladder**, run on every swap:
  1. valid access token → done
  2. refresh token alive → refresh (CAS re-vault; refresh tokens are one-time-use).
     A swap refreshes the target *before* installing it, so running sessions never
     see an expired token. For the live account the refresh runs under Claude
     Code's own refresh lock, and a token a running session already refreshed is
     adopted instead of spent twice
  3. saved claude.ai `sessionKey` cookie → fully headless re-login, no browser
  4. **browser agent**: opens its own tab on the claude.ai OAuth page (the same
     subscription login `claude auth login` uses), emulates page focus (CDP
     `Emulation.setFocusEmulationEnabled`) so a **background tab** can click the
     focus-gated Authorize button, fills your email and submits the email form
     (never a Google/Apple/SSO button), optionally your password (only if you
     stored it in the Keychain), and captures the `localhost` callback, then
     installs the fresh tokens. If the browser is signed into a different
     claude.ai account, claude.ai emails you a login link: open it and the agent
     finishes the rest
  5. everything failed → prints why each step failed (refresh error, the page the
     agent stalled on) and the two manual commands

## Is using multiple Claude accounts allowed?

Short answer: running **multiple accounts** is against Anthropic's consumer ToS in
some situations (shared/duplicate accounts); separate accounts for separate
payers (you + your employer) is the normal case people switch for. This tool
switches between accounts *you already legitimately hold* - it does not bypass
rate limits, share one subscription, or pool accounts. See Anthropic's Usage
Policy for your situation. (`macsub` deliberately does **not** rotate accounts
mid-session to dodge limits - one active account at a time, like a human
switching.)

## Commands

```
macsub add <name> [--session-key <sk-ant-…>]   vault the current login (an existing record keeps its web session)
macsub ls | rm <name> | rename <old> <new>      rename also moves the recorded limit and cached usage;
                                                rm of the active account clears it
macsub current                                  active account + live login email
                                                (warns when env vars override auth)
macsub usage [--json]                          weekly usage per account, and the best pick
macsub swap [name] [--best | --toggle]         (alias: use; `macsub best` = swap --best)
macsub mode [toggle|best]                      what a bare `macsub swap` does (default toggle)
macsub best --auto [--max-age 5m] [--timeout 4s]  unattended best swap (for a `claude` launcher)
macsub on-limit                                Claude Code StopFailure hook: swap to the best account, notify
macsub watch start [--every 10m] [--live approved|defer|always] [--min-dwell 30m] [--dry-run]
                                               background watcher (launchd agent): move to the best account
macsub watch stop | status [--lines 10] | run [--dry-run]
macsub statusline                              status-line segment: every account's week from the cache
macsub refresh [name]
macsub login <name> [--store-password] [--timeout 10m] [--force-browser] [--no-install]  force the re-login ladder
macsub doctor                                  paths, keychain, locks, CDP browser port, env overrides
macsub kiro add <name> [--force] | ls | current | logout | rm <name>
                                               Kiro CLI accounts (see "Kiro CLI accounts")
macsub kiro swap [name] [--discard-live]       (alias: use) install another Kiro account; bare = toggle of two
macsub codex add <name> [--force] | ls | current | health [name...] | usage [--json] | logout | rm <name>
                                               Codex CLI (ChatGPT) accounts (see "Codex CLI accounts")
macsub codex swap [name] [--best] [--discard-live]
                                               (alias: use) install another Codex account; bare = toggle of two
```

## Login timeout

The browser agent waits 3 minutes for the login to finish. Once claude.ai asks
for an emailed one-time code it waits at least 10 minutes from that point, since
you have to go fetch the code. To change the base wait:

```sh
macsub login work --timeout 10m        # one run
export MACSUB_LOGIN_TIMEOUT=10m        # every browser login, including swaps
```

## Emailed sign-in links

claude.ai often answers the email step with a sign-in link by mail instead of a
password page. macsub can finish that by itself: it reads your Gmail (read-only),
opens the newest claude.ai link for that account in a background tab, and types
the code that page shows into the login tab (or presses "Continue as" when the
page offers it). It finds Google OAuth token files (the "authorized user" JSON
that google_workspace_mcp writes) here, first match wins:

```sh
export MACSUB_GMAIL_TOKEN_FILE=/path/one.json:/path/two.json   # one file per inbox
# else $APINJ_GMAIL_TOKEN_FILE, else ~/.google_workspace_mcp/credentials/<address>.json
```

If no sign-in mail arrives within 2 minutes the login stops with stage
`needs-manual` and says so.

To log in fresh without touching the browser's own claude.ai session (say it is
signed in as another account), skip the saved web session and use a throwaway,
cookie-less browser context for this one run:

```sh
macsub login work --force-browser
```

To refresh an account's vaulted login without touching the live one (other
sessions keep running on it), add `--no-install`: the new login is saved in the
vault only, and the active account stays as it is.

```sh
macsub login work --no-install
``` Without token files, macsub waits for you to enter
the code in the browser window.

## Environment overrides

Claude Code authenticates with environment variables before it ever reads the
keychain subscription login (`ANTHROPIC_AUTH_TOKEN` > `ANTHROPIC_API_KEY` >
apiKeyHelper > `CLAUDE_CODE_OAUTH_TOKEN` > … > keychain). A shell that exports
any of `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`
or `ANTHROPIC_BASE_URL` silently defeats the vault: `claude` bills a different
(say, spend-limited) account while the vaulted one still looks active. When any
of them is set and non-empty, `macsub current` prints a warning block and
`macsub doctor` fails its env-override check (exit code 2, warnings only).
`env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN claude`
runs Claude Code on the vault account.

The same goes for sessions that are already running: one started with any of
those credential variables keeps that account until it restarts, whatever
macsub swaps. `macsub swap`, `best --auto` and the watcher check every live
session's environment and name each such pid as **not moved** (in the warning,
in `auto.log`, and as `pinnedSessions` in `macsub watch status --json`);
`macsub doctor` lists them too. Only variable names are read out, never values.

## Usage and the best account

`macsub usage` reads the same numbers as Claude Code's `/usage` screen for every
vaulted account (weekly window, per-model weekly limits, extra-usage spend) and
marks the best one to use right now. `macsub ls` shows the same weekly
percentage; readings marked `*` come from the last cached snapshot
(`~/.macsub/usage.json`) because the account's access token had expired.

Weekly allowance is use-it-or-lose-it, so **best** is the usable account whose
week resets **soonest**. macsub uses it up to the **leave-at** line, 98% of the
week used by default (`macsub watch start --leave-at 91..100`), then leaves it,
whatever its reset time, if another account has at least 10% left, so running
sessions move before they hit the limit instead of stopping at it.
A week that hasn't started yet counts as 7 days away.

Worked example (made-up accounts, alpha is the current one):

| alpha | beta | pick |
|---|---|---|
| 84% of the week used, resets in 3d | 0%, resets in 6d 21h | **alpha**: its 16% is gone in 3 days if unused |
| 97% used, resets in 10h | 0%, resets in 6d 21h | **alpha**: under the 98% line, still worth using up |
| 98% used, resets in 10h | 0%, resets in 6d 21h | **beta**: moving now is smoother than stopping at the limit |
| 98% used, resets in 3d | 92% used, resets in 6d 21h | **alpha**: beta has too little left to be worth a swap |
| 100% of the week used | 0%, resets in 6d 21h | **beta** |

(Claude plans no longer have a 5-hour limit, so macsub doesn't look at one.)

A swap interrupts running sessions, so macsub doesn't swap for little:

- A usable account is only left for one whose week resets more than 6 hours sooner,
  or when it is nearly spent as described above.
- The automatic checks leave a nearly spent account early only when no Claude Code
  session is running or the move is already approved (see below), even with
  `--live always`. Otherwise they wait, and move at the limit.
- It doesn't move *to* an account with under 10% of its week left while a better
  one is usable. So it doesn't go back to an account it left early, unless the others
  are at their limit or that account's new week has started.
- If the current account's weekly number is missing, macsub stays on it. Only a real
  limit (100% of the week, or a refused session) counts as one.
- If every account is at a limit, the one that frees up first wins.

`macsub best` swaps to the pick; `macsub mode best` makes a bare `macsub swap` do
the same. In the default `toggle` mode a bare `macsub swap` just goes to the other
account and ignores usage.

## Staying on the best account automatically

**What a swap does to running sessions** (Claude Code 2.1.x, read from its code).
Claude Code remembers the account each session started as and re-reads the stored login when it changes. After a swap, a
running session stops at its next request on "This session belongs to another
account" and waits for you to pick Exit, Copy to the new account and continue, or
Continue, and don't ask again. That last choice stores the move (from account >
to account) under `approvedAccountMoves` in Claude Code's config, and that pair
doesn't ask again. The same check runs when you resume a session later.

Between personal gmail accounts (`gmail.com`, `googlemail.com` on a Pro, Max or Free plan) macsub approves the
move itself: a swap to one of them stores the move into it from every other vaulted
gmail account, so sessions started under those accounts go on under the new one,
running or resumed later, with no dialog (#20). Any other pair, a work account or a
gmail address in a Team or Enterprise org for example, still asks.

So a swap is safe when no other session is running, or when
every move it makes was approved that way. Both `best --auto` and the watcher
below check this before swapping (`--live`); `on-limit` swaps regardless, since
the session that hit the limit has stopped anyway. `--live approved` relies on
Claude Code keeping this behavior.

**Before each new session.** `macsub best --auto` is built for a launcher: it
never opens a browser or prompts, keeps the current account without a request
when the cached usage (at most `--max-age` old, default 5m) still ranks it best,
gives up after `--timeout` (default 4s) instead of delaying the launch, keeps the
current account while other sessions are running unless the move is approved
(`--live`, default: the watcher's setting, else `approved`), and exits 0 whatever
happens once its flags parse (a bad `--live`, `--max-age` or `--timeout` exits 1). It prints one line only when it swaps. A zsh/bash wrapper:

```sh
# >>> macsub auto-best >>>
claude() {
  case "${1-}" in
    agents|attach|auth|auto-mode|doctor|gateway|import|install|logs|mcp|plugin|plugins|project|rm|\
    setup-token|stop|kill|ultrareview|update|upgrade|-v|--version|-h|--help) ;;
    *) if [ "${MACSUB_AUTO:-1}" != 0 ] && command -v macsub >/dev/null 2>&1; then macsub best --auto; fi ;;
  esac
  command claude "$@"
}
# <<< macsub auto-best <<<
```

`MACSUB_AUTO=0 claude` skips it once.

**When a session hits a limit.** Claude Code runs `StopFailure` hooks when a turn
ends on an API error; `macsub on-limit` reads the hook payload, acts only on
`rate_limit`, swaps to the best account and posts a desktop notification (macOS)
saying where it went and to resume with `claude --continue`. An account can still
reach its limit (when an early move had to wait, or a fleet left it too late), so set
this hook up if you use any of the automation here. A temporary 429 on an account
that is only nearly spent doesn't make it move. In `~/.claude/settings.json`:

```json
{
  "hooks": {
    "StopFailure": [
      { "matcher": "rate_limit", "hooks": [{ "type": "command", "command": "macsub on-limit", "timeout": 120 }] }
    ]
  }
}
```

Keep the timeout at 120 (older versions of this page said 30): `on-limit` normally
takes seconds, but one token refresh on a bad network can take 30, and a refresh that
is killed halfway can leave that account needing a new login.

Hooks run without your shell's PATH setup, so use an absolute path to `macsub`
(or a small script that sets PATH) if it lives under a Node version manager.
Several sessions limited at once make one swap and one notification.

The refusal itself counts, even if the usage numbers still show 99%: macsub notes
it in `~/.macsub/limits.json` and treats that account as blocked for an hour (or
until the per-model limit resets, if that was the one spent), so the watcher
doesn't move straight back. After that the usage numbers decide again. A temporary
"API Error" 429 or a model under high load isn't a spent account and isn't noted.
If usage can't be read in time, `on-limit` decides from the cached numbers, and if
the best account needs a login it tries the next one.

**The session that hit the limit does not carry on by itself.** macsub changes the
login; it can't type into your session. Tested on Claude Code 2.1.337 against a fake
API, with Claude Code's own `autoContinueAtUsageLimit` setting off: after the limit
cleared, the stopped session sent nothing more in the 75 to 90 seconds watched, and
a `/goal` was paused. Turning that setting on should not help after a swap: in Claude
Code's code, the wait for the reset is cancelled when the login changes (read, not
tested). So expect this:

1. The turn stops at the limit, possibly halfway through a task.
2. Claude Code may show a "What do you want to do?" dialog. Close it first: text
   typed into it is lost.
3. Send `continue`, or exit and run `claude --continue`. If it asks about the
   session belonging to another account, pick one of the continue options.

Unattended sessions stay stopped until you or a tool of yours does that.

**Status line.** `macsub statusline` prints `7d alpha* 84% · beta 0%`, the
week used per account (`*` = active, `→ beta` when another account is
the better pick). It reads only the cache, so it is fast and offline; when the
cache is older than 10 minutes it starts one detached `macsub usage
--refresh-cache` (at most once per 10 minutes across all sessions). Add its
output to your status line script, or use it as the whole status line:

```json
{ "statusLine": { "type": "command", "command": "macsub statusline" } }
```

**In the background: `macsub watch`.** `macsub watch start` installs a launchd
agent (`~/Library/LaunchAgents/io.github.sblattj.macsub.watch.plist`) that runs
`macsub watch run` every 10 minutes (`--every`, at least 2m) and moves to the best
account: to one whose week now resets sooner, off one at the leave-at line (98% of
the week used by default, `--leave-at`), or off one that is at its limit.
While Claude Code sessions are running
(`~/.claude/sessions/<pid>.json` with a live pid) it follows `--live`:

| `--live` | sessions running | what the watcher does |
|---|---|---|
| `approved` (default) | yes | swaps only when every other account's move to the pick was already approved with "Continue, and don't ask again"; otherwise waits |
| `defer` | yes | waits until no session is running |
| `always` | yes | swaps; running sessions ask. To leave an account that is only nearly spent, it acts like `approved` |
| any | no | swaps |

It also waits if it can't read the sessions folder, and after a swap it makes no
other swap for 30 minutes (`--min-dwell`), unless the current account is at a
limit and the pick isn't. Each run reads usage for at most 8s,
never opens a browser, and only refreshes the target's token (never a login).

**Letting a fleet move the sessions: `--leave-via fleet`.** A tool that runs many
Claude Code sessions together (an agent fleet) may want to move them off an
account itself, in order, at the leave-at line. `macsub watch start --leave-via
fleet` makes the watcher and `macsub best --auto` stand back: they never move off
an account that still works and log the move as `deferred ... (leave-via fleet)`.
macsub still leaves an account that is at its limit (its sessions already
stopped), and `macsub swap <name>` works as always, so the fleet swaps by name.
`--leave-hook /abs/path` (optional, `none` clears it) starts
`<hook> <from> <to> <usedPct>` (also as `MACSUB_LEAVE_FROM`, `MACSUB_LEAVE_TO`,
`MACSUB_LEAVE_PCT`) each run while the current account is past the line, detached
and killed after 30s; a failure is only logged. A dry run never starts it.
`macsub watch status --json` prints the settings for such a tool to check:
`on`, `leaveVia`, `leaveAt`, `leaveHook`, `live`, `everyMs`, `pinnedSessions`
(live sessions no swap can move) and the rest.

```sh
macsub watch start --dry-run   # print the agent it would install, change nothing
macsub watch start             # on; run it again to change --every / --live / --min-dwell
macsub watch status            # on/off, settings, the last decisions
tail -f ~/.macsub/auto.log     # every decision: "... watch deferred B->A A is best (...) but waiting: ..."
macsub watch stop              # off: unloads and removes the agent
```

`MACSUB_WATCH=off` set when you run `macsub watch start` is copied into the agent
and skips every run; `macsub watch status` then shows `watch: off (MACSUB_WATCH=off)`. The agent
runs the `node` and `cli.js` it was started with, so after moving macsub to a
new Node install run `macsub watch start` again. The watcher doesn't replace the
on-limit hook: without the hook, a spent account is only noticed at the next check.

Every automatic decision is logged to `~/.macsub/auto.log`.

## Kiro CLI accounts

`macsub kiro` switches between Kiro CLI logins the same way `macsub` switches
Claude Code logins:

```sh
kiro-cli login                 # sign in to the first account
macsub kiro add work
macsub kiro logout             # clears the login on this machine only (see below)
kiro-cli login                 # sign in to the second account
macsub kiro add personal
macsub kiro ls                 # * marks the active account
macsub kiro swap work          # or a bare `macsub kiro swap` to toggle between two
macsub kiro current            # active account + who kiro-cli says is logged in
```

Use `macsub kiro logout`, not `kiro-cli logout`, between the two sign-ins:
`kiro-cli logout` may also end the session with the server, which would leave the
copy macsub just saved unusable. `macsub kiro logout` saves the live login (with its
newest token), then deletes it from Kiro's database only.

Where Kiro keeps its login (observed on kiro-cli 3.8.2 and 3.10.0 by reading its
database and the key names in its binary; Kiro doesn't document it):

- One SQLite file: `~/Library/Application Support/kiro-cli/data.sqlite3` on macOS.
  Setting `HOME` moves it; `KIRO_HOME` and `KIRO_DATA_DIR` do not. On Linux macsub
  looks in `$XDG_DATA_HOME/kiro-cli/` (else `~/.local/share/kiro-cli/`); that path
  is not verified yet. `MACSUB_KIRO_DB` overrides it.
- The login is the `kirocli:social:*`, `kirocli:odic:*` and `kirocli:external-idp:*`
  rows of the `auth_kv` table (access token, refresh token, expiry, provider), plus
  four rows of the `state` table: `api.codewhisperer.profile`,
  `auth.idc.start-url`, `auth.idc.region` (IAM Identity Center sign-ins) and
  `api.selectedCustomization`.

A swap rewrites only those rows, in one SQLite transaction. Chat history, settings
and every other row stay as they are. Before it replaces the live login, macsub
saves it back into the account it belongs to (Kiro refreshes tokens in place, so
the live copy is the newest one). It works out which account that is by comparing
the rows, and if they changed, by asking `kiro-cli whoami`. A login made outside
macsub stops the swap with nothing changed; save it with `macsub kiro add <name>`,
or pass `--discard-live` to drop it. The write only goes ahead if the rows are still
the ones macsub read, so a token Kiro refreshes in the meantime is saved, not lost.
About 1.5 seconds after the write macsub looks again. Each row that changed since
its write goes to the account whose session wrote it: a token the old session wrote
back is laid over the old account's saved copy and the swap is redone, and a refresh
by the new account's own session is kept. When both accounts sign in the same way,
`kiro-cli whoami` decides. `macsub kiro logout` does the same check after clearing.

Running sessions: new `kiro-cli` sessions use the swapped account at once. A
running `kiro-cli chat` keeps its current access token in memory and re-reads the
login from the database when it next refreshes, a few minutes before that token
expires (Kiro access tokens last about an hour). This was observed, not documented
by Kiro. `macsub kiro swap` prints the running sessions' pids and the time they
move over. To move one now, quit it and run `kiro-cli chat --resume`. If
`macsub kiro current` ever shows a login that isn't the active account, a session
switched it back; swap again. If a session keeps writing its login back, the swap
stops with an error after saving every copy; quit the running sessions and run the
`macsub kiro swap <name> --discard-live` it suggests.

Notes:

- Needs Node 22.13 or newer (`node:sqlite`). The Claude commands don't need it.
- Account names are letters, digits, `-` and `_`. `macsub kiro add` on an existing
  name refreshes it when `kiro-cli whoami` shows the same account, and refuses a
  different or unconfirmed account unless you pass `--force`.
- macsub runs `kiro-cli whoami` with `KIRO_API_KEY` removed and never passes a token
  on a command line. It reads the JSON that `whoami --format json` prints and skips
  the `Profile:` block kiro-cli adds after it for Identity Center logins.
- Accounts saved with 0.5.0 from an Identity Center login have no email (`?` in
  `macsub kiro ls`). 0.5.1 fills it in the next time that account's unchanged login
  goes out in a swap, or when `macsub kiro current` runs while it is live. If Kiro
  has already rotated its token, run `macsub kiro add <name> --force` while it is
  the live login. If `macsub kiro current` can't confirm an account saved without
  an email, it warns and exits 2; run `macsub kiro add <name> --force` while that
  account is live. Vault files are 0600 under `~/.macsub/kiro/`.
  `MACSUB_KIRO_CLI` points at another `kiro-cli` binary. With `MACSUB_KIRO_DB` set,
  that binary must read the same database, since macsub asks it who is logged in.
- The Kiro IDE keeps its own login (`~/.aws/sso/cache/kiro-auth-token.json`);
  `macsub kiro` doesn't touch it.

## Codex CLI accounts

`macsub codex` switches between Codex CLI logins (ChatGPT sign-in) the same way
`macsub` switches Claude accounts, and ranks them by usage the same way too:

```sh
codex login                     # sign in to the first account
macsub codex add work
macsub codex logout             # removes the login on this machine only (see below)
codex login                     # sign in to the second account
macsub codex add personal
macsub codex ls                 # * marks the active account
macsub codex health             # does every saved login still work?
macsub codex usage              # plan, 5-hour and weekly limits per account
macsub codex swap work          # or a bare `macsub codex swap` to toggle between two
macsub codex swap --best        # the account the Claude ranking rule would pick
macsub codex current            # active account + whose login Codex holds
```

Always run `macsub codex logout` before `codex login`. Both `codex logout` and
`codex login` revoke the live login with the server first (`codex login` does it
to clear the old login before signing in), which would leave the copy macsub just
saved unusable. `macsub codex logout` saves the live login into its account, then
only deletes `auth.json`, so `codex login` finds nothing to revoke. If the live
login can't be saved (an API key, or an account not added), `macsub codex logout
--discard-live` removes it without saving.

Where Codex keeps its login (read from the openai/codex source):

- `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`), mode 0600: `auth_mode`,
  `tokens` (`id_token`, `access_token`, `refresh_token`, `account_id`) and
  `last_refresh`. macsub saves the whole file as is, unknown keys included.
- Who a login belongs to comes from its own `id_token`: the email and the ChatGPT
  account id. macsub reads them locally; nothing is sent anywhere to find out.
- Only file storage is supported. With `cli_auth_credentials_store` set to
  `keyring`, `auto` or `ephemeral` in `config.toml`, every `macsub codex` command
  that touches the login stops with a message saying so.

How a swap stays safe: Codex rotates its refresh token on every refresh and refuses
an old one, so the newest copy of each login has to be kept. macsub writes
`auth.json` under Codex's own lock (`auth.json.lock`) and only over the exact file it
read. It first saves the outgoing login into the account it belongs to, then
installs the new one. It looks again 1.5 seconds later and saves anything a running
session wrote back. A login made outside macsub stops the swap with nothing changed;
save it with `macsub codex add <name>` first, or drop it with `--discard-live`.

Refreshing: macsub never refreshes the live login; that one belongs to Codex.
`macsub codex health` (and `usage`, and `swap --best`) refresh a saved, not-live
login when its access token is within 5 minutes of expiry, using the same request
Codex makes, and save the new tokens. A refused refresh shows `needs-login`: run
`macsub codex logout`, `codex login` as that account, then `macsub codex add <name>`.

Running sessions: new `codex` sessions use the swapped account at once. A running
`codex` keeps its tokens in memory and refuses a login for a different account when
it next reads `auth.json`, so `macsub codex swap` prints the running sessions' pids;
quit them and `codex resume` to move them over. The Codex desktop app and IDE
extension run `codex app-server`; swap lists those pids separately: restart the app
or extension to move them over.

Notes:

- Account names are letters, digits, `-` and `_`. `macsub codex add` on an existing
  name refreshes it when the live login is the same account, and refuses a
  different one unless you pass `--force`.
- `macsub codex usage` reads the same limits Codex's `/status` shows
  (`chatgpt.com/backend-api/wham/usage`). `--json` prints them for scripts.
- Vault files are 0600 under `~/.macsub/codex/`, apart from the Claude vault.
  `MACSUB_CODEX_HOME` points macsub at another Codex home without changing
  `CODEX_HOME` for Codex itself.
- Tokens never go on a command line or into logs.

## Corporate proxies (Zscaler, Netskope)

TLS-inspecting proxies re-sign HTTPS with a root certificate that only the OS
trusts, which makes Node's built-in fetch fail with `fetch failed` /
`UNABLE_TO_GET_ISSUER_CERT_LOCALLY`. On Node ≥22.19 or ≥24.5, `macsub` adds the
OS certificate store (macOS Keychain, Windows store) to Node's roots at startup;
`macsub doctor` reports it and probes both endpoints. On older Node, run with
`NODE_OPTIONS=--use-system-ca`. `MACSUB_SYSTEM_CA=0` turns the behavior off.

## Browser agent setup

The login agent attaches to the DevTools endpoint of a Chromium-based browser
(Chrome, Vivaldi, Helium, Brave, Edge) - it never launches a browser itself.
Name the app in `$CDP_BROWSER_APP` so `macsub doctor` and the agent's messages
say which browser they mean:

```sh
export CDP_BROWSER_APP=Vivaldi
# fully quit it, then:
open -a "$CDP_BROWSER_APP" --args --remote-debugging-port=9222
macsub doctor      # should print: CDP browser (Vivaldi) debug endpoint: http://127.0.0.1:9222
```

With `$CDP_BROWSER_APP` unset the line reads `CDP browser debug endpoint: ...`.

Any port works (`$CDP_BASE` overrides; common ports are probed). The agent only
drives a tab it created itself and always closes it and disables focus emulation
when done.

### Web session capture (enables headless re-login, ladder step 3)

While logged into claude.ai in your browser: DevTools → Application → Cookies →
copy the `sessionKey` value (starts with `sk-ant-`), then:

```sh
macsub add work --session-key sk-ant-…
```

A successful browser login (ladder step 4) now saves this cookie for you: macsub
reads the `sessionKey` over CDP, checks it belongs to the account's email, and
stores it, so the next re-login can stay headless. The manual `--session-key`
path above still works.

(Stored in the vault file, mode 0600; never printed. When claude.ai rejects it as
stale, macsub marks it and falls through to the browser agent.)

### Password autofill (optional)

```sh
macsub login work --store-password   # prompts once, stores in macOS Keychain
```

macOS only; passwords never live in vault files. Only `macsub login` reads the
stored password, and only the browser agent in its ladder types it. Swaps, `best
--auto`, the watcher and `on-limit` never use it.

## Security

- vault files 0600, keychain where available; tokens are redacted from all output
- passwords and credential JSON go to `security` on stdin, never argv (one too
  long for a `security -i` line is refused, not passed on the command line)
- Claude Code's own lock protocol respected on every write (no clobbered refreshes)
- the browser agent drives only its own tab, cleans up on every exit path

## Attribution

- CDP focus-emulation + trusted-click technique adapted from
  [sblattj/cdp-toolkit](https://github.com/sblattj/cdp-toolkit).
- Claude Code lock protocol and keychain layout documented by the open-source
  [claude-swap](https://github.com/realiti4/claude-swap) project and
  [caam](https://github.com/Dicklesworthstone/coding_agent_account_manager).

MIT License. Not affiliated with Anthropic.
