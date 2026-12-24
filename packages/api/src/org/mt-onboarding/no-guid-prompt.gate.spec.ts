/**
 * THE STANDING RULE, made checkable: a customer is never told to go and find an Azure identifier.
 *
 * The rule is the owner's and it is absolute — *"müşteriye GUId yazdıramayız"*. It is also the kind of rule that
 * survives in the code and dies in the copy: when the domain lookup was added, its own failure message read
 * *"check the name, or use the directory id from your Azure portal"* — offering the forbidden escape hatch at
 * precisely the moment the permitted route failed. A reviewer caught it; nothing in the suite would have.
 *
 * So the message is not merely corrected, it is GUARDED. This reads the express-onboarding sources and fails on a
 * customer-facing string that sends someone hunting an id.
 *
 * WHAT THIS CANNOT SEE (§1.3): it inspects string literals in these files. Copy assembled from fragments, held in
 * the web package, or returned by another service is outside it. It closes the ordinary spelling of the mistake —
 * which is the one that actually happened — and is not a proof that no such sentence exists anywhere.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const DIR = __dirname;

/** Phrases that send a customer to fetch an identifier. Deliberately about the ASK, not about the word "id". */
const ASKS_FOR_AN_ID = [
  /use the (directory|tenant|subscription) id/i,
  /(enter|paste|type|provide|copy) (the |your )?(directory|tenant|subscription) id/i,
  /(find|look up|locate) (the |your )?(directory|tenant|subscription) id/i,
  /id from your azure portal/i,
];

describe('no customer-facing message asks for an Azure identifier', () => {
  const files = readdirSync(DIR)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
    .map((f) => ({ f, text: readFileSync(join(DIR, f), 'utf8') }));

  it('reads the express-onboarding sources at all (a scan over nothing would pass vacuously)', () => {
    expect(files.length).toBeGreaterThan(5);
    expect(files.some(({ f }) => f === 'express-connect.service.ts')).toBe(true);
  });

  it('the detector FIRES on the sentence that actually shipped — otherwise it proves nothing', () => {
    const shipped = "'that directory could not be found — check the name, or use the directory id from your Azure portal'";
    expect(ASKS_FOR_AN_ID.some((re) => re.test(shipped))).toBe(true);
  });

  it('no file asks the customer for one', () => {
    const offenders: string[] = [];
    for (const { f, text } of files) {
      for (const [i, line] of text.split('\n').entries()) {
        const t = line.trim();
        // Comments explain the rule and must be able to QUOTE the forbidden sentence; only live copy is judged.
        if (t.startsWith('*') || t.startsWith('//') || t.startsWith('/*')) continue;
        if (ASKS_FOR_AN_ID.some((re) => re.test(line))) offenders.push(`${f}:${i + 1}: ${t}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
