import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A GATE over the SOURCE, because the property is about an interface and TypeScript's types are erased.
 *
 * WHY IT REPLACED A TEST THAT PROVED NOTHING. I first asserted this with `Object.keys({ attemptId, now,
 * newConnectionId })` inside the e2e — an object the test itself had just built. A reviewer pointed out it would
 * pass unchanged if caller-supplied authorization fields were reintroduced tomorrow, which is the entire thing it
 * claimed to protect. A test that cannot fail on the regression it names is worse than no test: it reports
 * coverage that does not exist.
 *
 * THE PROPERTY: `bind` accepts an attempt IDENTIFIER and loads the attempt itself. It must never again take the
 * attempt object or the candidate grants from its caller — that was the shape found three times (R9-01, then its
 * two surviving siblings), where the repository checked one thing and acted on another.
 */
const SOURCE = readFileSync(join(__dirname, 'grant-connection.repo.ts'), 'utf8');

/** The parameter block of `bind`, from its signature to the closing brace of the input type. */
function bindInputBlock(): string {
  const start = SOURCE.indexOf('async bind(ctx: OrgContext, input: {');
  expect(start).toBeGreaterThan(-1);
  const end = SOURCE.indexOf('}): Promise<BindDecision>', start);
  expect(end).toBeGreaterThan(start);
  return SOURCE.slice(start, end);
}

describe('bind takes no authorization input from its caller', () => {
  it('accepts exactly an attempt id, a clock and a new connection id', () => {
    const block = bindInputBlock();
    const fields = [...block.matchAll(/^\s*readonly (\w+):/gm)].map((m) => m[1]).sort();
    expect(fields).toEqual(['attemptId', 'newConnectionId', 'now']);
  });

  it('never reintroduces the attempt object or the candidate grants', () => {
    const block = bindInputBlock();
    // Named individually rather than by a general rule: these two are the exact regression, and a reader of a
    // failure should see WHICH one came back.
    expect(block).not.toMatch(/readonly attempt\s*:/);
    expect(block).not.toMatch(/readonly candidates\s*:/);
  });

  it('and the attempt really is loaded from durable state inside the transaction', () => {
    // The gate above is about what is ABSENT; without this one, a signature could be clean while the body took
    // its authorization from somewhere else entirely.
    expect(SOURCE).toMatch(/const stored = await attempts\.findOne\(\s*\{ _id: input\.attemptId, orgId: ctx\.orgId \}/);
    expect(SOURCE).toMatch(/const attempt = readAttempt\(stored as StoredAttempt\)/);
  });
});
