import { START_OPERATOR_ACTIONS, type StartOperatorAction } from '@idlezero/contracts';
import { startBlockReason, onDemandStartBlockReason } from '../azure/azure-error';
import { backoffIntervalMs, keptStartClassOnTransient, startBackoffActive } from './reconcile-backoff';

describe('reconcile-backoff', () => {
  describe('backoffIntervalMs', () => {
    it('no failures → no wait', () => {
      expect(backoffIntervalMs(0, 'capacity')).toBe(0);
    });

    it('capacity/transient backs off exponentially, capped at 30m', () => {
      expect(backoffIntervalMs(1, 'capacity')).toBe(60_000); // 1m
      expect(backoffIntervalMs(2, 'capacity')).toBe(120_000); // 2m
      expect(backoffIntervalMs(3, 'capacity')).toBe(240_000); // 4m
      expect(backoffIntervalMs(5, 'capacity')).toBe(16 * 60_000); // 16m
      expect(backoffIntervalMs(10, 'capacity')).toBe(30 * 60_000); // capped 30m
      expect(backoffIntervalMs(99, 'transient')).toBe(30 * 60_000); // still capped
    });

    it('quota uses a flat slow poll (retrying sooner is pointless — operator must raise it)', () => {
      expect(backoffIntervalMs(1, 'quota')).toBe(30 * 60_000);
      expect(backoffIntervalMs(8, 'quota')).toBe(30 * 60_000); // does NOT grow unbounded, does NOT reset
    });

    it('price-too-low / sku-unavailable also flat-poll (operator raises max-price / changes SKU — fast retry is futile)', () => {
      expect(backoffIntervalMs(1, 'spot_price_too_low')).toBe(30 * 60_000);
      expect(backoffIntervalMs(3, 'spot_price_too_low')).toBe(30 * 60_000); // NOT the capacity exponential
      expect(backoffIntervalMs(1, 'sku_region_unavailable')).toBe(30 * 60_000);
    });
  });

  describe('startBackoffActive', () => {
    const now = new Date('2026-06-24T12:00:00Z');

    it('false when no prior failures or no recorded attempt', () => {
      expect(startBackoffActive(0, now, now, 'capacity')).toBe(false);
      expect(startBackoffActive(3, null, now, 'capacity')).toBe(false);
    });

    it('true while inside the window, false once the interval has elapsed', () => {
      const thirtySecAgo = new Date(now.getTime() - 30_000);
      expect(startBackoffActive(1, thirtySecAgo, now, 'capacity')).toBe(true); // 30s < 1m window
      const ninetySecAgo = new Date(now.getTime() - 90_000);
      expect(startBackoffActive(1, ninetySecAgo, now, 'capacity')).toBe(false); // 90s > 1m window → retry
    });

    it('quota holds a VM in backoff for the full 30m poll — even with a 0 capacity-streak (quota never bumps it)', () => {
      const tenMinAgo = new Date(now.getTime() - 10 * 60_000);
      expect(startBackoffActive(0, tenMinAgo, now, 'quota')).toBe(true); // failures=0 but quota → still backs off
      expect(startBackoffActive(1, tenMinAgo, now, 'quota')).toBe(true); // 10m < 30m
      const fortyMinAgo = new Date(now.getTime() - 40 * 60_000);
      expect(startBackoffActive(0, fortyMinAgo, now, 'quota')).toBe(false); // 40m > 30m → poll
    });

    it('price/sku blocks also hold for the 30m poll with a 0 streak (they no longer retry every tick — codex Q2)', () => {
      const tenMinAgo = new Date(now.getTime() - 10 * 60_000);
      expect(startBackoffActive(0, tenMinAgo, now, 'spot_price_too_low')).toBe(true); // was: retry every tick
      expect(startBackoffActive(0, tenMinAgo, now, 'sku_region_unavailable')).toBe(true);
      const fortyMinAgo = new Date(now.getTime() - 40 * 60_000);
      expect(startBackoffActive(0, fortyMinAgo, now, 'spot_price_too_low')).toBe(false); // 40m > 30m → poll once
    });
  });

  describe('keptStartClassOnTransient', () => {
    it('a spot box keeps every recorded start class, capacity included', () => {
      for (const c of ['capacity', 'quota', 'spot_price_too_low', 'sku_region_unavailable']) {
        expect(keptStartClassOnTransient('spot', c)).toBe(c);
      }
    });
    it('an on-demand box keeps only the classes that exist without a bid (spot_price_too_low is dropped)', () => {
      expect(keptStartClassOnTransient('ondemand', 'quota')).toBe('quota');
      expect(keptStartClassOnTransient('on-demand', 'capacity')).toBe('capacity');
      expect(keptStartClassOnTransient('regular', 'sku_region_unavailable')).toBe('sku_region_unavailable');
      expect(keptStartClassOnTransient('ondemand', 'spot_price_too_low')).toBeNull();
    });
    it('nothing recorded, a transient record, an unknown class or an unreadable priority keeps nothing', () => {
      expect(keptStartClassOnTransient('spot', null)).toBeNull();
      expect(keptStartClassOnTransient('spot', undefined)).toBeNull();
      expect(keptStartClassOnTransient('spot', 'transient')).toBeNull();
      expect(keptStartClassOnTransient('spot', 'nonsense')).toBeNull();
      expect(keptStartClassOnTransient('weird', 'capacity')).toBeNull();
      expect(keptStartClassOnTransient(null, 'capacity')).toBeNull();
    });
  });
});


describe('operator-action start failures', () => {
  it.each(Object.keys(START_OPERATOR_ACTIONS) as StartOperatorAction[])('%s polls slowly even with zero capacity failures and survives a transient failure', (cls) => {
    const at = new Date('2026-11-01T00:00:00Z');
    expect(startBackoffActive(0, at, new Date(at.getTime() + 29 * 60_000), cls)).toBe(true);
    expect(startBackoffActive(0, at, new Date(at.getTime() + 30 * 60_000), cls)).toBe(false);
    expect(keptStartClassOnTransient('spot', cls)).toBe(cls);
    expect(keptStartClassOnTransient('ondemand', cls)).toBe(cls);
    expect(startBlockReason(cls)).toBe(START_OPERATOR_ACTIONS[cls]);
    expect(onDemandStartBlockReason(cls)).toBe(START_OPERATOR_ACTIONS[cls]);
  });
});
