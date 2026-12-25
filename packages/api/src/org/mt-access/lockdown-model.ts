/**
 * The PURE lockdown rule MODEL (§3.6 — no I/O, trivially unit-testable; mirrors network-posture.ts). Given a box's
 * cloud + access mode + the onboarded activator source + the app-port surface + the mgmt policy, it computes the
 * INTENDED inbound rule-set that makes the activator the ONLY path to the app port (the anti-bypass guarantee).
 *
 * The model is computed PURELY from policy + the onboarded activator source — NEVER from request input (the SSRF /
 * over-broad root cause, design §5). It FAILS CLOSED: an invalid app surface, a missing/wrong-cloud activator source,
 * or an over-broad admin CIDR yields a discriminated `{ ok:false }` result — it NEVER falls back to an
 * `any`/`0.0.0.0/0` permissive allow (design §3.1/§4/§5; the over-broad threat row).
 *
 * Provider-discriminated enforcement (codex MAJOR #3): Azure NSG / GCP firewall use an explicit, priority-bearing
 * deny-bypass; AWS security groups are allow-only + default-deny with no priority, so NO synthetic AWS deny is
 * emitted — the anti-bypass is proven by the §2.2(b) "no other ingress allow reaches the app port" simulation.
 */
import { INSTALLED_NAMES, type NameGeneration } from '../../azure/ownership-names';
import { validateCidr, isManagementPort } from '../../azure/network-posture';
import type {
  AccessMode,
  ActivatorSourceV1,
  CloudProvider,
  IntendedRuleSetResultV1,
  IntendedRuleV1,
  MgmtPolicyV1,
  NetSource,
} from '../../../../contracts/src/m10-access-modes';

export type ActivatorSourceValidation =
  | { ok: true; value: ActivatorSourceV1 }
  | { ok: false; reason: string };

/**
 * STRUCTURALLY validate a request-supplied `activatorSource` against the `ActivatorSourceV1` discriminated union
 * (confused-deputy / SSRF defense, design §5 — request input must NEVER become an unverified, over-broad, or
 * wrong-shape rule source). Whitelist over blacklist: an unknown cloud, a wrong-typed / empty id array, or an
 * over-broad `/0` publicIpCidr is REJECTED — never written. (Proving the ASG/SG belongs to the account is a LIVE
 * read = GATE-D; this is the SAFE structural gate that precedes it.)
 */
export function validateActivatorSource(raw: unknown): ActivatorSourceValidation {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'activator source must be a structured object' };
  const o = raw as Record<string, unknown>;
  const ids = (v: unknown): string[] | null =>
    Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' && x.trim().length > 0) ? (v as string[]) : null;
  switch (o.cloud) {
    case 'azure': {
      if ('asgIds' in o) {
        const a = ids(o.asgIds);
        return a ? { ok: true, value: { cloud: 'azure', asgIds: a } } : { ok: false, reason: 'azure asgIds must be a non-empty string[]' };
      }
      if ('publicIpCidr' in o) {
        if (typeof o.publicIpCidr !== 'string') return { ok: false, reason: 'azure publicIpCidr must be a string' };
        const c = validateCidr(o.publicIpCidr);
        return c.ok ? { ok: true, value: { cloud: 'azure', publicIpCidr: o.publicIpCidr } } : { ok: false, reason: `azure publicIpCidr rejected — ${c.reason}` };
      }
      return { ok: false, reason: 'azure activator source needs asgIds or a publicIpCidr' };
    }
    case 'aws': {
      const a = ids(o.sgIds);
      return a ? { ok: true, value: { cloud: 'aws', sgIds: a } } : { ok: false, reason: 'aws sgIds must be a non-empty string[]' };
    }
    case 'gcp': {
      const a = ids(o.tagsOrSas);
      return a ? { ok: true, value: { cloud: 'gcp', tagsOrSas: a } } : { ok: false, reason: 'gcp tagsOrSas must be a non-empty string[]' };
    }
    default:
      return { ok: false, reason: `unknown activator-source cloud: ${String(o.cloud)}` };
  }
}

/** The rule-model version — bumped when the model changes, so drift is checked against a KNOWN version (design §2). */
export const ACCESS_MODEL_VERSION = 1;

const MGMT_PORTS = new Set([22, 3389]);
const MAX_PORT = 65535;

export type AppPortsResult = { ok: true; ports: number[] } | { ok: false; reason: 'invalid-app-ports' };

/**
 * Validate the app-port surface the anti-bypass lockdown protects (design §3.1 — the lockdown can lock the WRONG
 * surface). Each must be a concrete TCP/UDP port (1..65535), NEVER a management port (22/3389 — those belong to
 * ssh-allow / mgmt-deny-internet), never 0/invalid/non-integer, and the set must be non-empty.
 */
export function validateAppPorts(appPorts: number[]): AppPortsResult {
  if (!Array.isArray(appPorts) || appPorts.length === 0) return { ok: false, reason: 'invalid-app-ports' };
  for (const p of appPorts) {
    if (!Number.isInteger(p) || p < 1 || p > MAX_PORT) return { ok: false, reason: 'invalid-app-ports' };
    if (MGMT_PORTS.has(p) || isManagementPort(String(p))) return { ok: false, reason: 'invalid-app-ports' };
  }
  return { ok: true, ports: [...appPorts] };
}

/** Resolve the activator source to its identity-bearing NetSource for THIS cloud — or null if it can't be locked to. */
function activatorNetSource(cloud: CloudProvider, src: ActivatorSourceV1 | undefined): NetSource | null {
  if (!src) return null;
  if (cloud === 'azure' && src.cloud === 'azure') {
    if ('asgIds' in src && src.asgIds.length > 0) return { kind: 'asg', ids: [...src.asgIds] };
    // CIDR fallback (fragile — survives no IP rotation) — still NEVER /0 (validateCidr rejects it)
    if ('publicIpCidr' in src && src.publicIpCidr && validateCidr(src.publicIpCidr).ok) {
      return { kind: 'cidr', value: src.publicIpCidr };
    }
    return null;
  }
  if (cloud === 'aws' && src.cloud === 'aws' && src.sgIds.length > 0) return { kind: 'sg', ids: [...src.sgIds] };
  if (cloud === 'gcp' && src.cloud === 'gcp' && src.tagsOrSas.length > 0) return { kind: 'tag-or-sa', values: [...src.tagsOrSas] };
  return null; // wrong-cloud source, or an empty identity → cannot lock down (fail closed)
}

/** A deterministic, reserved OUR-rule name (design §2.1) — the apply touches ONLY rules with this prefix. */
function ownedName(generation: NameGeneration, purpose: IntendedRuleV1['purpose'], boxShortId: string): string {
  return `${INSTALLED_NAMES[generation].azureRulePrefix}${purpose}-${boxShortId}`;
}

// Priorities (Azure/GCP, lower = evaluated first): activator allow BEFORE the deny-bypass, both above the deny-internet.
const PRIO_APP_ACTIVATOR_ALLOW = 200;
const PRIO_SSH_ALLOW = 210;
const PRIO_APP_DENY_BYPASS = 300; // below (higher number than) the activator allow so the allow wins for the activator
const PRIO_MGMT_DENY_INTERNET = 310;

/**
 * Compute the intended lockdown rule-set. `boxShortId` defaults to a stable short id so names are deterministic per
 * box; callers pass the box's short id. `generation` is that of the account the box belongs to: an existing account keeps
 * the rule names it already has. Pure — no I/O. Returns a discriminated result (never a half-built rule-set).
 */
export function computeIntendedRuleSet(
  cloud: CloudProvider,
  accessMode: AccessMode,
  activatorSource: ActivatorSourceV1 | undefined,
  appPorts: number[],
  mgmtPolicy: MgmtPolicyV1,
  generation: NameGeneration,
  boxShortId = 'box',
): IntendedRuleSetResultV1 {
  // 1) app surface must be well-formed (never lock the wrong surface, §3.1)
  const ports = validateAppPorts(appPorts);
  if (!ports.ok) return { ok: false, reason: 'invalid-app-ports', detail: 'app ports must be concrete non-management ports (1..65535, not 22/3389)' };
  const portStr = ports.ports.join(',');

  // 2) the activator must be onboarded with a lockable identity for THIS cloud (else fail closed — never open allow)
  const actSource = activatorNetSource(cloud, activatorSource);
  if (!actSource) {
    return { ok: false, reason: 'activator-not-onboarded', detail: 'no verified, lockable activator source for this account/cloud' };
  }

  // 3) the admin CIDR (public-mode SSH) must be valid if supplied — an over-broad /0 fails closed, never opens the world
  let sshSource: NetSource | null = null;
  if (accessMode === 'public') {
    if (mgmtPolicy.adminCidr != null) {
      const cidr = validateCidr(mgmtPolicy.adminCidr);
      if (!cidr.ok) {
        // an over-broad/garbage admin CIDR is NOT a permissive fallback — the un-buildable source set fails closed
        return { ok: false, reason: 'activator-not-onboarded', detail: `admin CIDR rejected — ${cidr.reason}` };
      }
      sshSource = { kind: 'cidr', value: mgmtPolicy.adminCidr };
    }
    // adminCidr == null → no ssh-allow rule (the box shows an "SSH open" badge until set); NEVER a /0 allow
  }

  const appAllow: IntendedRuleV1 = {
    purpose: 'app-activator-allow',
    protocol: 'tcp',
    port: portStr,
    source: actSource,
    access: 'Allow',
    priority: cloud === 'aws' ? null : PRIO_APP_ACTIVATOR_ALLOW,
    ownedRuleName: ownedName(generation, 'app-activator-allow', boxShortId),
  };

  // AWS: allow-only + default-deny invariant (NO synthetic deny — codex MAJOR #3)
  if (cloud === 'aws') {
    const allows: IntendedRuleV1[] = [appAllow];
    if (accessMode === 'public' && sshSource) {
      allows.push({
        purpose: 'ssh-allow', protocol: 'tcp', port: '22', source: sshSource, access: 'Allow',
        priority: null, ownedRuleName: ownedName(generation, 'ssh-allow', boxShortId),
      });
    }
    return {
      ok: true,
      ruleSet: {
        accessMode,
        enforcement: { kind: 'default-deny-invariant', allows, invariant: 'no-non-activator-ingress-allow-on-app-port' },
        expectsPublicIp: accessMode === 'public',
        modelVersion: ACCESS_MODEL_VERSION,
        guaranteeScope: 'network-reachability',
      },
    };
  }

  // Azure / GCP: explicit, priority-bearing deny-bypass (source = the ALL class `any`, NOT 0.0.0.0/0 or Internet)
  const rules: IntendedRuleV1[] = [appAllow];
  rules.push({
    purpose: 'app-deny-bypass',
    protocol: 'tcp',
    port: portStr,
    source: { kind: 'any' }, // the ALL class — beats VirtualNetwork/peered/other-ASG that an Internet-deny would miss (codex HIGH)
    access: 'Deny',
    priority: PRIO_APP_DENY_BYPASS,
    ownedRuleName: ownedName(generation, 'app-deny-bypass', boxShortId),
  });
  if (accessMode === 'public' && sshSource) {
    rules.push({
      purpose: 'ssh-allow', protocol: 'tcp', port: '22', source: sshSource, access: 'Allow',
      priority: PRIO_SSH_ALLOW, ownedRuleName: ownedName(generation, 'ssh-allow', boxShortId),
    });
  }
  // mgmt-deny-internet — RDP/SSH never open to the world (defense in depth beyond the scoped ssh-allow)
  rules.push({
    purpose: 'mgmt-deny-internet', protocol: 'tcp', port: '22,3389', source: { kind: 'any' }, access: 'Deny',
    priority: PRIO_MGMT_DENY_INTERNET, ownedRuleName: ownedName(generation, 'mgmt-deny-internet', boxShortId),
  });

  return {
    ok: true,
    ruleSet: {
      accessMode,
      enforcement: { kind: 'explicit-deny', rules },
      expectsPublicIp: accessMode === 'public',
      modelVersion: ACCESS_MODEL_VERSION,
      guaranteeScope: 'network-reachability',
    },
  };
}
