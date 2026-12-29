# multi-auto-claude-sub (`macsub`) - SPEC v0.1

Switch between multiple Claude Code **subscription accounts**, with **auto-login on
swap**: when a vaulted account's tokens are dead, macsub re-logs-in automatically -
first headlessly via a saved web session, then by driving the browser in the
background using CDP focus emulation (technique from
[sblattj/cdp-toolkit](https://github.com/sblattj/cdp-toolkit)).

- npm package: `multi-auto-claude-sub` · binary: `macsub` · Node ≥22 · zero runtime deps
- Language: TypeScript (NodeNext ESM, strict)

## 1. Active-state contract (what "logged in as X" means)

Claude Code's own state, which we snapshot/restore:

| OS | OAuth credential blob | Identity |
|---|---|---|
| macOS | Keychain generic password, service `Claude Code-credentials` (acct attr = OS username). JSON: `{"claudeAiOauth":{"accessToken","refreshToken","expiresAt"(ms),"refreshTokenExpiresAt"(ms),"scopes":[…]}}`. Keychain is **authoritative**; `~/.claude/.credentials.json` is a 0600 mirror. | `~/.claude.json` key `oauthAccount`: `{emailAddress, accountUuid, organizationUuid, organizationName, …}` |
| Linux/Windows | `~/.claude/.credentials.json` (chmod 600) authoritative | same |

- `CLAUDE_CONFIG_DIR` env overrides the config home for BOTH the credentials file
  and `.claude.json`. `~/.claude/.claude.json` is a legacy alternate config path
  (valid if it contains `.oauthAccount`) - check it after the primary.
- `~/.claude.json` holds ~100 unrelated keys (`theme`, `projects`, `mcpServers`, …):
  we merge ONLY the `oauthAccount` key, never wholesale-replace the file.

## 2. Vault layout

```
$MACSUB_HOME (default ~/.macsub)/
  config.json                 {"activeAccount": "work" | null, "swapMode"?: "toggle" | "best",
                               "watch"?: {enabled, everyMs, live, minDwellMs, lastSwapAt}}; writes merge keys
                              under the dir lock `.config.lock/` (stale after 10s)
  .config.lock/               held only while config.json is read-modified-written
  accounts/<slug>.json        AccountRecord (see src/types.ts), mode 0600; add and rename
                              refuse a name whose file already holds another account
                              (same slug, or the same name ignoring case)
  usage.json                  last usage snapshot per account (no secrets), mode 0600
  limits.json                 limits that were hit and the last swap (§12, no secrets), mode 0600
```

Opt-in login password (macOS) stored as Keychain generic password, service
`macsub-password`, acct attr = account name, never in vault files. `rename` does
not move it: store it again under the new name (`login <new> --store-password`).

## 3. Locking protocol (Claude Code's own locks - order matters)

Claude Code refreshes tokens under `proper-lockfile`-compatible **directory locks**.
A swap that lands inside CC's refresh window gets clobbered. Acquire, in order:

1. `<configHome>/.oauth_refresh.lock` - dir lock, stale after 60s, touch every 5s while held
2. `~/.claude.lock` - legacy, same stale/touch parameters
3. `~/.claude.json.lock` - held only around config-file writes, stale after 10s

Release in reverse order. Implementation must be mkdir-based (a competing CC
process creates the same directory) with a stale lock broken when older than the
stale window. A breaker first takes a `<lock>.breaking` guard dir and checks
staleness again under it, so a lock another contender has just retaken is never
removed.

## 4. Swap algorithm (`macsub swap <name>`)

1. **Warn on live sessions** (never kill): scan `~/.claude/sessions/<pid>.json`
   (pid alive?) and `~/.claude/ide/<port>.lock`; collect warnings. Then read each
   live pid's environment with one `ps eww -o pid=,command= -p <pids>`: a session
   whose environment holds a non-empty `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`
   or `CLAUDE_CODE_OAUTH_TOKEN` signs in with it before the keychain login, so no
   swap can move it (its environment is fixed until it restarts). Each such pid
   goes in the result's `notMoved` (`{pid, vars}`, names only, never values) with
   a "not moved" warning in place of the generic one, so the outcome is
   `swapped-with-warnings`. A failing scan is a warning, never a failed swap (#57).
2. Acquire locks (§3 order).
3. **Re-vault the outgoing account**: read live credential + `oauthAccount` and
   save into the outgoing account's record - CC rotates BOTH tokens in place, so
   the vault copy is stale the moment CC refreshed; the live copy is the truth.
   (If active account is null - e.g. first use - skip.)
   First check the live `oauthAccount` belongs to the active record (same email,
   case-insensitive, and same organization uuid when both have one). A login made
   outside macsub may not: then save it under the one vaulted record it matches
   (warning), or, when it matches none or several, FAIL
   (`failed-live-account-mismatch`) before any write. It is never saved under the
   wrong name. When the active record is a placeholder (added before Claude Code
   knew its email), a live login that matches exactly one other vaulted record is
   saved there (warning); otherwise the placeholder takes it. A vault copy with other tokens that expire later than the live
   ones (`login --no-install`) is kept instead of the live credential.
4. Install target credential:
   - macOS: **delete-all-then-add** keychain item `Claude Code-credentials`
     (`claude auth logout` leaves duplicate items; a plain update can leave
     `security find-generic-password -w` returning the OLD token). Delete in a
     loop until `find-generic-password` fails, then
     add it through `security -i` with the command on stdin, not argv
     (`add-generic-password -U -s "Claude Code-credentials" -a <user> -X <hex json>`,
     or a quoted `-w` when the hex line would not fit the 4096-byte `-i` line
     buffer). A blob too long for one line is refused, never put on argv (#49). Reads decode
     the bare hex `-w` prints for non-ASCII data. The stored login password uses
     the same stdin path.
     Keychain push failure = swap FAILS (`failed-keychain-push`), restore outgoing credential.
   - else: atomic write of `.credentials.json` (write tmp, chmod 600, rename).
   - Mirror write to the non-authoritative location too (keep the pair in sync).
5. `mergeOauthAccount(target.oauthAccount)` into live config.
6. Update `config.json` → `activeAccount = <name>`. When the target is a personal
   gmail account (`gmail.com` / `googlemail.com` whose `oauthAccount.organizationType`
   is missing or a personal plan: `claude_max`, `claude_pro`, `claude_free`; a gmail
   address in a Team or Enterprise org is not personal), approve the move into it from
   every other vaulted personal gmail account with both ids known
   (`approvedAccountMoves[from>to] = true`, §13, read-modify-write under the
   config lock), so sessions started under those accounts, running or resumed
   later, go on without Claude Code's account dialog (#20). Other pairs are not
   approved. A failure here is a warning, never a failed swap. Release locks.
7. Post-swap (outside locks): run the health ladder (§5) on the installed account.

Before step 1, L1-refresh the target while it is still vault-only (§5): nobody
else holds its token then, and running sessions never see an expired credential
to race on.

## 5. Token health ladder

Per account, in order, stop at first success:

- **L0 fresh**: `accessToken.expiresAt > now + 60_000` → done.
- **L1 refresh**: `refreshTokenExpiresAt > now` →
  `POST https://platform.claude.com/v1/oauth/token` with a JSON body, as Claude Code sends it:
  `{"grant_type":"refresh_token","refresh_token":…,"client_id":"9d1c250a-e61b-44d9-88ed-5944d1962f5e","scope":"<the credential's scopes>"}`.
  The response is OAuth snake_case (`access_token`, `refresh_token`,
  `expires_in` seconds, `refresh_token_expires_in` seconds, `scope`); convert to
  the stored camelCase epoch-ms shape. A missing `refresh_token` means no
  rotation: keep the old one. Refresh tokens are **one-time-use**, so CAS-commit
  into the vault only if the vaulted `refreshToken` is unchanged since the read.
  - **Vault-only account**: POST outside all locks (nobody else holds the token).
  - **Live account**: Claude Code sessions refresh the same token under §3 locks
    1+2, so hold them for the whole read → POST → install. Inside the locks, first
    adopt the live credential into the vault when it belongs to this account
    (`oauthAccount.emailAddress` matches) and is newer (a session already
    refreshed); only refresh if still needed.
- **L2 web session** (headless, no browser): if `webSession.sessionKey` exists and
  not `stale`: `GET https://claude.ai/api/account` with cookie
  `sessionKey=<v>` → confirm email, then pick the membership whose organization
  uuid equals the vaulted `oauthAccount.organizationUuid` (none matches: skip L2,
  the cookie is not marked stale, go to L3; vaulted uuid unknown:
  `memberships[0]`). Both claude.ai requests time out after 30 s;
  then PKCE (S256) `POST https://claude.ai/v1/oauth/<org_uuid>/authorize`
  (headers `Origin: https://claude.ai`, `Referer: https://claude.ai`) →
  authorization_code → exchange at `platform.claude.com/v1/oauth/token` → install
  (§4 steps 4–5 under locks). On `session_stale_relogin` error: retry once with
  Claude-Code-only scopes; if it still fails set `webSession.stale = true` → L3.
  The mark is kept through the L3 login that follows (a new cookie from that login
  replaces the whole web session).
- **L3 browser agent** (§6): full OAuth with CDP-driven browser.
- **L4 manual**: notify + print: run `claude auth login` as that account, then
  `macsub add <name>` to re-capture.

## 6. Browser auto-login agent (L3) - CDP

Attach-only (never launches a browser). Base URL: `$CDP_BASE` if set, else probe
`http://127.0.0.1:{9222,9223,9224}` via `GET /json/version` - never assume
9222 silently; report which port. Any Chromium-based browser (CDP only); messages
name it from `$CDP_BROWSER_APP` ("CDP browser (Vivaldi)"), else "CDP browser",
never a hard-coded Chrome. The no-endpoint result keeps the stage id `no-chrome`.

1. Bind localhost callback listener on `127.0.0.1:<ephemeral>` FIRST; authorize URL
   is Claude Code's claude.ai (subscription) login, `CLAUDE_AI_AUTHORIZE_URL`:
   `https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A<port>%2Fcallback&scope=<login scopes>&code_challenge=<S256(verifier)>&code_challenge_method=S256&state=<random>&login_hint=<email>`
   with login scopes `org:create_api_key user:profile user:inference
   user:sessions:claude_code user:mcp_servers user:file_upload user:plugins`.
   NOT `platform.claude.com/oauth/authorize`: that is the Console (API billing)
   login. The listener has no timeout of its own; the agent owns the deadline so
   its "last page state" detail is what gets reported.
2. Open OWN background tab: on the browser WebSocket, `Target.setDiscoverTargets`,
   then `Target.createTarget {url:<authorize-url>, background:true}` - never drive a
   tab we didn't create. Wait for that target's first `Target.targetInfoChanged`
   (listener registered before the create; capped at 2s) BEFORE attaching: Vivaldi
   wedges a tab attached in its first milliseconds (it never answers a page command
   again). Close it via `Target.closeTarget` (fallback `/json/close/<targetId>`) in a
   `finally`.
3. `Target.attachToTarget {targetId, flatten:true}` and send page commands on the
   browser WebSocket with that `sessionId`. Command protocol: JSON
   `{id, method, params, sessionId?}` over WS, resolve by id. Needed methods:
   `Emulation.setFocusEmulationEnabled`, `Runtime.evaluate`
   (`returnByValue:true`), `Input.insertText`, `Input.dispatchMouseEvent`.
4. `Emulation.setFocusEmulationEnabled {enabled:true}` immediately - Anthropic's
   authorize page gates its Authorize button on `document.hasFocus()`/
   visibility; emulation makes a background tab report focused WITHOUT stealing
   OS focus. Always disable in `finally`.
5. Classify-and-act loop (`Runtime.evaluate` with a self-contained expression
   that returns `{kind, x, y, disabled}` for the first match):
   - `button` with visible text `Authorize` → trusted click:
     `Input.dispatchMouseEvent` `mouseMoved` → `mousePressed` → `mouseReleased`
     at the button's bounding-rect center (skip if `disabled || aria-disabled`).
   - `input[type=email]` → focus it (`el.focus()`, `el.select()` so a
     `login_hint` prefill is replaced), verify `document.activeElement === el`,
     `Input.insertText` the email, then trusted-click the submit button of the
     field's own form. Login pages list "Continue with Google" before "Continue
     with email", so never click by first `/continue/` text match; skip
     Google/Apple/SSO/etc. buttons in any text fallback. Match on the button's
     SHOWN text (skip `hidden` and `display:none` subtrees), never
     `textContent`: claude.ai's submit holds a hidden "Continue with SSO" label.
   - If the page still shows the field the agent filled 60s after the fill
     (`stallMs`), stop with stage `stuck` and say why the submit missed, instead
     of waiting out the whole login timeout.
   - Every classification carries `where` (host + path, never the query) so a
     timeout names the page the agent stalled on.
   - password field → fill ONLY if `options.password` provided; otherwise notify
     user + keep polling (they may type it themselves).
   - "check your email" / OTP state → notify, poll until timeout. When the
     page shows claude.ai's verification-code box (`input[autocomplete=one-time-code]`,
     after "To continue, click the link sent to…") AND a mail reader is
     configured, finish it unattended:
     - Read the user's Gmail (read-only REST, Google "authorized user" token
       files: `$MACSUB_GMAIL_TOKEN_FILE`, else `$APINJ_GMAIL_TOKEN_FILE`, both
       ":"-joined; else every `<address>.json` in
       `~/.google_workspace_mcp/credentials`). Every inbox is read; the files
       are never written.
     - Take only the newest `from:mail.anthropic.com` mail that arrived after
       the email submit (15s clock skew allowed) and holds a
       `https://claude.ai/magic-link#<nonce>:<base64url email>` link whose
       address is this account's. The mail carries no code, and the tracking
       link is never followed.
     - Open the link in a second background tab of our own and read it
       (`[data-link-view]`, `[data-link-picture][data-picture]`,
       `[data-link-code]`). The code view (picture `enterCode`) → type the code
       into the login tab's box, click "Verify email address". The "Continue
       as <email>" view (`confirmSignIn`, shown when the browser holds a
       pending-login cookie) → trusted click once it arms; that signs this
       browser in, so reload the authorize URL in the login tab. Second
       factor, an error picture after a 10s grace period (the server default
       is the error view), or nothing within 45s → stage `needs-manual`.
     - The side tab is always closed and page commands routed back to the
       login tab (`CdpConnection.useTab`).
     - No matching mail within 120s (`mailWaitMs`) → stage `needs-manual`
       with "no claude.ai sign-in email for this account arrived within Ns
       (read N Gmail inboxes[; last error: …])" (also when only some inboxes
       failed and none had mail; the error then starts with the first failing
       token file's name, e.g. `dead.json: Gmail request failed (HTTP 401)`).
     - A code that does not take → the 60s `stuck` rule above.
     - Never print or log a code, link, mail body or address; reader errors
       are fixed text.
     Without a reader the agent waits for a human as before and says how to
     enable one.
6. Callback handler: on `GET /callback?code=&state=` verify `state`, respond 200
   with a tiny "macsub: login captured - you can close this tab" page, close tab,
   disable emulation. An OAuth error redirect (`?error=...&state=<ours>`) ends the
   wait with that error; macsub reports it instead of the `--timeout` tip.
   Exchange code (§5 L1 endpoint,
   JSON `grant_type:"authorization_code"`, `code_verifier`, `state`), save the
   tokens to the vault (merged over the stored `claudeAiOauth` extras when the token
   response names the same account), verify and save the browser's `sessionKey`,
   then install under locks.

Fill safety (burned recipes from cdp-toolkit): `Input.insertText` delivers to
whatever is focused - prove focus landed before inserting; verify field value
after; React inputs may need a `change` event dispatched via evaluate.

## 7. CLI surface

```
macsub add <name> [--capture-web]   # vault current login (re-vault if name exists: merged, the saved web session and other fields kept unless the name held another account); --capture-web pulls claude.ai sessionKey via CDP if a debug port is live
macsub ls                           # table: name, email, access-exp, refresh-exp, web-session, weekly % (live if the access token is valid, else cached; never refreshes)
macsub usage [--json]               # §11: live usage per account (refreshes expired tokens, L1 only) + best pick
macsub current                      # active account + live oauthAccount email
macsub swap [name] [--best|--toggle]  # alias: use. No name: swapMode (default toggle). --best / `macsub best`: §11 pick, then §4 + §5
macsub mode [toggle|best]           # show/set config.json swapMode
macsub best --auto [--max-age 5m] [--timeout 4s]  # §12: unattended best swap; exit 0 always once its flags parse (a bad `--live`, `--max-age` or `--timeout` exits 1), one stderr line only on a swap
macsub watch start|stop|status|run  # §13: background watcher (launchd agent) with the live-session gate
macsub on-limit                     # §12: StopFailure hook; stdin JSON, acts on error rate_limit (or no payload), notifies
macsub statusline                   # §12: cache-only segment; spawns a throttled background refresh
macsub usage --refresh-cache        # §12: silent cache refresh (no token refreshes); the status line's refresher
macsub rm <name>                    # clears activeAccount when <name> was active
macsub refresh [name]               # L1 only
macsub login <name> [--store-password] [--force-browser]  # force L2/L3; --store-password saves keychain password for future auto-fills (prompt, never echo); --force-browser skips L2 (not marked stale) and runs L3 in an isolated, cookie-less browser context; --no-install saves the result in the vault only (live credential, oauthAccount and active account unchanged)
macsub doctor                       # config paths, keychain access, locks present, TLS trust + endpoint reachability, CDP browser debug port ($CDP_BROWSER_APP), per-account token expiries
```

Exit codes: 0 ok, 1 failure, 2 warnings-only. A swap whose new tokens don't work
exits 1, even with warnings.

Network: at startup the CLI adds the OS certificate store to Node's default CA
list (`tls.setDefaultCACertificates`, Node ≥22.19/≥24.5) so TLS-inspecting proxies
work; `MACSUB_SYSTEM_CA=0` opts out. Network errors keep undici's cause code
(`fetch failed: UNABLE_TO_GET_ISSUER_CERT_LOCALLY (…)`) instead of a bare
`fetch failed`.

## 8. Security

- Vault files 0600; dir 0700. Never log tokens (`log.redact`).
- Passwords: opt-in, OS keychain only, never in vault JSON, never echoed.
- Only ever drive tabs the agent itself created; always clean up (close tab,
  disable focus emulation) even on error.

## 9. README / SEO requirements (when published)

- H1: `multi-auto-claude-sub (macsub) - Claude Code account switcher with auto-login`
- Exact-match strings on first screen: "claude code account switcher",
  "switch claude accounts", "multiple Claude accounts", "swap Claude subscription accounts".
- Copy-paste block: install (npm i -g multi-auto-claude-sub) + first `add`/`swap`.
- Section "Is using multiple Claude accounts allowed?" - ToS discussion (real search
  demand: "claude multiple accounts tos/ban").
- Comparison table: claude-swap / cc-switch / caam / macsub - our row: auto-login on swap.
- Attribution: focus-emulation technique from sblattj/cdp-toolkit; lock protocol
  reverse-engineered by the claude-swap project.

## 10. Research provenance (2026-09-17 fan-out)

Mechanics verified against source of realiti4/claude-swap (locks, refresh CAS,
keychain layout), Dicklesworthstone/coding_agent_account_manager (keychain
authoritative, pull/push), ming86/cc-account-switcher (keychain `-U`, legacy
config path), Symbioose/claude-account-switcher (delete-all-then-add, logout
duplicates), North-web-dev/claude-cookie-session (headless sessionKey→PKCE flow,
`session_stale_relogin` fallback), Claude Code 2.1.275 binary strings (client_id,
authorize/token endpoints, callback port range, lock file names), and
sblattj/cdp-toolkit `src/tools/focus-emulation.ts` (CDP focus emulation + trusted
click). Novelty check: no existing tool combines vault swap + auto re-login.

## 11. Usage and the best account

Source: `GET https://api.anthropic.com/api/oauth/usage` with `Authorization: Bearer
<access token>` and `anthropic-beta: oauth-2025-04-20`, the endpoint Claude Code's
`/usage` reads. Used fields: `seven_day` `{utilization 0-100,
resets_at ISO | null}` (fallback: `limits[]` kind `weekly_all`),
`limits[]` kind `weekly_scoped` (`scope.model.display_name`), `spend` /
`extra_usage`. `five_hour` is ignored: plans no longer have a 5-hour limit.
Token per account: the live login for the active account when its email matches and it is fresh (running sessions rotate it), else the vault copy,
else (only when refreshing is allowed) `refreshAccount` (L1, never a browser).
Failed live reads fall back to `usage.json`, marked cached.

Ranking (`src/usage/rank.ts`), earliest deadline first: windows whose reset
passed count as empty. Tier `blocked` if the week is at ≥100% or a
recorded limit (§12) has not expired (sorted by when it frees up); `unknown`
without data; else `ready`. Deadline = the weekly reset (now + 7d when the week has
not started). Order: tier (ready, unknown, blocked), then deadline ascending, then
weekly % left descending, then name.

Pick (`pickBest`): an account is used up to the leave-at line and left there, before
its limit, whatever its reset time (#56). Worth moving to = ready, with at least 10% of
its week left. Nearly spent = ready, at least leaveAt % of its week used (watch config
`leaveAt`, default 98, 91 to 100 so a left account is never worth moving to).

- Current is ready: keep it, unless the first account worth moving to has a
  deadline more than 6h sooner, or current is nearly spent.
- Early move (`isEarlyMove`) = current is nearly spent and the target's deadline is not
  more than 6h sooner. Current still works, so this move never stops running sessions:
  see the gate (§13) and on-limit (§12, step 5).
- Current is blocked: the first account worth moving to, else the top of the order
  (a nearly spent one, then unknown usage, then the one that frees up first).
- Current has unknown usage (no reading, or a reply without a weekly number): keep
  it, as a missing number is not a limit; no pick when no account is ready.

Example: A 97% used resetting in 10h, B 0% used resetting in 165h. On A: stay. A at
98% (any reset time), at 100%, or refused: B; the 98% move is an early move.

Leave via (#56, watch config `leaveVia`, default `macsub`): with `fleet`, the watcher
and `best --auto` gates defer every move whose current account is not blocked
(`fleetDeferReason`), before the dwell and live-session checks. For an early move the
watcher starts `leaveHook` (absolute path) as `<hook> <from> <to> <usedPct>` with
`MACSUB_LEAVE_FROM/TO/PCT`, not awaited, killed after 30s, exit logged to auto.log,
never on a dry run. on-limit has no gate and is unchanged. `watch status --json` =
`{ on, enabled, installed, loaded, plist, everyMs, live, minDwellMs, lastSwapAt?,
leaveAt, leaveVia, leaveHook?, log, envOff, agentEnvOff }`.

Why not % left ÷ hours (the rule up to 0.1.16): A 84% used resetting in 75.5h vs B
0% used resetting in 165.5h scored A 0.21, B 0.60 and picked B, so A's 16% expired
unused. Earliest deadline picks A; B's week is still there after A resets.

## 12. Automation (`best --auto`, `on-limit`, `statusline`)

`autoBest` (`src/auto.ts`), shared by `best --auto` (trigger `auto`),
`on-limit` (trigger `limit`, 8s read timeout) and `watch run` (trigger `watch`,
8s read timeout, §13):

1. Fewer than two vaulted accounts: skipped.
1a. `on-limit` on a plan limit: record it (below), before the lock.
2. Lock `~/.macsub/auto.lock` (stale after 120s), tried once; `on-limit` waits up to
   8s. Held: skipped as busy (no notification). The active account is read again
   under the lock. N sessions limited together make one swap: the later ones find
   the limited account already left and stay quiet.
3. Cheap path (`--max-age`, `best --auto` only): every account has a cached
   snapshot no older than max-age and §11 still picks the current account: kept,
   no request.
4. Live read: `collectUsage` with `refresh: false` (no token refreshes), abandoned
   after the timeout. Timeout: skipped, unless the cache and recorded limits say the
   current account is blocked; then they decide. No data: skipped.
5. Best is current: kept. `on-limit` with an early move (§11; a temporary 429, so
   nothing is blocked): kept, as it has no gate.
5a. `gate` (watch, and `best --auto` with the §13 live-session check only, no
   dwell; policy `--live`, else watch config, else approved): a reason →
   `deferred`, nothing refreshed or swapped. `on-limit` has no gate.
6. `refreshAccount` (L1) on the target; anything but fresh/refreshed: drop it and
   pick again from step 5. Nothing left to move to: skipped with
   `run: macsub login <name>`. Never L2/L3.
7. §4 swap. Failure: skipped.

Only reads are abandoned on timeout. The target refresh and the swap always run
to completion (a refresh cut short after rotation leaves a dead refresh token;
the keychain write is delete-then-add). Every decision appends
`<ISO> <trigger> <kept|swapped|skipped|deferred> <from>[-><to>] <reason>` to
`~/.macsub/auto.log` (trimmed to its newer half past 256 KB). Errors become
skipped; neither command exits non-zero.

Recorded limits (`src/usage/limits.ts`, `~/.macsub/limits.json`): `until` (account →
epoch ms it counts as blocked to) and `lastSwap` `{from, to, at}` (automatic and
manual swaps, written just before the swap runs; a swap that fails or throws puts
the previous record back, automatic and manual alike). `until` = the per-model reset when one is at ≥100%, else now + 1h. Never the weekly reset: the usage
numbers show a spent week themselves. A limit reported within 2 min of a swap to the
active account belongs to the account just left. Read by every ranking caller
(`usage`, `best`, `autoBest`, `statusline`).

`on-limit` reads the hook JSON from stdin (1s cap); a payload whose `error` is set
and is not `rate_limit` is ignored. Claude Code sends `rate_limit` for every 429, so
`last_assistant_message` starting with "API Error", or saying "experiencing high
load" or "requires usage credits", is not recorded; the usage numbers alone decide. Notification: `osascript display
notification` with title and body passed as argv (never interpolated), stderr
off macOS.

`statusline`: no TLS setup, no network, no keychain, and it loads only the
modules it renders with (`cli.ts` picks the command before importing anything). Renders `7d` then
`name[*] weekly%` per account (a week past its reset shows 0; color: ≥85 critical, ≥60 warning; dim past 30 min), `→ <best>` when §11 picks
another account from the cache, `(<age> old)` past 30 min. When any snapshot is
missing or older than 10 min, it spawns `usage --refresh-cache` detached, gated
by the mtime of `~/.macsub/.usage-refresh` (created `wx`, so concurrent status
lines start one refresher per 10 min; the usage endpoint rate-limits). When the
marker is stale, status lines race to create `.usage-refresh.claim-<mtime>` with
`wx`; only the winner updates the marker and spawns. A claim older than 10 min
(its owner died before stamping the marker) is dropped.

## 13. Background watcher (`watch`)

Live sessions (Claude Code 2.1.x, read from the bundled CLI): each session keeps
the account it started as. A credential change (keychain item version, or
`.credentials.json` mtime) is picked up by every running session; when the login
no longer matches the session's owner, the next request is held behind "This
session belongs to another account" (Exit / Copy to <account> and continue /
Continue, and don't ask again). The bypass is `approvedAccountMoves[key] === true`
in the global config (`~/.claude.json`), key
`login:<accountUuid>:<organizationUuid>>login:<accountUuid>:<organizationUuid>`
(from > to), written by "don't ask again". The same check runs when a session is
resumed (its transcript's last `session-owner` row against the signed-in login).
macsub reads it lowercased, and writes it only in §4 step 6: between vaulted
personal gmail accounts (#20).
So a swap can't be "new sessions only": every swap reaches running sessions.

`src/watch.ts`:

- State: `config.json` `watch` `{enabled, everyMs (default 10m, min 2m), live
  (approved | defer | always, default approved), minDwellMs (default 30m),
  lastSwapAt}`.
- `watch start`: writes `~/Library/LaunchAgents/io.github.sblattj.macsub.watch.plist`
  (`$MACSUB_LAUNCH_AGENTS_DIR` overrides the folder): ProgramArguments `[node,
  realpath(cli.js), watch, run]`, StartInterval, RunAtLoad, ProcessType
  Background, stdout and stderr to `$MACSUB_HOME/watch.out`, environment HOME,
  PATH, MACSUB_HOME, CLAUDE_CONFIG_DIR, MACSUB_WATCH only. Flags not given keep
  their earlier values. Then `launchctl bootout` (ignored) and
  `bootstrap gui/<uid>`; a bootstrap failure puts back the earlier plist (or removes
  it) and the earlier `watch` config, tries once to load the earlier plist again,
  and is an error. `--dry-run` prints the
  plist and changes nothing. macOS only.
- `watch stop`: `enabled: false`, bootout, delete the plist.
- `watch status`: config, plist present, `launchctl print` loaded, the live sessions
  pinned by an env credential (`pinnedSessions`, `pinnedError` when the scan
  failed; see §4 step 1), `MACSUB_WATCH=off`
  from the shell or from the installed plist's environment, and the last `--lines N`
  (a non-negative integer, default 10) auto.log lines whose trigger field is
  `watch`.
- `watch run` (one tick): off when `MACSUB_WATCH=off` or `enabled !== true`
  (skipped). Else `autoBest` with this gate, checked only when the pick differs
  from the current account:
  1. `now - lastSwapAt < minDwellMs`: wait, unless the current account is blocked and
     the pick is not.
  2. Scan `<configDir>/sessions/<pid>.json` for live pids (`kill(pid, 0)`, EPERM
     counts as alive). A missing folder is no sessions; any other read error:
     wait (fail closed).
  3. No live session, or `always`: go. `defer`: wait. `approved`, and `always` for an
     early move (§11): go only if every other vaulted account's move to the target is
     approved. Approvals are read from Claude Code's config (only a swap between
     personal gmail accounts writes them, §4 step 6); a file
     that can't be read approves nothing.
  4. `--dry-run`: wait with reason "dry run".
  A swap records `lastSwapAt`. A wait logs `deferred`. launchd never starts a
  second copy while one runs; `auto.lock` covers overlap with on-limit.

Worked gate example: sessions running, vault A, B, C, pick A, policy approved,
approved moves `{B>A}`: waits ("isn't approved for C"). After C>A is approved
in Claude Code too, the next tick swaps.

## 14. Kiro CLI accounts (`macsub kiro`, #17)

Store (kiro-cli 3.8.2/3.10.0, observed): `kiroDbPath()` = `$MACSUB_KIRO_DB`, else
darwin `$HOME/Library/Application Support/kiro-cli/data.sqlite3`, else
`${XDG_DATA_HOME:-$HOME/.local/share}/kiro-cli/data.sqlite3` (Linux unverified).
A login (`KiroLogin`) = every `auth_kv` row whose key matches
`^kirocli:(social|odic|external-idp):` plus the `state` rows in `STATE_KEYS`
(`api.codewhisperer.profile`, `auth.idc.start-url`, `auth.idc.region`,
`api.selectedCustomization`; text or blob, blob kept as base64). Other rows
(`kirocli:auth:last-forced-refresh-at`, conversations, settings) are never written.
A row's method is the second `:` field; a login's methods are those with a `:token`
row.

`KiroStore.write(login, expected?)`: `BEGIN IMMEDIATE` (busy_timeout 5 s; still
locked: "Kiro is busy" error). With `expected`, re-read the account rows and throw
`KiroChangedError` (nothing written) if they differ. Delete every account row and
`STATE_KEYS` row, insert `login`'s, `COMMIT`; on error `ROLLBACK` (its own failure
ignored, the first error kept).

Vault: `<macsubHome>/kiro/accounts/<name>.json` (0600, dir 0700; names
`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`; a file holding another `name`, as on a
case-insensitive file system, is refused) =
`{kind:"kiro", name, login, identity:{email, provider, accountType?}|null, savedAt}`;
`<macsubHome>/kiro/config.json` holds `activeAccount`. Separate from the Claude vault
so `FileVault.list()` never sees Kiro records. add, swap, logout and rm hold the
lock dir `<macsubHome>/kiro/lock` (`acquireDirLock`).

`add <name> [--force]`: whoami first (`kiro-cli whoami --format json`, KIRO_API_KEY
removed, 20 s timeout; it may refresh the token; the first JSON object in its
stdout is read and anything after it ignored, since kiro-cli prints a `Profile:`
block after the JSON for Identity Center logins, #18), then read the rows. Needs a live
login with exactly one method. An existing record with other rows is replaced only
when both identities are known and match, or with `--force`. whoami failing saves
`identity: null` with a warning (exit 2), unless the record exists with identical
rows, which keeps its saved identity (warning, exit 2). Sets active.

Saving the outgoing login (swap, logout): read live rows. A record with identical
rows owns them; if that record has `identity: null` (saved by 0.5.0, #18), run
whoami best effort and, when the re-read rows keep the same methods, save the
identity and the re-read rows into it (whoami failing changes nothing). `current`
does the same for the active record when its rows are live. Else (one method only) whoami, re-read the rows (whoami may have
refreshed them), and the one record whose identity matches owns them (several: the
active one); its saved copy is replaced with the live rows. No owner, two methods,
or whoami failing: refuse with nothing written, unless `--discard-live`.

`swap <name> [--discard-live]`:
1. Save the outgoing login. Owner is the target: set active, done (`alreadyActive`).
2. `write(target, liveRowsRead)`; on `KiroChangedError` repeat from 1 (3 tries).
3. Wait `recheckMs` (1.5 s) and re-read. Equal to what was written: done. Else
   take the rows that differ from what was written (deleted rows are ignored; the
   rewrite restores them) and sort each by its method: only the outgoing login
   uses it, its session wrote back; only the installed login uses it, the target's
   own refresh; both use it, whoami decides (the target: refresh; the owner, or
   any identity when there is no owner (`--discard-live`): write-back; anyone
   else, or whoami failing: error, rows left in place, active unchanged); neither
   uses it: dropped with a warning. Write-back rows are laid over the owner's
   newest saved login, keeping its other rows and state (not saved without an
   owner). Refresh rows are laid over the installed login and saved into the
   target. If the result equals the live rows: done; else `write(result,
   rowsJustRead)` and check again. On the third rewrite: write the result once
   more, then error naming `swap <name> --discard-live`; active unchanged.
4. Set active. Report running `kiro-cli chat` pids (`ps -axww -o pid=,command=`;
   argv0 basename `kiro-cli` with a `chat` argument, or `kiro-cli-chat`) and the
   outgoing access-token expiry: a running session calls the peer's `refreshToken`
   shortly before expiry and the peer re-reads `auth_kv`, so it moves then
   (observed, not documented).

`logout`: save the outgoing login (never `--discard-live`), `write(EMPTY, liveRowsRead)`
(3 tries), then the same recheck: rows that reappear are laid over the owner's
saved login and cleared again (error on the third), then set active to null. Unlike `kiro-cli logout` it makes no server call.

Bare `swap`: exactly two records, the non-active one. `rm` clears `activeAccount`
when it names the removed record. `current` exits 2 when the live login's whoami
email differs from the active record, or when the active record has no identity
and its rows aren't live (it can't confirm the account; it suggests `add <active>
--force`).

## 15. Codex CLI accounts (`macsub codex`, #19)

Sources: openai/codex at cb4c038 (`codex-rs/login`, `codex-rs/backend-client`).

Store: `codexHome()` = `$MACSUB_CODEX_HOME`, else `$CODEX_HOME`, else `$HOME/.codex`.
The login is `auth.json` there (0600): `{auth_mode, OPENAI_API_KEY, tokens: {id_token,
access_token, refresh_token, account_id}, last_refresh}`, kept as an opaque object.
`credentialsStoreMode()` reads the top-level `cli_auth_credentials_store` of
`config.toml` (default `file`); any other mode makes `CodexStore.read/write` throw.
`CodexStore.write(auth|null, expectedText|null)` runs under an flock on
`auth.json.lock` beside the real file (held by a `perl` child, 5 s wait, the lock
Codex takes in `save_auth`), re-reads, throws `CodexChangedError` when the text is
not `expectedText`, then writes atomically at 0600 (or deletes for null).

Identity (`identity.ts`): from the `id_token` claims, no signature check: `email`,
`https://api.openai.com/auth`.`chatgpt_account_id` and `chatgpt_plan_type` (falling
back to the access token and `tokens.account_id`). Two identities match on account
id plus email (case-insensitive). `sameLogin` = same refresh token, access token
and account id.

Vault: `<macsubHome>/codex/accounts/<name>.json` (0600) holding `CodexRecord {kind:
"codex", name, auth, identity, savedAt, lastRefreshedAt?}`, plus
`<macsubHome>/codex/config.json {activeAccount}`; one dir lock like §14.

`add <name> [--force]`: live login must be a ChatGPT one with a readable identity.
An existing record of another identity is replaced only with `--force`. Sets active.

Saving the outgoing login (swap, logout): a record with `sameLogin` owns it; else
the one record with the same identity (several: the active one), and its saved
copy is replaced with the live one. The live login is saved into every record with
that identity, not only the owner. No owner, no identity, or no ChatGPT login:
refuse with nothing written, unless `--discard-live`.

`swap <name> [--best] [--discard-live]`:
1. The live login's identity is the target's (the same account under another
   name): save the live login into every record of that identity, set active,
   done (`alreadyActive`, `auth.json` not written). Else save the outgoing login;
   owner is the target: set active, done.
2. `write(target.auth, liveTextRead)`; on `CodexChangedError` repeat from 1 (3 tries).
3. Wait `recheckMs` (1.5 s) and re-read. Equal to what was written: done. The
   target's identity: its own refresh, saved into the target, done. The owner's
   identity: a running session's write-back, saved into the owner, rewrite the
   target and recheck (3 rounds, then error with active unchanged). Anyone else or
   a deleted file: error, file left in place, active unchanged.
4. Set active; list running Codex pids (`ps`, argv0 basename `codex` or node running
   `@openai/codex/bin/codex.js`, not `login`/`logout`/`app-server`). They keep the old
   account until restarted: Codex refuses a reloaded login whose account id
   changed. `app-server` processes (the Codex app, the IDE extension) are listed
   apart, with advice to restart the app.
`--best`: rank every account with `rankAccounts`/`pickBest` (§ usage), candidates
from `toCandidate`.

`logout [--discard-live]`: save the outgoing login (`--discard-live` removes a login
that can't be saved, with a warning, exit 2), then delete `auth.json`
over the text read (3 tries), active = null. No revoke: `codex logout` and `codex
login` both revoke the live login first (`logout_with_revoke`,
`clear_existing_auth_before_login`), which would end the saved copy.

Refresh (`oauth.ts`): POST `https://auth.openai.com/oauth/token`, JSON
`{grant_type: "refresh_token", client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
refresh_token}`. The response's tokens replace only those present; `last_refresh`
is stamped. Refresh tokens are single-use, so the live login is never refreshed.
A saved copy is saved back only if its refresh token is unchanged since the read.

`health [name...] [--offline]`: per record: identity of the live login = `live`
(saved copy updated from the live file if it differs; never refreshed). Others:
access token missing or within 5 min of expiry, refresh (fail = `needs-login`,
then `refreshed`); else `fresh`. A refresh runs under the vault lock after
re-reading the record and the live file: the account became live (nothing
refreshed, row `live`), or newer tokens were saved meanwhile (used as they are).
A refresh token spent once in a pass is not spent again (two names, one login:
both get the new tokens). Unless offline, probe usage; a 401 (only; Codex refreshes
on 401 alone) on a saved copy refreshes once and retries, then `needs-login`; any
other failure is a probe error. Exit 1 when any row is `needs-login`.

Usage (`usage.ts`): GET `https://chatgpt.com/backend-api/wham/usage` with
`authorization: Bearer`, `chatgpt-account-id`, `user-agent: codex-cli`.
`rate_limit.primary_window`/`secondary_window` `{used_percent,
limit_window_seconds, reset_after_seconds, reset_at}`: a window of 3 days or more
is `weekly`, else `short` (observed live: one 7-day `primary_window`, secondary
null). `limit_reached` or `allowed: false` sets `limitReached`. `toCandidate`:
`usage.weekly` from the weekly window; a window at 100 % blocks until its reset
(`limitedUntil`, the latest one); `limitReached` with no window at 100 % blocks
until the soonest reset.
