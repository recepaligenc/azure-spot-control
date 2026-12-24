import { describe, expect, it } from 'vitest';
import { authLabel, hasRotatableKey, rejectWords, sourceState } from './eventSourceView';

describe('sourceState — from status and validation only; silence is never a fault', () => {
  it('disabled, awaiting validation, endpoint validated', () => {
    expect(sourceState({ status: 'disabled', lastValidatedAt: '2026-09-01T00:00:00Z' }).label).toBe('Disabled');
    expect(sourceState({ status: 'active', lastValidatedAt: null }).label).toBe('Awaiting validation');
    expect(sourceState({ status: 'active', lastValidatedAt: '2026-09-01T00:00:00Z' })).toMatchObject({ label: 'Endpoint validated', color: 'green' });
  });
  it('the state takes no delivery time; validation does not claim both Azure subscriptions exist', () => {
    // The function's input type has no lastDeliveryAt: a quiet source cannot be made to look broken here.
    const state = sourceState({ status: 'active', lastValidatedAt: '2026-01-01T00:00:00Z' });
    expect(state.color).toBe('green');
    expect(state.detail).toMatch(/has not verified.*both required Azure event subscriptions/);
  });
});

describe('labels', () => {
  it('names each mode in plain words; only an Entra source has no key to rotate', () => {
    expect(authLabel('eventgrid-secret')).toBe('Shared secret');
    expect(authLabel('eventgrid-entra')).toBe('Entra token');
    expect(authLabel('hmac-relay')).toBe('Signed relay');
    expect(hasRotatableKey('eventgrid-entra')).toBe(false);
    expect(hasRotatableKey('eventgrid-secret')).toBe(true);
  });
  it('a refusal code we do not know is shown as itself, never hidden', () => {
    expect(rejectWords('BAD_AUTH')).toMatch(/did not match/);
    expect(rejectWords('SOMETHING_NEW')).toBe('SOMETHING_NEW');
    expect(rejectWords(undefined)).toBeNull();
  });
});
