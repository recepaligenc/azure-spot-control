import { AzureEventAdapter } from '../azure-event-adapter';
import { factsFromAzureEvent } from './provider-facts';

const VM = '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/v';
const normalize = (data: Record<string, unknown>, time = '2026-11-03T10:00:00Z') => new AzureEventAdapter().normalizeBatch([{
  id: 'event', subject: VM, eventTime: time, data,
}])[0];
const operation = { operationName: 'Microsoft.Compute/virtualMachines/deallocate/action', status: 'Succeeded' };
describe('Trusted Azure-to-durable-fact boundary', () => {
  it('keeps operation and health separate and never resolves the caller from an unverified raw app claim', () => {
    const result = factsFromAzureEvent(normalize({ ...operation, claims: { appid: 'alleged-tool' },
      resourceInfo: { properties: { reason: 'preempted', reasonType: 'Unplanned', summary: 'descriptive' } } }), 'absent');
    expect(result.limitations).toEqual([]); expect(result.facts).toHaveLength(2);
    expect(result.facts[0].operation?.caller).toBe('absent');
    expect(result.facts[1].health).toEqual({ reason: 'preempted', reasonType: 'Unplanned', summary: 'descriptive' });
  });
  it('a summary equal to a preemption word remains summary text', () => {
    const event = normalize({ ...operation, resourceInfo: { properties: { summary: 'preempted' } } });
    expect(event.resourceHealthReason).toBe('preempted'); // The compatibility field is deliberately not admitted as a new reason.
    expect(factsFromAzureEvent(event, 'customer').facts[1].health).toEqual({ reason: null, reasonType: null, summary: 'preempted' });
  });
  it('old flattened records expose lost field provenance instead of manufacturing an admissible health cause', () => {
    const event = { ...normalize(operation), resourceHealthReason: 'preempted' };
    const result = factsFromAzureEvent(event, 'app');
    expect(result.facts.map(f => f.kind)).toEqual(['operation']); expect(result.facts[0].operation?.caller).toBe('app');
    expect(result.limitations).toEqual(['legacy-health-fields-unseparated']);
  });
  it.each(['', 'not-a-time', '2026-11-03'])('invalid/missing provider occurrence %p cannot be replaced with the host receipt clock', time => {
    const result = factsFromAzureEvent(normalize(operation, time), 'absent');
    expect(result.facts).toEqual([]); expect(result.limitations).toContain('invalid-occurrence-or-facts');
  });
  it('an event without a supported fact remains explicitly unsupported', () => {
    expect(factsFromAzureEvent(normalize({}), 'absent')).toMatchObject({ facts: [], limitations: ['no-supported-cause'] });
  });
  it('sanitizing control characters cannot join fragments into a recognized preemption reason', () => {
    const event = normalize({ resourceInfo: { properties: { reason: 'pre\u0000empted', reasonType: 'preempted\u007f' } } });
    const result = factsFromAzureEvent(event, 'absent');
    expect(result.facts[0].health?.reason).toBe('pre�empted');
    expect(result.facts[0].health?.reasonType).toBe('preempted�');
  });
  it('bounding cannot reveal a recognized prefix; changed discarded suffixes retain distinct source digests', () => {
    const one = normalize({ resourceInfo: { properties: { reason: 'preempted' + ' '.repeat(300) + 'not-preemption' } } });
    const two = normalize({ resourceInfo: { properties: { reason: 'preempted' + ' '.repeat(300) + 'different' } } });
    const a = factsFromAzureEvent(one, 'absent'), b = factsFromAzureEvent(two, 'absent');
    expect(a.facts[0].health?.reason).toHaveLength(256);
    expect(a.facts[0].health?.reason?.trim()).not.toBe('preempted');
    expect(a.facts).toEqual(b.facts); expect(a.sourceDigest).not.toBe(b.sourceDigest);
  });
});
