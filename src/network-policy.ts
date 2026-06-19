import type { SandboxNetworkRule, SandboxNetworkUpdate } from "e2b";
import type { SandboxNetworkPolicy } from "eve/sandbox";

/**
 * Translate Eve's {@link SandboxNetworkPolicy} (which is Vercel's
 * `NetworkPolicy` shape) into E2B's {@link SandboxNetworkUpdate}.
 *
 * Coverage:
 * - `"allow-all"` / `"deny-all"` → `allowInternetAccess` toggle.
 * - `{ allow }` as a string list → `allowOut` (only those hosts/CIDRs).
 * - `{ allow }` as a record → `allowOut` (the keys) + per-domain `rules` for any
 *   header `transform`s.
 * - the catch-all `"*"` → E2B's `0.0.0.0/0` (allow all egress).
 * - `subnets.allow` is folded into `allowOut`; `subnets.deny` into `denyOut`.
 *
 * Not supported by E2B (we throw rather than silently dropping a
 * security-relevant directive):
 * - per-rule `match` conditions (method/path/header/query matching),
 * - `forwardURL` request proxying,
 * - transforms on the catch-all `"*"` (E2B has no global per-request transform), and
 * - a catch-all allow combined with `subnets.deny`: Vercel makes deny win, but
 *   E2B makes allow win, so the deny would be silently defeated — we throw.
 */
export function toE2BNetworkUpdate(policy: SandboxNetworkPolicy): SandboxNetworkUpdate {
  if (policy === "allow-all") {
    return { allowInternetAccess: true };
  }
  if (policy === "deny-all") {
    return { allowInternetAccess: false };
  }

  const allowOut: string[] = [];
  const denyOut: string[] = [];
  const rules: Record<string, SandboxNetworkRule[]> = {};
  let hasCatchAll = false;

  const { allow, subnets } = policy;

  if (Array.isArray(allow)) {
    for (const entry of allow) {
      if (entry === "*" || entry === "0.0.0.0/0") {
        hasCatchAll = true;
        allowOut.push(ALL_TRAFFIC);
      } else {
        allowOut.push(entry);
      }
    }
  } else if (allow && typeof allow === "object") {
    for (const [domain, domainRules] of Object.entries(allow)) {
      if (domain === "*" || domain === "0.0.0.0/0") {
        if (domainRules.length > 0) {
          throw new Error(
            `E2B network policy cannot apply transform rules to the catch-all ` +
              `"${domain}" — E2B has no global per-request transform. Use a backend ` +
              `that supports it (e.g. vercel()).`,
          );
        }
        hasCatchAll = true;
        allowOut.push(ALL_TRAFFIC);
        continue;
      }
      allowOut.push(domain);
      const mapped = mapDomainRules(domain, domainRules);
      if (mapped.length > 0) rules[domain] = mapped;
    }
  }

  if (subnets?.allow) allowOut.push(...subnets.allow);
  if (subnets?.deny) denyOut.push(...subnets.deny);

  // Vercel makes deny take precedence; E2B makes allow take precedence. With a
  // catch-all allow, an E2B `denyOut` is silently overridden — refuse rather
  // than produce a policy weaker than the author asked for.
  if (hasCatchAll && denyOut.length > 0) {
    throw new Error(
      `E2B network policy cannot combine a catch-all allow ("*") with ` +
        `\`subnets.deny\`: E2B lets allow win, so the deny would be ignored. ` +
        `List explicit allowed hosts/CIDRs instead, or use a backend that ` +
        `applies deny-precedence (e.g. vercel()).`,
    );
  }

  const update: SandboxNetworkUpdate = {};
  // Anything not explicitly allowed is denied (matches Vercel semantics) by
  // restricting egress to the allow-list. An empty allow-list means deny-all.
  update.allowOut = allowOut;
  if (denyOut.length > 0) update.denyOut = denyOut;
  if (Object.keys(rules).length > 0) update.rules = rules;
  return update;
}

/** E2B's catch-all egress sentinel. */
const ALL_TRAFFIC = "0.0.0.0/0";

function mapDomainRules(
  domain: string,
  domainRules: ReadonlyArray<{
    match?: unknown;
    forwardURL?: string;
    transform?: ReadonlyArray<{ headers?: Record<string, string> }>;
  }>,
): SandboxNetworkRule[] {
  const out: SandboxNetworkRule[] = [];
  for (const rule of domainRules) {
    if (rule.match !== undefined) {
      throw new Error(
        `E2B network policy for "${domain}" cannot honor a per-rule \`match\` ` +
          `condition — E2B applies header transforms to every request to a host. ` +
          `Remove \`match\` or use a backend that supports it (e.g. vercel()).`,
      );
    }
    if (rule.forwardURL !== undefined) {
      throw new Error(
        `E2B network policy for "${domain}" cannot honor \`forwardURL\` request ` +
          `proxying — no E2B equivalent. Use a backend that supports it (e.g. vercel()).`,
      );
    }
    const headers: Record<string, string> = {};
    for (const transform of rule.transform ?? []) {
      Object.assign(headers, transform.headers ?? {});
    }
    if (Object.keys(headers).length > 0) {
      out.push({ transform: { headers } });
    }
  }
  return out;
}
