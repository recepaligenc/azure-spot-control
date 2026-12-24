/**
 * PURE, dedicated cost-export CSV serializer (§3.6, O14) — NOT `auditToCsv` (that is AuditEntry-shaped). RFC-4180
 * (quote a field iff it has a quote/comma/CR/LF; escape an inner quote by doubling; CRLF-terminate records) PLUS
 * OWASP formula-injection hardening: a cell beginning =/+/-/@/tab (or whitespace-then-operator) is prefixed with
 * a leading apostrophe so it cannot execute when a SIEM/analyst opens the CSV in a spreadsheet. A failed read
 * exports as its STATUS string with an EMPTY actual cell — NEVER 0 (cost-honesty, O4). The rows are already
 * org-scoped, so no cross-org value can reach a cell.
 */
import type { CostExportRowV1 } from '../../../../contracts/src/m11-observability';

const COLUMNS: Array<keyof CostExportRowV1> = [
  'orgId', 'accountId', 'subscriptionId', 'accountShared', 'currency',
  'totalActual', 'managedActual', 'totalStatus', 'managedStatus',
  'totalPartial', 'managedPartial', 'partialReason',
  'storageSynced', 'storagePartial', 'hasStaticIp', 'osDiskGiB', 'dataDiskGiB', 'asOf',
];

// OWASP CSV/formula-injection lead chars: = + - @, a TAB/CR/LF, or whitespace THEN a formula operator.
function isCsvFormulaInjection(v: string): boolean {
  return /^[=+\-@\t\r\n]/.test(v) || /^\s+[=+\-@]/.test(v);
}

function escapeCsvField(value: string): string {
  let v = value;
  if (isCsvFormulaInjection(v)) v = `'${v}`; // prefix BEFORE quoting → the apostrophe lives inside the cell
  if (/["\n\r,]/.test(v)) v = `"${v.replace(/"/g, '""')}"`;
  return v;
}

/** Render a cell value: null/undefined → empty (a failed read's actual is BLANK, never 0). */
function cell(value: unknown): string {
  if (value == null) return '';
  return escapeCsvField(String(value));
}

export function costRowsToCsv(rows: CostExportRowV1[]): string {
  const header = COLUMNS.map((c) => escapeCsvField(c)).join(',');
  const lines = rows.map((r) => COLUMNS.map((c) => cell(r[c])).join(','));
  return [header, ...lines].join('\r\n') + '\r\n';
}
