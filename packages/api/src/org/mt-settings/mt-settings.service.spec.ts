import { MongoSettingsRepo } from './mt-settings.module';
import type { OrgContext } from '../org.service';

const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const CUSTOM = { idleDev: false, idleServing: true, defaultSchedule: '24/7', defaultAccess: 'private' as const, resourceCap: 10, retentionDays: 30, theme: 'dark', scheduleTzDefault: 'UTC', onDemandConfirmThresholdUsd: 150, onDemandMonthlyCapUsd: null };

function make(stored: unknown | null) {
  const coll = { findOne: jest.fn().mockResolvedValue(stored), updateOne: jest.fn() };
  const orgStore = { for: () => ({ stamp: (d: unknown) => ({ ...(d as object), orgId: ctx.orgId }) }) };
  const repo = new MongoSettingsRepo(orgStore as never);
  jest.spyOn(repo as unknown as { coll: () => unknown }, 'coll').mockReturnValue(coll);
  jest.spyOn(repo as unknown as { ensureProvisioned: () => Promise<void> }, 'ensureProvisioned').mockResolvedValue(undefined);
  return { repo, coll };
}

describe('MongoSettingsRepo — org settings store (Wave 3 wiring)', () => {
  it('get returns DEFAULTS when unset (never throws / never empty)', async () => {
    const { repo } = make(null);
    const d = await repo.load(ctx);
    expect(d).toMatchObject({ idleDev: true, idleServing: false, defaultSchedule: 'Mon–Fri 08:00–20:00 UTC', defaultAccess: 'public', resourceCap: 50, retentionDays: 90, theme: 'light' });
    expect(typeof d.scheduleTzDefault).toBe('string'); // TZ-4 org-default tz (env-derived; presence, not a fixed value)
  });

  it('get returns the stored settings (only the known fields, never _id/orgId)', async () => {
    const { repo } = make({ _id: 'org', orgId: 'oeng', ...CUSTOM });
    const s = await repo.load(ctx);
    expect(s).toEqual(CUSTOM);
    expect(s).not.toHaveProperty('_id');
    expect(s).not.toHaveProperty('orgId');
  });

  it('set upserts the org settings doc (single doc per org, stamped with the org)', async () => {
    const { repo, coll } = make(null);
    await repo.set(ctx, CUSTOM);
    expect(coll.updateOne).toHaveBeenCalledWith({ _id: 'org' }, { $set: expect.objectContaining({ _id: 'org', orgId: 'oeng', theme: 'dark' }) }, { upsert: true });
  });
});
