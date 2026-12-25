/**
 * The PURE drift check (§3.6 — no I/O). `diffRuleSet(observed, intended) → DriftReport` is the ANTI-BYPASS
 * VERIFICATION: a POSITIVE per-source-class default-deny proof over the EFFECTIVE, applicable, identity-bearing rules
 * (design §2.2, codex HIGH ×2). It does NOT trust any single deny rule's tag — it SIMULATES the cloud's rule
 * evaluation for "a packet to the app port from each non-activator source class" and proves it is dropped.
 *
 * Fail-closed (design §2/§4 "drift false-trust"): an unread/forbidden observe is `unknown`, NEVER `conformant`; an
 * un-proven blast radius is `cannot-lock-down` (treated as SHARED, never single-box). Status precedence (design
 * §2.2.1): bypass-open > mgmt-exposed > over-broad/missing-rule > foreign-rule > conformant.
 *
 * Raw-detail confinement (codex MAJOR #2): when ownership is NOT proven single-box+this-org (or status is a
 * shared/foreign case), findings carry ONLY the category `kind` — the raw ruleName/source detail is dropped, so a
 * cross-org/unmanaged topology leak is structurally impossible even to an org-admin of the observing org.
 */
import { INSTALLED_NAMES, NAME_GENERATIONS } from '../../azure/ownership-names';
import { isOpenSource, isManagementPort } from '../../azure/network-posture';
import type {
  AccessEventReason,
  AccessDriftFindingV1,
  AccessDriftReportV1,
  AccessDriftStatus,
  IntendedRuleSetV1,
  NetSource,
  ObservedNetworkV1,
  ObservedRuleV1,
  RuleSetOwnershipV1,
} from '../../../../contracts/src/m10-access-modes';

export interface DiffOptions {
  reason: AccessEventReason; // the observe outcome — gates the fail-closed statuses
  orgNonce?: string; // when provided, the rule-container's nonce must match for ownership to be proven
}

/** The set of source CLASSES the (b) per-source-class simulation proves are denied (every non-activator class). */
type SourceClassLabel = string;

/** Is the rule-container provably single-box + this-org (drives the apply gate + raw-detail confinement)? */
function ownershipProven(own: RuleSetOwnershipV1, orgNonce?: string): boolean {
  switch (own.cloud) {
    case 'azure':
      return own.nsgScope === 'nic' && own.nsgManaged && own.nsgOrgNonce != null && (orgNonce == null || own.nsgOrgNonce === orgNonce);
    case 'aws':
      // dedicated SG ⇔ count===1; null ⇒ unproven ⇒ shared (codex MAJOR #5)
      return own.sgManaged && own.sgOrgNonce != null && own.attachedInstanceCount === 1 && (orgNonce == null || own.sgOrgNonce === orgNonce);
    case 'gcp':
      return own.labelManaged && own.labelOrgNonce != null && own.targetTagExclusive === true && (orgNonce == null || own.labelOrgNonce === orgNonce);
  }
}

/** The shared-container finding kind per cloud (when ownership is NOT proven). */
function sharedFindingKind(own: RuleSetOwnershipV1): AccessDriftFindingV1['kind'] {
  return own.cloud === 'azure' ? 'shared-nsg' : own.cloud === 'aws' ? 'shared-sg' : 'shared-firewall';
}

/** The activator source the intended set locks to (the app-activator-allow's source). */
function intendedActivatorSource(intended: IntendedRuleSetV1): NetSource | null {
  const rules = intended.enforcement.kind === 'explicit-deny' ? intended.enforcement.rules : intended.enforcement.allows;
  return rules.find((r) => r.purpose === 'app-activator-allow')?.source ?? null;
}

/** The intended app ports (the surface the anti-bypass guards). */
function intendedAppPorts(intended: IntendedRuleSetV1): string {
  const rules = intended.enforcement.kind === 'explicit-deny' ? intended.enforcement.rules : intended.enforcement.allows;
  return rules.find((r) => r.purpose === 'app-activator-allow')?.port ?? '';
}

/** Two identity-bearing sources match by IDENTITY (not the lossy "(ASG)" literal). */
function sourceMatches(a: NetSource, b: NetSource): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'any': return true;
    case 'cidr': return a.value === (b as { value: string }).value;
    case 'service-tag': return a.value === (b as { value: string }).value;
    case 'asg': return setEq(a.ids, (b as { ids: string[] }).ids);
    case 'sg': return setEq(a.ids, (b as { ids: string[] }).ids);
    case 'tag-or-sa': return setEq(a.values, (b as { values: string[] }).values);
  }
}
function setEq(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((x) => s.has(x));
}

/**
 * A candidate source CLASS the per-source-class proof tests. CRUCIAL (codex blocker): a class is a CONCRETE source
 * IDENTITY (this specific ASG id / SG id / tag value / CIDR / service-tag), NOT the source KIND. Collapsing all ASGs
 * to one "asg" class let a Deny for ASG-A mark the class decided and HIDE a later Allow for an attacker ASG-B — a
 * non-activator source judged conformant. So each distinct identity is its own class, plus the catch-all `*` packet.
 */
interface SourceClass {
  label: SourceClassLabel; // a category label for the finding (never raw container detail)
  src: NetSource; // the concrete identity (single-id) this class represents
}

/** The distinct, single-identity NetSources a rule's source contributes (a multi-id rule expands per id). */
function sourceIdentities(src: NetSource): NetSource[] {
  switch (src.kind) {
    case 'any': return [{ kind: 'any' }];
    case 'cidr': return [{ kind: 'cidr', value: src.value }];
    case 'service-tag': return [{ kind: 'service-tag', value: src.value }];
    case 'asg': return src.ids.map((id) => ({ kind: 'asg', ids: [id] }));
    case 'sg': return src.ids.map((id) => ({ kind: 'sg', ids: [id] }));
    case 'tag-or-sa': return src.values.map((v) => ({ kind: 'tag-or-sa', values: [v] }));
  }
}

/**
 * Does the activator source CONTAIN this single candidate identity (codex round-2)? A multi-id activator `{asg:[A,B]}`
 * CONTAINS the single identities `{asg:[A]}` and `{asg:[B]}` — so when `sourceIdentities()` expands an observed
 * activator allow into single-id classes, each is correctly recognized as the activator's own (not a non-activator
 * offender, and a reachable activator path), not just on an exact set-equality match.
 */
function activatorContains(activator: NetSource, candidate: NetSource): boolean {
  if (sourceMatches(activator, candidate)) return true;
  if (activator.kind !== candidate.kind) return false;
  switch (candidate.kind) {
    case 'asg': return activator.kind === 'asg' && candidate.ids.every((id) => activator.ids.includes(id));
    case 'sg': return activator.kind === 'sg' && candidate.ids.every((id) => activator.ids.includes(id));
    case 'tag-or-sa': return activator.kind === 'tag-or-sa' && candidate.values.every((v) => activator.values.includes(v));
    default: return false; // any/cidr/service-tag have no multi-id expansion — exact match already handled above
  }
}

/** A category label for a single source identity (a category for the finding — NOT raw container detail). */
function sourceClassLabel(src: NetSource): SourceClassLabel {
  switch (src.kind) {
    case 'any': return '*';
    case 'cidr': return src.value;
    case 'service-tag': return src.value;
    case 'asg': return 'asg';
    case 'sg': return 'sg';
    case 'tag-or-sa': return 'tag-or-sa';
  }
}

/**
 * Does an effective `rule` MATCH a packet from candidate source `cls` (cloud rule-evaluation semantics)? A `*`/ALL
 * rule matches EVERY class; an identity rule matches a class iff it contains that identity (so an `any` Deny correctly
 * decides VirtualNetwork/peered/other-ASG too, and a Deny for ASG-A does NOT decide ASG-B).
 */
function ruleMatchesClass(rule: ObservedRuleV1, cls: NetSource): boolean {
  if (rule.source.kind === 'any') return true; // the ALL class rule covers every source class
  if (cls.kind === 'any') return false; // only an `any` rule matches the catch-all `*` packet
  if (rule.source.kind !== cls.kind) return false;
  switch (cls.kind) {
    case 'cidr': return rule.source.kind === 'cidr' && rule.source.value === cls.value;
    case 'service-tag': return rule.source.kind === 'service-tag' && rule.source.value === cls.value;
    case 'asg': return rule.source.kind === 'asg' && cls.ids.every((id) => rule.source.kind === 'asg' && rule.source.ids.includes(id));
    case 'sg': return rule.source.kind === 'sg' && cls.ids.every((id) => rule.source.kind === 'sg' && rule.source.ids.includes(id));
    case 'tag-or-sa': return rule.source.kind === 'tag-or-sa' && cls.values.every((v) => rule.source.kind === 'tag-or-sa' && rule.source.values.includes(v));
  }
}

/** Does an observed rule's destination apply to this box's app surface (re-asserted from boxIdentity, defense in depth)? */
function destAppliesToBox(rule: ObservedRuleV1, box: ObservedNetworkV1['boxIdentity']): boolean {
  switch (rule.dest.kind) {
    case 'any': return true;
    case 'cidr': return true; // observe() already pre-filtered; trust the pre-filter for a dest CIDR (no in-pure CIDR-contains here)
    case 'asg': return rule.dest.ids.some((id) => box.nicAsgIds.includes(id));
    case 'tag-or-sa': return rule.dest.values.some((v) => box.tagsOrSas.includes(v));
  }
}

/** Does the observed rule's PROTOCOL reach the TCP app surface? (the app port is TCP; a UDP/ICMP rule is a different
 *  protocol and must NOT be conflated with the TCP app port — neither a false bypass nor a false satisfy, codex MAJOR). */
function ruleProtoHitsApp(rule: ObservedRuleV1): boolean {
  return rule.protocol === 'tcp' || rule.protocol === '*';
}

/** Does the observed rule target the app port(s)? (the intended app port string, possibly multi-port). */
function rulePortHitsApp(rule: ObservedRuleV1, appPorts: string): boolean {
  if (rule.port === '*') return true;
  const wanted = appPorts.split(',').map((p) => p.trim());
  const have = rule.port.split(',').map((p) => p.trim());
  // a range or a wildcard would be widened by observe(); here exact / overlap membership
  return wanted.some((w) => have.includes(w) || rangeCovers(rule.port, Number(w)));
}
function rangeCovers(portSpec: string, want: number): boolean {
  return portSpec.split(',').some((part) => {
    const m = /^(\d+)\s*-\s*(\d+)$/.exec(part.trim());
    if (!m) return false;
    return Number(m[1]) <= want && want <= Number(m[2]);
  });
}

/**
 * The set of NON-activator candidate source classes the (b) proof must test: every distinct concrete source IDENTITY
 * appearing in the app rules (each ASG id, SG id, tag, CIDR, service-tag) that is NOT the activator, PLUS the catch-all
 * `*`/ALL packet (the worst case — a source no rule names but a default could permit). Identity-bearing, never
 * collapsed by kind (codex blocker).
 */
function candidateSourceClasses(appRules: ObservedRuleV1[], activatorSource: NetSource): SourceClass[] {
  const out: SourceClass[] = [];
  const seen = new Set<string>();
  const add = (src: NetSource) => {
    if (activatorContains(activatorSource, src)) return; // the activator's own identity (incl. one id of a multi-id activator) is allowed by design
    const key = `${src.kind}:${sourceKey(src)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ label: sourceClassLabel(src), src });
  };
  add({ kind: 'any' }); // the catch-all packet is ALWAYS tested (a default/broad rule could open it)
  for (const r of appRules) for (const id of sourceIdentities(r.source)) add(id);
  return out;
}

/** A stable identity key for de-duping candidate classes (single-id sources). */
function sourceKey(src: NetSource): string {
  switch (src.kind) {
    case 'any': return '*';
    case 'cidr': return src.value;
    case 'service-tag': return src.value;
    case 'asg': return src.ids.join('|');
    case 'sg': return src.ids.join('|');
    case 'tag-or-sa': return src.values.join('|');
  }
}

/**
 * The §2.2(b) POSITIVE per-source-class proof, simulating the cloud's rule evaluation. For EVERY non-activator
 * candidate source class, the FIRST effective rule (by priority) that MATCHES a packet from that class must be a Deny
 * (or there is no matching rule at all → default-deny). If the first match is an Allow, that class wins a bypass.
 * `any`/ALL rules match every class (so an `any` Deny correctly denies VirtualNetwork/peered/other-ASG); an identity
 * rule matches only its identities (so a Deny for ASG-A does NOT decide ASG-B — the codex blocker). Returns the
 * offending classes that win an Allow (empty = locked down on the app port).
 */
function bypassingSourceClasses(
  appRules: ObservedRuleV1[],
  activatorSource: NetSource,
): { class: SourceClassLabel; ruleName: string; source: NetSource }[] {
  const sorted = [...appRules].sort((a, b) => a.priority - b.priority); // lower priority = evaluated first
  const offenders: { class: SourceClassLabel; ruleName: string; source: NetSource }[] = [];
  for (const cls of candidateSourceClasses(appRules, activatorSource)) {
    const first = sorted.find((rule) => ruleMatchesClass(rule, cls.src));
    if (first && first.access === 'Allow') {
      offenders.push({ class: cls.label, ruleName: first.name, source: first.source });
    }
  }
  return offenders;
}

/**
 * The activator packet is reachable iff, for EACH concrete activator identity (a multi-id activator `{asg:[A,B]}` is
 * tested per id — codex round-2), the FIRST effective rule (by priority) matching a packet from that identity is an
 * Allow. A higher-priority `any` Deny that BLOCKS the activator means even the activator has no path (the lockdown is
 * broken). Simulated, not "some activator allow exists" (codex MAJOR). All activator identities must be reachable.
 */
function activatorReachable(appRules: ObservedRuleV1[], activatorSource: NetSource): boolean {
  const sorted = [...appRules].sort((a, b) => a.priority - b.priority);
  const identities = sourceIdentities(activatorSource);
  return identities.every((idn) => {
    const first = sorted.find((rule) => ruleMatchesClass(rule, idn));
    return !!first && first.access === 'Allow';
  });
}

/**
 * Compute the drift report. Pure. The order of checks encodes the status precedence + the fail-closed gates.
 */
export function diffRuleSet(observed: ObservedNetworkV1, intended: IntendedRuleSetV1, opts: DiffOptions): AccessDriftReportV1 {
  const version = intended.modelVersion;
  const proven = ownershipProven(observed.ruleSetOwnership, opts.orgNonce);

  // Build a report with raw-detail confinement applied at the boundary (drop raw fields when not proven).
  const finalize = (status: AccessDriftStatus, rawFindings: AccessDriftFindingV1[]): AccessDriftReportV1 => {
    const confine = !proven || status === 'cannot-lock-down' || status === 'foreign-rule';
    const findings = rawFindings.map((f) =>
      confine ? { kind: f.kind, ...(f.sourceClass ? { sourceClass: f.sourceClass } : {}) } : f,
    );
    return { status, findings, intendedVersion: version, ownershipProven: proven };
  };

  // 1) FAIL-CLOSED observe reasons — an unread/forbidden NSG is NEVER conformant (drift false-trust threat)
  if (opts.reason === 'observe-forbidden' || opts.reason === 'observe-unavailable') {
    return finalize('unknown', [{ kind: 'observe-failed' }]);
  }
  if (opts.reason === 'activator-not-onboarded') {
    return finalize('cannot-lock-down', [{ kind: 'activator-not-onboarded' }]);
  }
  if (opts.reason === 'invalid-app-ports') {
    return finalize('invalid-app-ports', [{ kind: 'invalid-app-ports' }]);
  }
  if (opts.reason === 'shared-rule-container') {
    return finalize('cannot-lock-down', [{ kind: sharedFindingKind(observed.ruleSetOwnership) }]);
  }

  // 2) BLAST-RADIUS gate — an un-proven (shared/subnet/unmanaged/other-org/null-count) container cannot be locked down
  if (!proven) {
    return finalize('cannot-lock-down', [{ kind: sharedFindingKind(observed.ruleSetOwnership) }]);
  }

  const activatorSource = intendedActivatorSource(intended);
  const appPorts = intendedAppPorts(intended);
  const findings: AccessDriftFindingV1[] = [];

  // The app-surface rules (TCP protocol AND dest applies to this box AND hits the app port).
  const appRules = observed.inbound.filter(
    (r) => r.direction === 'inbound' && ruleProtoHitsApp(r) && destAppliesToBox(r, observed.boxIdentity) && rulePortHitsApp(r, appPorts),
  );

  // (a) is the activator REACHABLE — the FIRST matching rule for the activator packet is an Allow (a higher-priority
  // `any` Deny that blocks the activator means even the activator has no path → not conformant, codex MAJOR)?
  const hasActivatorAllow = activatorSource ? activatorReachable(appRules, activatorSource) : false;

  // (b) the POSITIVE per-source-class default-deny proof — any non-activator source winning an Allow = bypass.
  const offenders = activatorSource ? bypassingSourceClasses(appRules, activatorSource) : [];

  // (c) public-IP present (public) / absent (private)
  const publicIpOk = intended.expectsPublicIp ? observed.hasPublicIp : !observed.hasPublicIp;

  // mgmt-exposed: SSH/RDP open to the whole internet (independent of the app-port lockdown)
  const mgmtExposed = observed.inbound.some(
    (r) => r.access === 'Allow' && r.direction === 'inbound' && isManagementPort(r.port) && sourceIsOpen(r.source),
  );

  // ---- status precedence: bypass-open > mgmt-exposed > over-broad/missing-rule > foreign-rule > conformant ----

  // bypass-open (the dangerous one): any non-activator source wins an Allow on the app port
  if (offenders.length > 0) {
    for (const o of offenders) {
      findings.push({ kind: 'app-bypass-allow', sourceClass: o.class, ruleName: o.ruleName, observedSource: sourceClassLabel(o.source), port: appPorts });
    }
    if (!publicIpOk) findings.push({ kind: 'public-ip-mismatch' });
    return finalize('bypass-open', findings);
  }

  // mgmt-exposed
  if (mgmtExposed) {
    findings.push({ kind: 'mgmt-open-internet', port: '22,3389' });
    return finalize('mgmt-exposed', findings);
  }

  // missing-rule: no activator-allow at all on the app port → the app port has no legit path (and is closed/inaccessible)
  if (!hasActivatorAllow) {
    findings.push({ kind: 'activator-allow-missing', port: appPorts });
    if (!publicIpOk) findings.push({ kind: 'public-ip-mismatch' });
    return finalize('missing-rule', findings);
  }

  // public-IP mismatch (no bypass, but the access-mode invariant is violated)
  if (!publicIpOk) {
    findings.push({ kind: 'public-ip-mismatch' });
    return finalize('missing-rule', findings);
  }

  // foreign-rule (informational): a non-default rule that carries neither of our rule prefixes (surfaced, never auto-deleted)
  const foreign = observed.inbound.filter(
    (r) => !NAME_GENERATIONS.some((g) => r.name.startsWith(INSTALLED_NAMES[g].azureRulePrefix)) && !observed.providerDefaultRuleNames.includes(r.name),
  );
  if (foreign.length > 0) {
    for (const r of foreign) findings.push({ kind: 'foreign-rule', ruleName: r.name });
    return finalize('foreign-rule', findings);
  }

  // conformant — the activator is the ONLY path to the app port, mgmt is not internet-open, public-IP invariant holds
  return finalize('conformant', []);
}

/** A source that is the whole-internet (the ALL class or an open CIDR) — for the mgmt-exposed check. */
function sourceIsOpen(src: NetSource): boolean {
  if (src.kind === 'any') return true;
  if (src.kind === 'cidr') return isOpenSource(src.value);
  if (src.kind === 'service-tag') return src.value.toLowerCase() === 'internet';
  return false;
}
