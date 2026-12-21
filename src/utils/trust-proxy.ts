/**
 * Safe `trust proxy` resolution for Express (issue #1055).
 *
 * Rate limiters key on `req.ip`. Behind a reverse proxy (Render, a load
 * balancer, nginx) Express ignores `X-Forwarded-For` unless `trust proxy`
 * is set, so every client shares the proxy's IP and one rate-limit bucket.
 * The opposite mistake — `trust proxy: true` — lets any direct client spoof
 * `X-Forwarded-For` and mint a fresh bucket per request, which is why
 * express-rate-limit rejects the permissive setting outright.
 *
 * `TRUST_PROXY` therefore accepts only bounded values:
 *
 * - unset, empty, `false`, `0`, `no`, `off` — trust nothing (default).
 *   Correct when clients connect directly.
 * - a positive integer (`1`, `2`, ...) — trust that many proxy hops.
 *   `1` is right for a single platform proxy such as Render.
 * - `true`, `yes`, `on` — treated as `1`, never as blanket trust.
 * - a comma-separated list of proxy IPs, CIDR ranges, or the proxy-addr
 *   presets `loopback`, `linklocal`, `uniquelocal` — trust only those.
 *
 * Anything else fails closed to `false` so a typo cannot silently turn
 * into spoofable client IPs.
 */
export type TrustProxySetting = boolean | number | string;

const PRESETS = new Set(["loopback", "linklocal", "uniquelocal"]);

// IPv4, IPv4 CIDR, IPv6, or IPv6 CIDR. Deliberately permissive about the
// exact address shape — proxy-addr validates further when Express compiles
// the setting — but strict enough to reject words like "all" or "*".
const IP_OR_CIDR =
  /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$|^[0-9a-fA-F:]*:[0-9a-fA-F:]+(\/\d{1,3})?$/;

export function resolveTrustProxy(
  raw: string | undefined = process.env.TRUST_PROXY,
): TrustProxySetting {
  if (raw === undefined) return false;

  const value = raw.trim().toLowerCase();
  if (value === "" || value === "false" || value === "no" || value === "off") {
    return false;
  }
  if (value === "true" || value === "yes" || value === "on") {
    // One hop, not blanket trust: `true` would let direct clients spoof
    // X-Forwarded-For and bypass per-IP rate limits.
    return 1;
  }
  if (/^\d+$/.test(value)) {
    const hops = Number.parseInt(value, 10);
    return hops > 0 ? hops : false;
  }

  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (
    entries.length > 0 &&
    entries.every((entry) => PRESETS.has(entry) || IP_OR_CIDR.test(entry))
  ) {
    return entries.join(",");
  }

  return false;
}
