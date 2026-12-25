/**
 * The evidence-freshness rule (repo CLAUDE.md, verification/health UI): a stale ✓ must never render as a fresh one.
 */
// Imported EXPLICITLY, like every other test here: relying on vitest globals type-checks locally (dev
// dependencies present) but FAILS the production image build. That mismatch silently blocked every web image
// rebuild from 2026-07-28 until 2026-08-09 — the UI could not be updated at all, and nothing said so.
import { describe, expect, it } from 'vitest';
import { capabilityFreshness } from './capabilityFreshness';
import { CAP_EVIDENCE_MAX_AGE_MS_DEFAULT as MAX } from '@idlezero/contracts';

const NOW = Date.parse('2026-07-27T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe('capabilityFreshness', () => {
  it('a declaration or unscoped legacy timestamp never receives a verified label', () => {
    expect(capabilityFreshness(ago(60_000), 'ok', NOW, MAX, 'declaration').text).toMatch(/^declared .*not verified$/);
    expect(capabilityFreshness(ago(60_000), 'ok', NOW, MAX, 'legacy').text).toMatch(/^unscoped evidence/);
    expect(capabilityFreshness(ago(60_000), 'ok', NOW, MAX, 'partial').text).toMatch(/bundle not fully verified/);
  });
  it('reports a recent success as fresh, and says WHEN — never a bare "verified"', () => {
    const f = capabilityFreshness(ago(5 * 60_000), 'ok', NOW);
    expect(f.tone).toBe('fresh');
    expect(f.text).toMatch(/5m ago/);
    expect(f.qualifiesBadge).toBe(false);
  });

  it('QUALIFIES the badge once the evidence has aged past the window', () => {
    const f = capabilityFreshness(ago(MAX + 60_000), 'ok', NOW);
    expect(f.tone).toBe('stale');
    expect(f.qualifiesBadge).toBe(true); // the green badge beside it may not be read as a live fact
  });

  it('warns BEFORE it expires, so an operator can act rather than be surprised', () => {
    const f = capabilityFreshness(ago(MAX * 0.8), 'ok', NOW);
    expect(f.tone).toBe('ageing');
    expect(f.text).toMatch(/due for re-check/);
  });

  it('a FAILING probe qualifies the retained ✓ even while it is still inside the window', () => {
    // This is the exact rule: "unknowable — last verified <t>, NOT re-verified". Collapsing it into a plain
    // "verified 2h ago" is the defect — the tick is retained evidence, not a current fact.
    const f = capabilityFreshness(ago(2 * 3_600_000), 'failing', NOW);
    expect(f.tone).toBe('unknown');
    expect(f.text).toMatch(/NOT re-verified/);
    expect(f.text).toMatch(/2h ago/); // it still says when, so the operator knows how stale
    expect(f.qualifiesBadge).toBe(true);
  });

  it('says "never verified" for absent evidence — that is NOT the same as stale', () => {
    const f = capabilityFreshness(null, 'ok', NOW);
    expect(f.text).toBe('never verified');
    expect(f.qualifiesBadge).toBe(true);
  });

  it('FAILS CLOSED on an unreadable timestamp — unknown age is never rendered as recent', () => {
    const f = capabilityFreshness('not-a-date', 'ok', NOW);
    expect(f.tone).toBe('unknown');
    expect(f.qualifiesBadge).toBe(true);
  });

  it('never presents a future timestamp as freshly verified', () => {
    const f = capabilityFreshness(new Date(NOW + 180_000).toISOString(), 'ok', NOW);
    expect(f.text).toMatch(/future/);
  });
});
