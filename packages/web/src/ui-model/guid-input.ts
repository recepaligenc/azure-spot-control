import { maskCaret, maskContent, maskContentAll, maskedChange, maskFormat, type Mask, type MaskedChangeOpts } from './masked-input';

// Global §4.8 (format-known inputs assist the user, design/UI-CONSISTENCY.md §5): a GUID field
// inserts its own structural dashes, folds case, and normalizes every common copied decoration
// ({braces}, quotes, urn:uuid:, whitespace, a full ARM resource path) — the operator is never
// made to type the format. GUID specializations of the shared masked-input engine (§1.4).

/** Canonical GUID grouping: 8-4-4-4-12 lowercase hex. */
export const GUID_GROUPS = [8, 4, 4, 4, 12] as const;
export const GUID_MASK: Mask = { groups: GUID_GROUPS, separator: '-', charset: /[0-9a-f]/, fold: 'lower' };

// BOTH token shapes demand boundaries (codex R3-1): without them `ffff<guid>` / `<guid>-ffff`
// would extract a plausible GUID out of an over-long blob and dodge the overflow hint.
const DASHED_GUID = /(?<![0-9a-fA-F-])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![0-9a-fA-F-])/;
const BARE_GUID = /(?<![0-9a-zA-Z-])[0-9a-fA-F]{32}(?![0-9a-zA-Z-])/;

/** The hex CONTENT of a raw input. A pasted blob may carry its GUID inside other hex-lettered text
 *  (an ARM path's `subscriptions` contributes b/c/d/e… — filtering the WHOLE string would fabricate
 *  a wrong-but-valid-looking id, codex R1-1), so a BOUNDED GUID token is EXTRACTED when one exists;
 *  only then fall back to the filter-everything view, which is right for keystroke typing. */
export function guidHex(raw: string): string {
  const dashed = DASHED_GUID.exec(raw);
  if (dashed) return dashed[0].toLowerCase().replace(/-/g, '');
  const bare = BARE_GUID.exec(raw);
  if (bare) return bare[0].toLowerCase();
  // `urn:uuid:` must go BEFORE the filter — its trailing `d` is a hex letter and would leak in.
  return maskContent(GUID_MASK, raw.replace(/urn:uuid:/gi, ''));
}

/** Canonical display form of whatever GUID content `raw` holds so far (partial values get dashes
 *  only between completed groups — no trailing dash). */
export function formatGuidInput(raw: string): string {
  return maskFormat(GUID_MASK, guidHex(raw));
}

/** Caret index in `formatted` sitting just after the `hexCount`-th hex digit. */
export function guidCaret(formatted: string, hexCount: number): number {
  return maskCaret(GUID_MASK, formatted, hexCount);
}

/** Uncapped counterpart of guidHex for lossy-paste detection: a bounded token counts as exactly
 *  itself; otherwise EVERY hex character counts, so a 64-hex secret pasted into a GUID field
 *  registers as overflow instead of silently truncating into a plausible value (codex R2-1). */
function guidHexAll(raw: string): string {
  if (DASHED_GUID.test(raw) || BARE_GUID.test(raw)) return guidHex(raw);
  return maskContentAll(GUID_MASK, raw.replace(/urn:uuid:/gi, ''));
}

/** onChange for a GUID TextInput: auto-format + caret preservation + non-sticky Backspace/Delete
 *  over auto-inserted dashes + optional lossy-paste feedback (see maskedChange). */
export function guidChange(prev: string, apply: (value: string) => void, onLossyPaste?: MaskedChangeOpts['onLossyPaste']) {
  return maskedChange(GUID_MASK, prev, apply, { content: guidHex, contentAll: guidHexAll, onLossyPaste });
}
