import {
  resourceGroupFromId,
  normalizePowerState,
  priorityFromVm,
  parseHhmm,
  parseDays,
  parseSchedule,
  parseOverride,
  exceedsTagLimit,
  TAG,
} from './vm-tags';

describe('vm-tags helpers', () => {
  describe('exceedsTagLimit (Azure 50-tag cap)', () => {
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`t${i}`, 'v']));
    it('adding a NEW key at the 50-tag cap exceeds it', () => {
      expect(exceedsTagLimit(many(50), { managedBy: 'spot-gatekeeper' })).toBe(true);
    });
    it('UPDATING an existing key at the cap does not exceed it', () => {
      expect(exceedsTagLimit(many(50), { t0: 'changed' })).toBe(false);
    });
    it('a normal add is fine', () => {
      expect(exceedsTagLimit(many(10), { managedBy: 'spot-gatekeeper' })).toBe(false);
    });
  });

  describe('resourceGroupFromId', () => {
    it('extracts the RG (case-insensitive segment)', () => {
      const id =
        '/subscriptions/abc/resourceGroups/rg-devbox-orion/providers/Microsoft.Compute/virtualMachines/devbox-orion';
      expect(resourceGroupFromId(id)).toBe('rg-devbox-orion');
    });
    it('throws on a malformed id', () => {
      expect(() => resourceGroupFromId('/subscriptions/abc/foo/bar')).toThrow();
    });
  });

  describe('normalizePowerState', () => {
    it.each([
      ['PowerState/running', 'running'],
      ['PowerState/deallocated', 'deallocated'],
      ['PowerState/starting', 'starting'],
      ['PowerState/deallocating', 'deallocating'],
    ])('%s → %s', (code, expected) => {
      expect(normalizePowerState(code)).toBe(expected);
    });
    it('undefined / unknown → unknown', () => {
      expect(normalizePowerState(undefined)).toBe('unknown');
      expect(normalizePowerState('ProvisioningState/succeeded')).toBe('unknown');
    });
  });

  describe('priorityFromVm', () => {
    it('Spot → spot; Regular or ABSENT (ARM omits it for a Regular VM) → ondemand', () => {
      expect(priorityFromVm('Spot')).toBe('spot');
      expect(priorityFromVm('Regular')).toBe('ondemand');
      expect(priorityFromVm(undefined)).toBe('ondemand');
      expect(priorityFromVm('')).toBe('ondemand');
    });
    it('a PRESENT value we do not recognise is unknown — never a guessed kind (2026-09-19)', () => {
      // 'Low' is the VMSS/Batch predecessor of spot: collapsing it to on-demand was the exact fail-open
      for (const v of ['Low', 'Premium', 'spot?', ' regularish ']) expect(priorityFromVm(v)).toBe('unknown');
    });
  });

  describe('parseHhmm', () => {
    it('parses valid times', () => {
      expect(parseHhmm('08:00')).toBe(480);
      expect(parseHhmm('00:00')).toBe(0);
      expect(parseHhmm('23:59')).toBe(1439);
    });
    it('rejects invalid', () => {
      expect(parseHhmm('24:00')).toBeNull();
      expect(parseHhmm('8h')).toBeNull();
      expect(parseHhmm(undefined)).toBeNull();
      expect(parseHhmm('12:60')).toBeNull();
    });
  });

  describe('parseDays', () => {
    it('parses, dedupes, sorts, drops invalid', () => {
      expect(parseDays('1,2,3,4,5')).toEqual([1, 2, 3, 4, 5]);
      expect(parseDays('7,1,1,9,0,3')).toEqual([1, 3, 7]);
      expect(parseDays('')).toEqual([]);
      expect(parseDays(undefined)).toEqual([]);
    });
  });

  describe('parseSchedule', () => {
    it('enabled when flag on and window valid', () => {
      const s = parseSchedule({
        [TAG.scheduleEnabled]: 'true',
        [TAG.openUk]: '08:00',
        [TAG.closeUk]: '20:00',
        [TAG.days]: '1,2,3,4,5',
      });
      expect(s).toEqual({ enabled: true, openMin: 480, closeMin: 1200, days: [1, 2, 3, 4, 5] });
    });
    it('disabled when flag off even if window valid', () => {
      expect(
        parseSchedule({
          [TAG.scheduleEnabled]: 'false',
          [TAG.openUk]: '08:00',
          [TAG.closeUk]: '20:00',
          [TAG.days]: '1,2,3,4,5',
        }).enabled,
      ).toBe(false);
    });
    it('disabled when close <= open (no overnight support)', () => {
      expect(
        parseSchedule({
          [TAG.scheduleEnabled]: 'true',
          [TAG.openUk]: '20:00',
          [TAG.closeUk]: '08:00',
          [TAG.days]: '1,2,3,4,5',
        }).enabled,
      ).toBe(false);
    });
    it('disabled when no days', () => {
      expect(
        parseSchedule({
          [TAG.scheduleEnabled]: 'true',
          [TAG.openUk]: '08:00',
          [TAG.closeUk]: '20:00',
        }).enabled,
      ).toBe(false);
    });
  });

  describe('parseOverride', () => {
    it('only accepts run/stop, else none', () => {
      expect(parseOverride({ [TAG.manualOverride]: 'run' })).toBe('run');
      expect(parseOverride({ [TAG.manualOverride]: 'stop' })).toBe('stop');
      expect(parseOverride({ [TAG.manualOverride]: 'garbage' })).toBe('none');
      expect(parseOverride({})).toBe('none');
    });
  });
});
