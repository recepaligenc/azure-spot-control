import { computePosture, isOpenSource, isManagementPort, validateCidr } from './network-posture';
import type { NsgRule } from '@idlezero/contracts';

const rule = (over: Partial<NsgRule> = {}): NsgRule => ({ name: 'r', port: '22', source: '0.0.0.0/0', access: 'Allow', ...over });

describe('isOpenSource', () => {
  it.each(['0.0.0.0/0', '*', 'Internet', 'internet', '::/0'])('treats %s as the whole internet', (s) => {
    expect(isOpenSource(s)).toBe(true);
  });
  it.each(['203.0.113.0/24', '10.0.0.0/8', 'VirtualNetwork', '1.2.3.4/32'])('treats %s as scoped', (s) => {
    expect(isOpenSource(s)).toBe(false);
  });
  it('flags a MULTI-prefix source where ANY part is open (codex major)', () => {
    expect(isOpenSource('10.0.0.0/8,0.0.0.0/0')).toBe(true);
    expect(isOpenSource('10.0.0.0/8,192.168.0.0/16')).toBe(false);
  });
  it('does NOT flag an ASG-backed source (mapped to "(ASG)", not "*")', () => {
    expect(isOpenSource('(ASG)')).toBe(false);
  });
});

describe('isManagementPort', () => {
  it('flags SSH 22 and RDP 3389 and *', () => {
    expect(isManagementPort('22')).toBe(true);
    expect(isManagementPort('3389')).toBe(true);
    expect(isManagementPort('*')).toBe(true);
  });
  it('flags a range that spans a management port', () => {
    expect(isManagementPort('20-30')).toBe(true); // covers 22
    expect(isManagementPort('3000-4000')).toBe(true); // covers 3389
  });
  it('ignores non-management ports', () => {
    expect(isManagementPort('80')).toBe(false);
    expect(isManagementPort('8080')).toBe(false);
    expect(isManagementPort('100-200')).toBe(false);
  });
});

describe('computePosture', () => {
  it('exposed: public IP + an Allow management port open to the whole internet', () => {
    expect(computePosture({ publicIp: '1.2.3.4', bastion: false, nsgInbound: [rule()] })).toBe('exposed');
  });
  it('NOT exposed when the open rule is a NON-management port (e.g. 80)', () => {
    expect(computePosture({ publicIp: '1.2.3.4', bastion: false, nsgInbound: [rule({ port: '80' })] })).toBe('restricted');
  });
  it('NOT exposed when the management rule is scoped to a CIDR', () => {
    expect(computePosture({ publicIp: '1.2.3.4', bastion: false, nsgInbound: [rule({ source: '203.0.113.0/24' })] })).toBe('restricted');
  });
  it('reachability-aware: a PRIVATE-only VM with a wide-open NSG is bastion, not exposed', () => {
    expect(computePosture({ publicIp: null, bastion: true, nsgInbound: [rule()] })).toBe('bastion');
  });
  it('NOT exposed when the rule is a Deny even if open', () => {
    expect(computePosture({ publicIp: '1.2.3.4', bastion: false, nsgInbound: [rule({ access: 'Deny' })] })).toBe('restricted');
  });
});

describe('validateCidr', () => {
  it.each(['203.0.113.0/24', '10.0.0.0/8', '1.2.3.4/32'])('accepts %s', (s) => {
    expect(validateCidr(s).ok).toBe(true);
  });
  it.each(['0.0.0.0/0', '*', 'Internet', '::/0'])('rejects the whole-internet form %s', (s) => {
    expect(validateCidr(s).ok).toBe(false);
  });
  it('rejects an empty / malformed / out-of-range input', () => {
    expect(validateCidr('').ok).toBe(false);
    expect(validateCidr('not-a-cidr').ok).toBe(false);
    expect(validateCidr('999.1.1.1/24').ok).toBe(false); // bad octet
    expect(validateCidr('10.0.0.0/40').ok).toBe(false); // bad prefix
    expect(validateCidr('10.0.0.0/4').ok).toBe(false); // too broad
  });
  it('accepts a loose IPv6 CIDR', () => {
    expect(validateCidr('2001:db8::/48').ok).toBe(true);
  });
});
