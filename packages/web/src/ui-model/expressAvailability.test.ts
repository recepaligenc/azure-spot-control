import { describe, expect, it } from 'vitest';
import type { ExpressAvailabilityV1 } from '@idlezero/contracts';
import { expressUnavailableHint, readExpressAvailability } from './expressAvailability';

const REASONS: ExpressAvailabilityV1['reason'][] = ['ready', 'configuration-required', 'permission-grants-disabled', 'credential-storage-unavailable'];
const SENTENCES = {
  'permission-grants-disabled': {
    screen: 'Automatic Azure permissions are turned off on this server. Ask the application administrator to turn them on, then reload this page.',
    wizard: 'Automatic Azure permissions are turned off on this server. Ask the application administrator to turn them on, then retry.',
  },
  'configuration-required': {
    screen: 'Microsoft sign-in is not configured on this server yet. Ask the application administrator to complete the setup, then reload this page.',
    wizard: 'Microsoft sign-in is not configured on this server yet. Ask the application administrator to complete the setup, then retry.',
  },
  'credential-storage-unavailable': {
    screen: 'This server cannot store Azure credentials right now. Ask the application administrator to check the credential storage, then reload this page.',
    wizard: 'This server cannot store Azure credentials right now. Ask the application administrator to check the credential storage, then retry.',
  },
} as const;

describe('readExpressAvailability — the shape check', () => {
  it.each(REASONS)('accepts reason %s with a boolean ready', reason => {
    expect(readExpressAvailability({ ready: reason === 'ready', reason })).toEqual({ ready: reason === 'ready', reason });
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'ready'],
    ['a number', 1],
    ['an array', []],
    ['a missing reason', { ready: true }],
    ['a missing ready', { reason: 'ready' }],
    ['an unknown reason', { ready: false, reason: 'something-new' }],
    ['an inherited property name as reason', { ready: false, reason: 'toString' }],
    ['a non-string reason', { ready: false, reason: 3 }],
    ['a string ready', { ready: 'true', reason: 'ready' }],
    ['a numeric ready', { ready: 1, reason: 'ready' }],
  ])('rejects %s', (_label, value) => {
    expect(readExpressAvailability(value)).toBeNull();
  });
});

describe('expressUnavailableHint', () => {
  it.each([
    ['ready', { ready: true, reason: 'ready' } as ExpressAvailabilityV1],
    ['null', null],
    ['undefined', undefined],
    ['ready:false with reason ready (not a state the contract produces)', { ready: false, reason: 'ready' } as ExpressAvailabilityV1],
    ['an unknown reason', { ready: false, reason: 'something-new' } as unknown as ExpressAvailabilityV1],
    ['an inherited property name as reason', { ready: false, reason: 'toString' } as unknown as ExpressAvailabilityV1],
  ])('is null for %s, in both places', (_label, availability) => {
    expect(expressUnavailableHint(availability, 'screen')).toBeNull();
    expect(expressUnavailableHint(availability, 'wizard')).toBeNull();
  });

  it.each(Object.entries(SENTENCES))('gives the exact sentence for %s, with the ending that fits each place', (reason, sentences) => {
    const availability = { ready: false, reason: reason as ExpressAvailabilityV1['reason'] };
    expect(expressUnavailableHint(availability, 'screen')).toBe(sentences.screen);
    expect(expressUnavailableHint(availability, 'wizard')).toBe(sentences.wizard);
  });
});
