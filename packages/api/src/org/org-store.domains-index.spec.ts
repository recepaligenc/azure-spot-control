/**
 * The per-org `domains` index migration (2026-09-19). The e2e (`test/mt-domain-release-lifecycle.e2e-spec.ts`) proves
 * the end state on a replica set; this pins the ORDER and the failure rule, which an end state cannot show.
 */
import { OrgStore } from './org-store';
import { LIVE_DOMAIN_OWNERSHIP } from '../../../contracts/src/m8-domains';

function fakeDb(dropError?: { code?: number; message: string }) {
  const ops: string[] = [];
  const created: Array<{ keys: Record<string, number>; opts?: Record<string, unknown> }> = [];
  const db = {
    collection: (name: string) => ({
      createIndex: async (keys: Record<string, number>, opts?: Record<string, unknown>) => {
        if (name === 'o_oeng_domains') { ops.push(`create:${String(opts?.name ?? 'default')}`); created.push({ keys, opts }); }
        return 'ix';
      },
      createIndexes: async () => [], // EVI collection batches do not change the domain migration ordering.
      dropIndex: async (ix: string) => {
        if (name === 'o_oeng_domains') ops.push(`drop:${ix}`);
        if (dropError) throw Object.assign(new Error(dropError.message), dropError.code === undefined ? {} : { code: dropError.code });
      },
    }),
  };
  return { db, ops, created };
}

describe('OrgStore.provision — the live-only domain index', () => {
  it('creates the live-only index BEFORE dropping the old one, so the rule is never absent', async () => {
    const f = fakeDb();
    await new OrgStore({ tenantDbForOrgStore: () => f.db } as never).provision('oeng');
    expect(f.ops).toEqual(['create:domain_live_unique', 'drop:domain_1']);
    expect(f.created[0]).toEqual({
      keys: { domain: 1 },
      opts: { unique: true, name: 'domain_live_unique', partialFilterExpression: { ownership: { $in: [...LIVE_DOMAIN_OWNERSHIP] } } },
    });
    expect(LIVE_DOMAIN_OWNERSHIP).not.toContain('released'); // tombstones are outside the rule
  });

  it('ignores only "no such index", and surfaces anything else', async () => {
    await expect(new OrgStore({ tenantDbForOrgStore: () => fakeDb({ code: 27, message: 'index not found' }).db } as never).provision('oeng')).resolves.toBeUndefined();
    await expect(new OrgStore({ tenantDbForOrgStore: () => fakeDb({ code: 13, message: 'Unauthorized' }).db } as never).provision('oeng')).rejects.toThrow('Unauthorized');
  });
});
