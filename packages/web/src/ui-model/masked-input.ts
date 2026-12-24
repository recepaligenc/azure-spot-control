import type React from 'react';

// Global §4.8 (format-known inputs assist the user): the GENERIC grouped-mask engine behind every
// format-known input — GUID (guid-input.ts), AWS 12-digit account id, HH:MM times. One engine so
// caret math, non-sticky Backspace/Delete over separators, and paste normalization behave
// identically everywhere (§1.4: per-field ad-hoc handlers drift).

export type Mask = {
  /** Character-group sizes, e.g. GUID [8,4,4,4,12] · HH:MM [2,2] · AWS id [12]. */
  groups: readonly number[];
  /** Separator auto-inserted between groups ('' for none). */
  separator: string;
  /** The characters that can appear in the VALUE (everything else is filtered): a character class regex WITHOUT flags, e.g. /[0-9a-f]/. */
  charset: RegExp;
  /** Fold case before filtering ('lower' for hex/gcp ids). */
  fold?: 'lower';
};

const total = (m: Mask) => m.groups.reduce((a, b) => a + b, 0);

/** The mask-relevant CONTENT of a raw input: case folded, non-charset characters dropped, capped
 *  at the mask's total length. */
export function maskContent(mask: Mask, raw: string): string {
  return maskContentAll(mask, raw).slice(0, total(mask));
}

/** Same, UNCAPPED — used to detect a paste whose content OVERFLOWS the format (a 64-hex secret
 *  pasted into a GUID field must not silently truncate into a plausible value, codex R2-1). */
export function maskContentAll(mask: Mask, raw: string): string {
  const folded = mask.fold === 'lower' ? raw.toLowerCase() : raw;
  const keep = new RegExp(mask.charset.source, 'g');
  return (folded.match(keep) ?? []).join('');
}

/** Canonical display form of `content` (already maskContent-clean): regrouped with the separator.
 *  A separator appears only once the NEXT group has content — no trailing separator while typing,
 *  which would make Backspace ambiguous. */
export function maskFormat(mask: Mask, content: string): string {
  if (!mask.separator) return content;
  const parts: string[] = [];
  let at = 0;
  for (const size of mask.groups) {
    if (at >= content.length) break;
    parts.push(content.slice(at, at + size));
    at += size;
  }
  return parts.join(mask.separator);
}

/** Caret index in `formatted` sitting just after the `count`-th content character (0 → 0; clamped)
 *  — so re-formatting never teleports the caret away from the character being edited. */
export function maskCaret(mask: Mask, formatted: string, count: number): number {
  if (count <= 0) return 0;
  let seen = 0;
  for (let i = 0; i < formatted.length; i++) {
    if (!mask.separator || formatted[i] !== mask.separator) seen += 1;
    if (seen === count) return i + 1;
  }
  return formatted.length;
}

export type MaskedChangeOpts = {
  /** Override content extraction (e.g. GUID token extraction from a pasted ARM path). */
  content?: (raw: string) => string;
  /** Override the UNCAPPED content count of the raw text (pairs with `content`): when a bounded
   *  token was extracted this should return exactly that token's content, else everything the
   *  charset matches — so an overflowing wrong-field paste is detectable. */
  contentAll?: (raw: string) => string;
  /** Called on a paste whose text did NOT normalize to exactly one complete valid value — too
   *  little (`kept < required`) OR too much (`pastedContent > required`, silent truncation) —
   *  §4.8: name it, don't silently keep gibberish. `dropped` counts inner characters the charset
   *  filtered out (outer whitespace and the mask's own separators excluded) — what VARIABLE-length
   *  types (username) key their hint on, since `kept < required` is normal for them. Called with
   *  null when a later change resolves the field (so the hint can clear). */
  onLossyPaste?: (info: { kept: number; required: number; pastedContent: number; dropped: number } | null) => void;
};

/** onChange for a masked TextInput: auto-format + caret preservation + non-sticky delete keys.
 *  `prev` is the field's current (already-formatted) state value; `apply` receives the next one.
 *  When a deletion removes ONLY a separator the formatter would re-insert, the content character
 *  BESIDE it is deleted instead (Backspace → the one before; forward Delete → the one after) —
 *  otherwise deletion would stick on every group boundary. */
export function maskedChange(mask: Mask, prev: string, apply: (value: string) => void, opts: MaskedChangeOpts = {}) {
  const contentOf = opts.content ?? ((raw: string) => maskContent(mask, raw));
  return (e: React.ChangeEvent<HTMLInputElement>) => {
    const el = e.currentTarget;
    const raw = el.value;
    const caret = el.selectionStart ?? raw.length;
    const inputType: string = (e.nativeEvent as InputEvent | undefined)?.inputType ?? '';
    let contentBefore = contentOf(raw.slice(0, caret)).length;
    const content = contentOf(raw);
    let next = maskFormat(mask, content);
    if (raw.length < prev.length && next === prev) {
      // The deletion removed only a separator — remove the content character beside it instead.
      if (inputType === 'deleteContentForward') {
        next = maskFormat(mask, content.slice(0, contentBefore) + content.slice(contentBefore + 1));
      } else {
        contentBefore = Math.max(0, contentBefore - 1);
        next = maskFormat(mask, content.slice(0, contentBefore) + content.slice(contentBefore + 1));
      }
    }
    apply(next);
    // AFTER apply: the apply callback clears the field's error on change; a lossy-paste hint set
    // here must survive that clear (updater-form state writes compose in order).
    if (opts.onLossyPaste) {
      const pasted = inputType === 'insertFromPaste' || raw.length - prev.length > 1;
      const required = total(mask);
      const kept = contentOf(next).length;
      const contentAllOf = opts.contentAll ?? ((r: string) => maskContentAll(mask, r));
      const pastedContent = contentAllOf(raw).length;
      const inner = raw.trim();
      const sepCount = mask.separator ? inner.split(mask.separator).length - 1 : 0;
      const dropped = Math.max(0, inner.length - contentAllOf(inner).length - sepCount);
      // Fire on: OVERFLOW (silent truncation would launder it) or an INCOMPLETE value that also
      // DROPPED inner characters (a wrong-shaped paste). A complete value whose paste merely shed
      // decoration (braces, dashes, labels) is clean; a clean-but-short paste is just a prefix.
      opts.onLossyPaste(pasted && (pastedContent > required || (kept < required && dropped > 0))
        ? { kept, required, pastedContent, dropped }
        : null);
    }
    const pos = maskCaret(mask, next, contentBefore);
    const schedule =
      typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame.bind(window)
        : (cb: () => void) => window.setTimeout(cb, 0);
    schedule(() => {
      if (el.isConnected && document.activeElement === el) {
        try {
          el.setSelectionRange(pos, pos);
        } catch {
          /* input momentarily not text-selectable — the value is already correct */
        }
      }
    });
  };
}

/** AWS account id: exactly 12 digits, no separators. */
export const AWS_ACCOUNT_MASK: Mask = { groups: [12], separator: '', charset: /[0-9]/ };
/** Username: mirror of the API register grammar (`auth.controller.ts` @Matches), 3–64 of A-Za-z0-9._@+- ; case-significant (no fold). */
export const USERNAME_MASK: Mask = { groups: [64], separator: '', charset: /[A-Za-z0-9._@+-]/ };
/** GCP project id: 6–30 of lowercase letters/digits/dashes (start/end rules stay submit-side). */
export const GCP_PROJECT_MASK: Mask = { groups: [30], separator: '', charset: /[a-z0-9-]/, fold: 'lower' };
// NOTE deliberately NO grouped mask for HH:MM times: a dumb [2,2] grouping would mangle the
// natural "9:30" typing shape into "93:0" (typed separators carry MEANING in times, unlike GUID
// dashes). Times get blur-normalization instead — see time-input.ts.
