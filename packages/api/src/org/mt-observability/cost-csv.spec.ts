import { costRowsToCsv } from './cost-csv';
import type { CostExportRowV1 } from '../../../../contracts/src/m11-observability';

// Behavior-named tests (§2 TDD) for the DEDICATED cost CSV serializer (O14). NOT auditToCsv (that is AuditEntry-
// shaped). RFC-4180 + OWASP formula-injection hardening: a cell beginning =/+/-/@/tab is neutralized with a
// leading apostrophe so it can't execute when a SIEM/analyst opens it in a spreadsheet.

const row = (over: Partial<CostExportRowV1> = {}): CostExportRowV1 => ({
  orgId: 'oeng',
  accountId: 'a1',
  subscriptionId: 'sub-1',
  accountShared: true,
  currency: 'USD',
  totalActual: 120.5,
  managedActual: 30,
  totalStatus: 'ok',
  managedStatus: 'ok',
  totalPartial: false,
  managedPartial: false,
  partialReason: null,
  storageSynced: true,
  storagePartial: false,
  hasStaticIp: true,
  osDiskGiB: 128,
  dataDiskGiB: 256,
  asOf: '2026-06-30T00:00:00Z',
  ...over,
});

describe('costRowsToCsv — RFC-4180 + formula-injection-hardened cost export', () => {
  it('emits a header row plus one CRLF-terminated record per cost row', () => {
    const csv = costRowsToCsv([row()]);
    const lines = csv.split('\r\n').filter(Boolean);
    expect(lines[0]).toContain('orgId');
    expect(lines[0]).toContain('totalStatus');
    expect(lines).toHaveLength(2);
    expect(csv.endsWith('\r\n')).toBe(true);
  });

  it('exports a failed read as its STATUS string and an EMPTY actual cell — never 0 (O4)', () => {
    const csv = costRowsToCsv([row({ totalStatus: 'forbidden', totalActual: null, managedStatus: 'unavailable', managedActual: null })]);
    const dataLine = csv.split('\r\n')[1];
    expect(dataLine).toContain('forbidden');
    expect(dataLine).toContain('unavailable');
    // the actual columns are empty, not 0
    expect(dataLine).not.toMatch(/(^|,)0(,|$)/);
  });

  it('neutralizes a leading-= formula-injection value with a leading apostrophe (O14)', () => {
    // an attacker-controlled-ish accountId beginning with = must not execute as a formula
    const csv = costRowsToCsv([row({ accountId: '=cmd|calc' })]);
    expect(csv).toContain("'=cmd|calc"); // prefixed BEFORE quoting → the apostrophe lives inside the cell
  });

  it('neutralizes +, -, @, and tab-leading formula values', () => {
    for (const bad of ['+1+1', '-2+3', '@SUM(A1)', '\t=evil']) {
      const csv = costRowsToCsv([row({ subscriptionId: bad })]);
      expect(csv).toContain(`'${bad}`);
    }
  });

  it('RFC-4180-escapes quotes, commas, and newlines (round-trip-safe)', () => {
    const csv = costRowsToCsv([row({ subscriptionId: 'a,b"c\nd' })]);
    expect(csv).toContain('"a,b""c\nd"');
  });

  it('never emits a raw cross-org nonce in any cell (the rows are already org-scoped)', () => {
    const csv = costRowsToCsv([row()]);
    expect(csv).not.toMatch(/n[0-9a-f]{24}/);
  });
});
