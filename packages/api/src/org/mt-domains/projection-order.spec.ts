import { applyDomainEvent, isHostRoutable, type ProjectionState } from './projection-order';
import type {
  DomainBoxMappedEventV1,
  DomainBoxUnmappedEventV1,
  DomainUnverifiedEventV1,
  DomainVerifiedEventV1,
} from '../../../../contracts/src/m8-domains';

// The M8↔M6 seam ordering rule (design §3.3) made a PURE, contract-tested reducer. The bus is at-least-once AND
// out-of-order; M6 applies: (1) dedupe by eventId; (2) an ownership event with ≤ epoch than the applied tombstone is
// DROPPED (an `unverified` tombstone DOMINATES); (3) a box map/unmap is dropped if its epoch < current, and within an
// epoch the LATER mappingRevision per host wins. `at`/`correlationId` are NEVER ordering.

const verified = (epoch: number, eventId = 'ev' + epoch): DomainVerifiedEventV1 => ({
  type: 'domain.verified.v1', eventId, orgId: 'o', accountId: 'a', domainId: 'd', domain: 'acme.dev',
  ownershipEpoch: epoch, apexKind: 'apex', correlationId: 'c', at: '2026-01-01T00:00:00Z',
});
const unverified = (epoch: number, eventId = 'un' + epoch): DomainUnverifiedEventV1 => ({
  type: 'domain.unverified.v1', eventId, orgId: 'o', domainId: 'd', domain: 'acme.dev',
  ownershipEpoch: epoch, reason: 'reverify-failed', correlationId: 'c', at: '2026-01-01T00:00:00Z',
});
const mapped = (epoch: number, rev: number, host = 'box.acme.dev', enabled = true, eventId = `m${epoch}-${rev}`): DomainBoxMappedEventV1 => ({
  type: 'domain.box-mapped.v1', eventId, orgId: 'o', accountId: 'a', domainId: 'd', ownershipEpoch: epoch,
  mappingRevision: rev, host, boxAzureId: 'vm1', enabled, correlationId: 'c', at: '2026-01-01T00:00:00Z',
});
const unmapped = (epoch: number, rev: number, host = 'box.acme.dev', eventId = `u${epoch}-${rev}`): DomainBoxUnmappedEventV1 => ({
  type: 'domain.box-unmapped.v1', eventId, orgId: 'o', domainId: 'd', ownershipEpoch: epoch,
  mappingRevision: rev, host, correlationId: 'c', at: '2026-01-01T00:00:00Z',
});

const empty = (): ProjectionState => ({ appliedEventIds: [], ownershipEpoch: 0, ownership: 'verifying', hosts: {} });

describe('applyDomainEvent — (1) dedupe by eventId', () => {
  it('drops a DUPLICATE eventId (at-least-once delivery) — applied once', () => {
    let s = empty();
    s = applyDomainEvent(s, verified(1, 'dup'));
    const before = JSON.stringify(s);
    s = applyDomainEvent(s, verified(1, 'dup')); // exact duplicate
    expect(JSON.stringify(s)).toBe(before);
  });
});

describe('applyDomainEvent — (2) the unverified tombstone DOMINATES lower-or-equal epochs', () => {
  it('a higher-epoch unverified disables routing; a DELAYED lower-epoch verified does NOT re-enable it', () => {
    let s = empty();
    s = applyDomainEvent(s, verified(1));
    s = applyDomainEvent(s, unverified(2)); // tombstone at epoch 2 → disabled
    expect(s.ownership).toBe('unverified');
    s = applyDomainEvent(s, verified(1)); // a reordered LOWER-epoch enable arrives late
    expect(s.ownership).toBe('unverified'); // DROPPED — the tombstone dominates
  });

  it('a NEWER verified (higher epoch) DOES re-enable after a tombstone (a legitimate re-claim)', () => {
    let s = empty();
    s = applyDomainEvent(s, unverified(2));
    s = applyDomainEvent(s, verified(3));
    expect(s.ownership).toBe('verified');
    expect(s.ownershipEpoch).toBe(3);
  });
});

describe('applyDomainEvent — (3) box mappings: stale-domain drop + later-revision-wins within an epoch', () => {
  it('drops a box-mapped whose epoch < the current domain epoch (a stale-domain mapping)', () => {
    let s = empty();
    s = applyDomainEvent(s, verified(5));
    s = applyDomainEvent(s, mapped(3, 1)); // epoch 3 < 5 → stale, dropped
    expect(s.hosts['box.acme.dev']).toBeUndefined();
  });

  it('a same-epoch map then a DELAYED earlier-revision unmap leaves the host MAPPED (later revision wins)', () => {
    let s = empty();
    s = applyDomainEvent(s, verified(5));
    s = applyDomainEvent(s, mapped(5, 2)); // revision 2 maps
    s = applyDomainEvent(s, unmapped(5, 1)); // a delayed earlier revision-1 unmap
    expect(s.hosts['box.acme.dev']?.enabled).toBe(true); // revision 2 (later) wins — not resurrected-as-unmapped
  });

  it('a later-revision unmap DOES remove a mapping created by an earlier revision', () => {
    let s = empty();
    s = applyDomainEvent(s, verified(5));
    s = applyDomainEvent(s, mapped(5, 1));
    s = applyDomainEvent(s, unmapped(5, 2));
    expect(s.hosts['box.acme.dev']?.enabled).toBe(false);
  });

  it('a delayed box-mapped{enabled:true} cannot RE-ROUTE a binding a higher-epoch unverified disabled', () => {
    let s = empty();
    s = applyDomainEvent(s, verified(2));
    s = applyDomainEvent(s, mapped(2, 1));
    expect(isHostRoutable(s, 'box.acme.dev')).toBe(true); // routes while verified at the current epoch
    s = applyDomainEvent(s, unverified(3)); // domain disabled at epoch 3 — the kill switch
    expect(isHostRoutable(s, 'box.acme.dev')).toBe(false); // the tombstone disables ALL hosts under the domain
    s = applyDomainEvent(s, mapped(2, 9)); // a delayed same-old-epoch map, high revision — epoch 2 < 3 → dropped
    expect(isHostRoutable(s, 'box.acme.dev')).toBe(false); // still does not route (ownership unverified + stale epoch)
  });
});
