/**
 * The delivery log decides what of a hostile, credential-bearing HTTP request gets written to durable storage, so
 * these are §5.5 negative-security tests, not happy-path coverage: almost every case below asserts that something
 * did NOT get stored.
 */
import {
  redactHeaders, bodyPreview, scrubSecretsInText, endpointIdForLog, BODY_PREVIEW_MAX,
} from './ingest-delivery-log';

describe('redactHeaders', () => {
  it('keeps the diagnostic headers verbatim', () => {
    const r = redactHeaders({ 'content-type': 'application/json', 'aeg-event-type': 'Notification' });
    expect(r.values['content-type']).toBe('application/json');
    expect(r.values['aeg-event-type']).toBe('Notification');
  });

  it('NEVER stores the value of an Event Grid SAS token — only that it was there', () => {
    const r = redactHeaders({ 'aeg-sas-token': 'r=https%3a%2f%2fx&e=2026&s=SUPERSECRETSIG' });
    expect(r.present['aeg-sas-token']).toBe(true);
    expect(JSON.stringify(r)).not.toContain('SUPERSECRETSIG');
  });

  it.each(['authorization', 'x-spot-signature', 'aeg-sas-key', 'x-api-key', 'cookie'])(
    'NEVER stores the value of %s',
    (h) => {
      const r = redactHeaders({ [h]: 'LEAKME-abc123' });
      expect(JSON.stringify(r)).not.toContain('LEAKME');
      expect(r.present[h]).toBe(true);
    },
  );

  it('records an auth header as ABSENT when it was not sent — the 401 diagnostic depends on it', () => {
    // "401 with no signature header" (misconfigured subscription) vs "401 with a wrong one" (key mismatch) are
    // different faults with different fixes; a row that simply omits the key cannot tell them apart.
    const r = redactHeaders({ 'content-type': 'application/json' });
    expect(r.present['x-spot-signature']).toBe(false);
    expect(r.present['aeg-sas-token']).toBe(false);
  });

  it('DROPS an unknown header rather than storing it — the allowlist fails closed', () => {
    const r = redactHeaders({ 'x-something-nobody-listed': 'value' });
    expect(r.values['x-something-nobody-listed']).toBeUndefined();
    expect(r.droppedCount).toBe(1);
  });

  it('an UNLISTED but secret-looking header is acknowledged, never stored', () => {
    // The case the allowlist alone would miss: a provider invents a credential header after this file was written.
    const r = redactHeaders({ 'x-vendor-access-token': 'LEAKME' });
    expect(JSON.stringify(r)).not.toContain('LEAKME');
    expect(r.present['x-vendor-access-token']).toBe(true);
  });

  it('is case-insensitive — HTTP header names are not case-sensitive and neither is the leak', () => {
    const r = redactHeaders({ AUTHORIZATION: 'Bearer LEAKME' });
    expect(JSON.stringify(r)).not.toContain('LEAKME');
  });

  it('caps a huge header value so a log row cannot be inflated by the sender', () => {
    const r = redactHeaders({ 'user-agent': 'x'.repeat(5000) });
    expect(r.values['user-agent'].length).toBeLessThanOrEqual(512);
  });
});

describe('bodyPreview', () => {
  it('marks truncation instead of silently ending', () => {
    const r = bodyPreview(Buffer.from('a'.repeat(BODY_PREVIEW_MAX + 100)));
    expect(r.truncated).toBe(true);
    expect(r.bytes).toBe(BODY_PREVIEW_MAX + 100); // the REAL size is kept even though the text is cut
    expect(r.text.length).toBeLessThanOrEqual(BODY_PREVIEW_MAX);
  });

  it('keeps a small body whole and untruncated', () => {
    const r = bodyPreview(Buffer.from('{"id":"1"}'));
    expect(r.truncated).toBe(false);
    expect(r.text).toBe('{"id":"1"}');
  });

  it('keeps MALFORMED bytes as-is — the malformed body is the evidence', () => {
    const r = bodyPreview(Buffer.from('{not json at all'));
    expect(r.text).toBe('{not json at all');
  });

  it('scrubs a secret carried in the BODY', () => {
    const r = bodyPreview(Buffer.from('{"accessToken":"LEAKME","id":"vm1"}'));
    expect(r.text).not.toContain('LEAKME');
    expect(r.text).toContain('vm1'); // the useful part survives
  });
});

describe('scrubSecretsInText', () => {
  it.each([
    ['{"password":"LEAKME"}', 'password'],
    ['{"client_secret":"LEAKME"}', 'client_secret'],
    ['{"sasKey":"LEAKME"}', 'sasKey'],
    ['{"signature":"LEAKME"}', 'signature'],
  ])('blanks the value but keeps the field name for %s', (json, field) => {
    const out = scrubSecretsInText(json);
    expect(out).not.toContain('LEAKME');
    expect(out).toContain(field); // knowing the sender SENT a secret field is itself the diagnostic
    expect(out).toContain('[REDACTED]');
  });

  it('leaves a normal Event Grid eviction payload untouched', () => {
    const body = '{"eventType":"Microsoft.Compute/virtualMachines/preempted","subject":"/subscriptions/s/vm1"}';
    expect(scrubSecretsInText(body)).toBe(body);
  });
});

describe('endpointIdForLog', () => {
  const SECRET_ID = 'a'.repeat(32);

  it('stores the raw id for a RESOLVED source — it is that tenant\'s own key, in that tenant\'s own log', () => {
    expect(endpointIdForLog(SECRET_ID, true)).toBe(SECRET_ID);
  });

  it('NEVER stores the raw id for an UNRESOLVED delivery', () => {
    // Otherwise the platform log becomes a searchable list of near-miss guesses against live endpoints.
    const out = endpointIdForLog(SECRET_ID, false);
    expect(out).not.toContain(SECRET_ID);
    expect(out.startsWith('unresolved:')).toBe(true);
  });

  it('is STABLE for the same guess — "the same wrong id ten thousand times" must be countable', () => {
    expect(endpointIdForLog('guess', false)).toBe(endpointIdForLog('guess', false));
  });

  it('differs for different guesses', () => {
    expect(endpointIdForLog('guess-a', false)).not.toBe(endpointIdForLog('guess-b', false));
  });
});
