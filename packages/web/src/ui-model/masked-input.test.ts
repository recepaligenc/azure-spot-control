import { describe, expect, it } from 'vitest';
import { AWS_ACCOUNT_MASK, GCP_PROJECT_MASK, maskCaret, maskContent, maskedChange, maskFormat, USERNAME_MASK, type Mask } from './masked-input';

const PAIRS: Mask = { groups: [2, 2], separator: ':', charset: /[0-9]/ };

describe('mask engine — content/format/caret', () => {
  it('maskContent filters to the charset, folds case when asked, and caps at the mask total', () => {
    expect(maskContent(AWS_ACCOUNT_MASK, 'Account 1234-5678-9012!')).toBe('123456789012');
    expect(maskContent(AWS_ACCOUNT_MASK, '9'.repeat(20))).toBe('9'.repeat(12));
    expect(maskContent(GCP_PROJECT_MASK, 'My-Project-123')).toBe('my-project-123');
  });

  it('USERNAME_MASK mirrors the API register grammar: keeps A-Za-z0-9._@+- (case-significant), drops the rest, caps at 64', () => {
    expect(maskContent(USERNAME_MASK, 'Ali Genc!')).toBe('AliGenc'); // space + ! are impossible → filtered
    expect(maskContent(USERNAME_MASK, 'user.name_1@corp+x-y')).toBe('user.name_1@corp+x-y'); // full allowed set survives
    expect(maskContent(USERNAME_MASK, 'a'.repeat(70))).toBe('a'.repeat(64));
  });

  it('maskFormat inserts a separator only once the next group has content', () => {
    expect(maskFormat(PAIRS, '1')).toBe('1');
    expect(maskFormat(PAIRS, '12')).toBe('12');
    expect(maskFormat(PAIRS, '123')).toBe('12:3');
    expect(maskFormat(PAIRS, '')).toBe('');
  });

  it('maskCaret lands after the Nth content character, skipping separators', () => {
    expect(maskCaret(PAIRS, '12:34', 2)).toBe(2);
    expect(maskCaret(PAIRS, '12:34', 3)).toBe(4);
    expect(maskCaret(PAIRS, '12', 99)).toBe(2);
  });
});

// Handler-level tests (codex R1-7): drive maskedChange against a REAL attached+focused input so
// caret preservation and the delete-key paths are exercised, not just the pure functions.
type ChangeEv = Parameters<ReturnType<typeof maskedChange>>[0];
function drive(mask: Mask, prev: string, raw: string, caret: number, inputType?: string, onLossyPaste?: (i: { kept: number; required: number; pastedContent: number; dropped: number } | null) => void) {
  const el = document.createElement('input');
  document.body.appendChild(el);
  el.focus();
  el.value = raw;
  el.setSelectionRange(caret, caret);
  let applied = prev;
  const handler = maskedChange(mask, prev, (v) => { applied = v; el.value = v; }, { onLossyPaste });
  handler({ currentTarget: el, nativeEvent: { inputType: inputType ?? 'insertText' } } as unknown as ChangeEv);
  return { el, applied: () => applied };
}
const settle = () => new Promise((r) => setTimeout(r, 40));

describe('maskedChange — editing behavior on a real input', () => {
  it('typing past a group boundary auto-inserts the separator and keeps the caret at the end', async () => {
    const d = drive(PAIRS, '12', '123', 3);
    expect(d.applied()).toBe('12:3');
    await settle();
    expect(d.el.selectionStart).toBe(4);
  });

  it('Backspace over an auto-inserted separator deletes the character BEFORE it (never sticks)', async () => {
    // '12:3' with caret after ':', Backspace removes the ':' → raw '123', caret 2
    const d = drive(PAIRS, '12:3', '123', 2, 'deleteContentBackward');
    expect(d.applied()).toBe('13'); // the '2' before the separator went too
    await settle();
    expect(d.el.selectionStart).toBe(1);
  });

  it('forward Delete over an auto-inserted separator deletes the character AFTER it', async () => {
    // '12:3' with caret before ':', Delete removes the ':' → raw '123', caret still 2
    const d = drive(PAIRS, '12:3', '123', 2, 'deleteContentForward');
    expect(d.applied()).toBe('12'); // the '3' after the separator went
    await settle();
    expect(d.el.selectionStart).toBe(2);
  });

  it('select-all + type-over replaces the whole value without a lossy-paste hint', () => {
    const hints: Array<{ kept: number; required: number; pastedContent: number; dropped: number } | null> = [];
    const d = drive(PAIRS, '12:34', '9', 1, 'insertText', (i) => hints.push(i));
    expect(d.applied()).toBe('9');
    expect(hints).toEqual([null]); // shrinking change is not a paste
  });

  it('a paste that does NOT amount to a complete value reports a lossy-paste hint; a complete one clears it', () => {
    const hints: Array<{ kept: number; required: number; pastedContent: number; dropped: number } | null> = [];
    drive(AWS_ACCOUNT_MASK, '', 'oops wrong field', 16, 'insertFromPaste', (i) => hints.push(i));
    expect(hints).toEqual([{ kept: 0, required: 12, pastedContent: 0, dropped: 16 }]);
    const d = drive(AWS_ACCOUNT_MASK, '', 'id: 1234 5678 9012', 18, 'insertFromPaste', (i) => hints.push(i));
    expect(d.applied()).toBe('123456789012');
    expect(hints[1]).toBeNull();
  });

  it('a VARIABLE-length field paste that DROPS inner characters is lossy even though short-is-valid (codex R4v2-2)', () => {
    const hints: Array<{ kept: number; required: number; pastedContent: number; dropped: number } | null> = [];
    const d = drive(USERNAME_MASK, '', 'alice smith!', 12, 'insertFromPaste', (i) => hints.push(i));
    expect(d.applied()).toBe('alicesmith');
    expect(hints).toEqual([{ kept: 10, required: 64, pastedContent: 10, dropped: 2 }]); // space + ! removed → NAMED
    // …but a clean short paste is just a valid prefix — no hint (min-length is submit's job)
    drive(USERNAME_MASK, '', 'ab', 2, 'insertFromPaste', (i) => hints.push(i));
    expect(hints[1]).toBeNull();
  });

  it('a paste whose content OVERFLOWS the format is lossy too — silent truncation must not launder it (codex R2-1)', () => {
    const hints: Array<{ kept: number; required: number; pastedContent: number; dropped: number } | null> = [];
    const d = drive(AWS_ACCOUNT_MASK, '', '12345678901234', 14, 'insertFromPaste', (i) => hints.push(i));
    expect(d.applied()).toBe('123456789012'); // salvaged, but…
    expect(hints).toEqual([{ kept: 12, required: 12, pastedContent: 14, dropped: 0 }]); // …NAMED
  });
});
