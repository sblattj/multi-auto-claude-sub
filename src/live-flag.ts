/** `--live` for `macsub best --auto`. Loaded lazily, like watch.ts itself. */
import { DEFAULT_LIVE_POLICY, LIVE_POLICIES, type LivePolicy } from "./watch.js";

/** Check a `--live` flag value: a typo must fail like `watch start --live`
 *  and a bad `--max-age` do, not quietly run with the default policy. */
export function validateLiveFlag(flag: string | undefined): LivePolicy | undefined {
  if (flag !== undefined && !LIVE_POLICIES.includes(flag as LivePolicy)) {
    throw new Error(`--live must be one of ${LIVE_POLICIES.join(", ")}`);
  }
  return flag as LivePolicy | undefined;
}

/** The policy in force: the flag, else the watcher's setting, else the default. */
export function resolveLivePolicy(flag: string | undefined, configured: string | undefined): LivePolicy {
  const live = flag ?? configured ?? DEFAULT_LIVE_POLICY;
  return LIVE_POLICIES.includes(live as LivePolicy) ? (live as LivePolicy) : DEFAULT_LIVE_POLICY;
}
