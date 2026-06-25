import type { SandboxNetworkRule, SandboxNetworkUpdate } from "e2b";
import type { SandboxNetworkPolicy } from "eve/sandbox";

/**
 * Translate Eve's {@link SandboxNetworkPolicy} (which follows the upstream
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
 * - a catch-all allow combined with `subnets.deny`: the upstream model makes
 *   deny win, but E2B makes allow win, so the deny would be silently defeated —
 *   we throw.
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
              `that supports it.`,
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

  // A catch-all allow means "allow everything", so the specific allow entries
  // are redundant. To also honor `subnets.deny` we express it the way E2B does
  // by default: OMIT `allowOut` (E2B allows all egress when it is unset) and
  // list the exclusions in `denyOut`. Putting 0.0.0.0/0 in `allowOut` instead
  // would let E2B's allow-precedence ("allowed entries always take precedence
  // over denied entries") silently defeat the deny.
  if (hasCatchAll && denyOut.length > 0) {
    if (Object.keys(rules).length > 0) {
      // A per-domain transform only applies to a host that is in `allowOut`,
      // which contradicts the empty `allowOut` that an allow-all requires. We
      // can't honor allow-all + per-domain transforms + deny at once, so refuse.
      throw new Error(
        `E2B network policy cannot combine a catch-all allow ("*") with both ` +
          `\`subnets.deny\` and per-domain transform rules. Drop the catch-all ` +
          `and list explicit allowed hosts, or remove the transforms.`,
      );
    }
    return { denyOut };
  }

  const update: SandboxNetworkUpdate = {};
  // Anything not explicitly allowed is denied (matches the upstream semantics) by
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
          `Remove \`match\` or use a backend that supports it.`,
      );
    }
    if (rule.forwardURL !== undefined) {
      throw new Error(
        `E2B network policy for "${domain}" cannot honor \`forwardURL\` request ` +
          `proxying — no E2B equivalent. Use a backend that supports it.`,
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
