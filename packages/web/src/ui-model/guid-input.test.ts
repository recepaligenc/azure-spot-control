import { describe, expect, it } from 'vitest';
import { formatGuidInput, guidCaret, guidChange, guidHex } from './guid-input';

// Global §4.8 (format-known inputs assist the user): a GUID field inserts its own dashes,
// normalizes every common copied shape, and never makes the operator type separators.
describe('formatGuidInput — auto-format as you type', () => {
  it('regroups 32 bare hex digits into the canonical 8-4-4-4-12 shape', () => {
    expect(formatGuidInput('00000000000000000000000000000000')).toBe('00000000-0000-0000-0000-000000000000');
    expect(formatGuidInput('123e4567e89b12d3a456426614174000')).toBe('123e4567-e89b-12d3-a456-426614174000');
  });

  it('keeps an already-canonical GUID unchanged', () => {
    expect(formatGuidInput('123e4567-e89b-12d3-a456-426614174000')).toBe('123e4567-e89b-12d3-a456-426614174000');
  });

  it('folds uppercase hex to the canonical lowercase form', () => {
    expect(formatGuidInput('123E4567-E89B-12D3-A456-426614174000')).toBe('123e4567-e89b-12d3-a456-426614174000');
  });

  it('inserts a group separator only once the next group has content (no trailing dash while typing)', () => {
    expect(formatGuidInput('1234567')).toBe('1234567');
    expect(formatGuidInput('12345678')).toBe('12345678');
    expect(formatGuidInput('123456789')).toBe('12345678-9');
    expect(formatGuidInput('123456789abc9')).toBe('12345678-9abc-9');
  });

  // Paste tolerance: every common copied decoration of a GUID normalizes to canonical.
  it('normalizes braces, parentheses, quotes, and whitespace around a pasted GUID', () => {
    expect(formatGuidInput('{123e4567-e89b-12d3-a456-426614174000}')).toBe('123e4567-e89b-12d3-a456-426614174000');
    expect(formatGuidInput('(123e4567-e89b-12d3-a456-426614174000)')).toBe('123e4567-e89b-12d3-a456-426614174000');
    expect(formatGuidInput('"123e4567-e89b-12d3-a456-426614174000"')).toBe('123e4567-e89b-12d3-a456-426614174000');
    expect(formatGuidInput('  123e4567-e89b-12d3-a456-426614174000\n')).toBe('123e4567-e89b-12d3-a456-426614174000');
  });

  it('strips a urn:uuid: prefix WITHOUT leaking its hex-looking letters (the trailing d) into the value', () => {
    expect(formatGuidInput('urn:uuid:123e4567-e89b-12d3-a456-426614174000')).toBe('123e4567-e89b-12d3-a456-426614174000');
    expect(formatGuidInput('URN:UUID:123e4567-e89b-12d3-a456-426614174000')).toBe('123e4567-e89b-12d3-a456-426614174000');
  });

  it('filters characters that can never appear in a GUID instead of keeping them', () => {
    expect(formatGuidInput('not-a-guid')).toBe('ad'); // only the hex letters survive
    expect(formatGuidInput('xyz')).toBe('');
  });

  it('boundaries: empty stays empty; over-length input truncates at 32 hex digits', () => {
    expect(formatGuidInput('')).toBe('');
    expect(formatGuidInput('123e4567e89b12d3a456426614174000ffff')).toBe('123e4567-e89b-12d3-a456-426614174000');
  });
});

describe('guidHex — the hex-content view of a raw input', () => {
  it('returns bare lowercase hex capped at 32 digits', () => {
    expect(guidHex('{123E4567-e89b}')).toBe('123e4567e89b');
    expect(guidHex('f'.repeat(40))).toBe('f'.repeat(32));
    expect(guidHex('')).toBe('');
  });
});

// codex R1-1 (HIGH): a pasted blob may EMBED the GUID in other hex-lettered text — the bounded
// token must be EXTRACTED, never fabricated from the surrounding words' stray hex letters.
describe('GUID token extraction from embedding text', () => {
  const G = '123e4567-e89b-12d3-a456-426614174000';

  it('extracts the GUID from a full ARM resource path (the `subscriptions` letters must not leak in)', () => {
    expect(formatGuidInput(`/subscriptions/${G}/resourceGroups/rg-spot/providers/Microsoft.Compute`)).toBe(G);
  });

  it('extracts a BARE 32-hex token from an env-style line', () => {
    expect(formatGuidInput('AZURE_TENANT_ID=123e4567e89b12d3a456426614174000')).toBe(G);
  });

  it('takes the FIRST GUID when several are present', () => {
    expect(formatGuidInput(`${G} 99999999-9999-4999-8999-999999999999`)).toBe(G);
  });
});

// Handler-level tests (codex R1-7): drive guidChange against a real attached+focused input.
type ChangeEv = Parameters<ReturnType<typeof guidChange>>[0];
function drive(prev: string, raw: string, caret: number, inputType?: string, onLossyPaste?: (i: { kept: number; required: number; pastedContent: number; dropped: number } | null) => void) {
  const el = document.createElement('input');
  document.body.appendChild(el);
  el.focus();
  el.value = raw;
  el.setSelectionRange(caret, caret);
  let applied = prev;
  const handler = guidChange(prev, (v) => { applied = v; el.value = v; }, onLossyPaste);
  handler({ currentTarget: el, nativeEvent: { inputType: inputType ?? 'insertText' } } as unknown as ChangeEv);
  return { el, applied: () => applied };
}
const settle = () => new Promise((r) => setTimeout(r, 40));

describe('guidChange — editing behavior', () => {
  it('typing the 9th hex digit auto-inserts the dash and the caret lands after the digit', async () => {
    const d = drive('12345678', '123456789', 9);
    expect(d.applied()).toBe('12345678-9');
    await settle();
    expect(d.el.selectionStart).toBe(10);
  });

  it('Backspace over an auto-inserted dash deletes the digit before it (never sticks)', async () => {
    const d = drive('12345678-9', '123456789', 8, 'deleteContentBackward');
    expect(d.applied()).toBe('12345679');
    await settle();
    expect(d.el.selectionStart).toBe(7);
  });

  it('forward Delete over an auto-inserted dash deletes the digit after it', async () => {
    const d = drive('12345678-9', '123456789', 8, 'deleteContentForward');
    expect(d.applied()).toBe('12345678');
    await settle();
    expect(d.el.selectionStart).toBe(8);
  });

  it('pasting an ARM path yields the embedded GUID with NO lossy-paste hint', () => {
    const hints: Array<{ kept: number; required: number; pastedContent: number; dropped: number } | null> = [];
    const d = drive('', '/subscriptions/123e4567-e89b-12d3-a456-426614174000/resourceGroups/rg', 70, 'insertFromPaste', (i) => hints.push(i));
    expect(d.applied()).toBe('123e4567-e89b-12d3-a456-426614174000');
    expect(hints).toEqual([null]);
  });

  it('pasting text with NO GUID in it keeps the salvaged hex but reports a lossy-paste hint', () => {
    const hints: Array<{ kept: number; required: number; pastedContent: number; dropped: number } | null> = [];
    const d = drive('', 'hello world', 11, 'insertFromPaste', (i) => hints.push(i));
    expect(d.applied()).toBe('ed');
    expect(hints).toEqual([{ kept: 2, required: 32, pastedContent: 2, dropped: 9 }]);
  });

  it('a GUID-shaped token GLUED to extra hex (prefix or suffix) is NOT extracted — the overflow is NAMED (codex R3-1)', () => {
    const hints: Array<{ kept: number; required: number; pastedContent: number; dropped: number } | null> = [];
    drive('', 'ffff123e4567-e89b-12d3-a456-426614174000', 41, 'insertFromPaste', (i) => hints.push(i));
    expect(hints[0]).toEqual({ kept: 32, required: 32, pastedContent: 36, dropped: 0 });
    drive('', '123e4567-e89b-12d3-a456-426614174000-ffff', 41, 'insertFromPaste', (i) => hints.push(i));
    expect(hints[1]).toEqual({ kept: 32, required: 32, pastedContent: 36, dropped: 0 });
  });

  it('a BARE 32-hex token hyphen-glued to extra hex is NOT extracted either (codex R4-1)', () => {
    const hints: Array<{ kept: number; required: number; pastedContent: number; dropped: number } | null> = [];
    drive('', '123e4567e89b12d3a456426614174000-ffff', 37, 'insertFromPaste', (i) => hints.push(i));
    expect(hints[0]).toEqual({ kept: 32, required: 32, pastedContent: 36, dropped: 0 });
    drive('', 'ffff-123e4567e89b12d3a456426614174000', 37, 'insertFromPaste', (i) => hints.push(i));
    expect(hints[1]).toEqual({ kept: 32, required: 32, pastedContent: 36, dropped: 0 });
  });

  it('pasting a LONG hex blob (a secret, 64 hex) must not silently truncate into a plausible GUID — overflow is NAMED (codex R2-1)', () => {
    const hints: Array<{ kept: number; required: number; pastedContent: number; dropped: number } | null> = [];
    const d = drive('', 'a1b2c3d4'.repeat(8), 64, 'insertFromPaste', (i) => hints.push(i));
    expect(d.applied()).toBe('a1b2c3d4-a1b2-c3d4-a1b2-c3d4a1b2c3d4'); // salvaged 32, but…
    expect(hints).toEqual([{ kept: 32, required: 32, pastedContent: 64, dropped: 0 }]); // …flagged as overflow
  });
});

describe('guidCaret — caret lands after the Nth hex digit in the formatted value', () => {
  it('maps hex counts across inserted separators', () => {
    const g = '12345678-9abc';
    expect(guidCaret(g, 0)).toBe(0);
    expect(guidCaret(g, 8)).toBe(8); // just before the auto-inserted dash
    expect(guidCaret(g, 9)).toBe(10); // just after the dash + first digit of group 2
    expect(guidCaret(g, 12)).toBe(13);
  });

  it('clamps beyond-the-end counts to the string length', () => {
    expect(guidCaret('12345678', 99)).toBe(8);
  });
});
