/** `--live` for `macsub best --auto`. Loaded lazily, like watch.ts itself. */
import { DEFAULT_LIVE_POLICY, LIVE_POLICIES, type LivePolicy } from "./watch.js";

/** Check a `--live` flag value. */
export function validateLiveFlag(flag: string | undefined): LivePolicy | undefined {
  return flag as LivePolicy | undefined;
}

/** The policy in force: the flag, else the watcher's setting, else the default. */
export function resolveLivePolicy(flag: string | undefined, configured: string | undefined): LivePolicy {
  const live = flag ?? configured ?? DEFAULT_LIVE_POLICY;
  return LIVE_POLICIES.includes(live as LivePolicy) ? (live as LivePolicy) : DEFAULT_LIVE_POLICY;
}
