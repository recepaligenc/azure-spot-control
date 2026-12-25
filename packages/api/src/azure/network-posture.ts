// Pure network-posture domain logic (§3.6 — no I/O, trivially unit-testable). The
// AzureNetworkService maps real Azure NSG/NIC data into these shapes and calls these
// helpers; the mock layer mirrors the same rules so design ↔ real stay consistent.
import type { NsgRule, VmNetwork } from '@idlezero/contracts';

// Azure's "whole internet" source forms (codex: not just 0.0.0.0/0 — also *, Internet, IPv6 ::/0).
const OPEN_SOURCES = ['0.0.0.0/0', '*', 'internet', '::/0'];
// A rule's source may be MULTI-prefix (joined with ','), e.g. "0.0.0.0/0,10.0.0.0/8" — it's open if ANY
// part is the whole internet (codex: a multi-source rule with one open prefix was falsely deemed scoped).
export const isOpenSource = (s: string): boolean =>
  s.split(',').some((part) => OPEN_SOURCES.includes(part.trim().toLowerCase()));

// Remote-management ports (codex: posture must consider RDP 3389, not only SSH 22). '*' / a range
// that spans a mgmt port counts. A bare numeric range is treated conservatively as covering one.
const MGMT_PORTS = ['22', '3389'];
export function isManagementPort(port: string): boolean {
  const p = port.trim();
  if (p === '*') return true;
  return p.split(',').some((part) => {
    const t = part.trim();
    if (MGMT_PORTS.includes(t)) return true;
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(t);
    if (range) {
      const lo = Number(range[1]);
      const hi = Number(range[2]);
      return MGMT_PORTS.some((m) => Number(m) >= lo && Number(m) <= hi);
    }
    return false;
  });
}

/**
 * Posture is reachability-aware (codex): a VM is 'exposed' only when it has a PUBLIC IP *and* an
 * inbound Allow rule opens a management port to the whole internet. A private-only VM (no public IP)
 * is reached via Bastion/VPN → 'bastion', regardless of NSG breadth. Otherwise 'restricted'.
 */
export function computePosture(net: { publicIp: string | null; bastion: boolean; nsgInbound: NsgRule[] }): VmNetwork['posture'] {
  if (!net.publicIp && net.bastion) return 'bastion';
  const exposedMgmt = net.nsgInbound.some(
    (r) => r.access === 'Allow' && isOpenSource(r.source) && isManagementPort(r.port),
  );
  return net.publicIp && exposedMgmt ? 'exposed' : 'restricted';
}

/**
 * Validate a source CIDR before it is written to a real NSG (a typo can lock the operator out, and
 * "restricting" to a /0 is no restriction). Rejects the whole-internet forms and absurd prefixes.
 * Intentionally strict-but-simple: IPv4 a.b.c.d/n (8≤n≤32) or a loose IPv6 ::/n (16≤n≤128).
 */
export function validateCidr(input: string): { ok: boolean; reason?: string } {
  const s = (input ?? '').trim();
  if (!s) return { ok: false, reason: 'empty' };
  if (isOpenSource(s)) return { ok: false, reason: 'too broad — that is the whole internet' };

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(s);
  if (v4) {
    const octets = [v4[1], v4[2], v4[3], v4[4]].map(Number);
    const prefix = Number(v4[5]);
    if (octets.some((o) => o > 255)) return { ok: false, reason: 'invalid octet' };
    if (prefix > 32) return { ok: false, reason: 'invalid prefix (>32)' };
    if (prefix < 8) return { ok: false, reason: 'too broad (prefix <8)' };
    return { ok: true };
  }
  if (s.includes(':') && /^[0-9a-fA-F:]+\/\d{1,3}$/.test(s)) {
    const prefix = Number(s.split('/')[1]);
    if (prefix > 128) return { ok: false, reason: 'invalid prefix (>128)' };
    if (prefix < 16) return { ok: false, reason: 'too broad (prefix <16)' };
    return { ok: true };
  }
  return { ok: false, reason: 'not a CIDR (expected a.b.c.d/n or ::/n)' };
}
