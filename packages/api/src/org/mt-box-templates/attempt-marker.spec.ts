import { BadRequestException, ConflictException, HttpException } from '@nestjs/common';
import { hasNoAttemptMarker, withNoAttempt } from './attempt-marker';
import { decideReplay } from './create-attempt';
import type { AttemptRowView, CreateTombstoneDoc } from './box-template.types';

describe('attempt: none — the pre-reservation marker (R4-04/R5-03)', () => {
  it('marks a 400 / 402 / 409 and keeps its status and message', () => {
    for (const [ex, status] of [[new BadRequestException('bad region'), 400], [new HttpException('PLAN_LIMIT', 402), 402], [new ConflictException('a box named "x" already exists')]] as const) {
      const marked = withNoAttempt(ex);
      expect(marked.getStatus()).toBe(status ?? 409);
      expect(hasNoAttemptMarker(marked)).toBe(true);
      expect((marked.getResponse() as { message: unknown }).message).toBeDefined();
    }
  });

  it('keeps a structured body\'s own fields (code, category) and adds only the marker', () => {
    const marked = withNoAttempt(new HttpException({ statusCode: 402, code: 'PLAN_LIMIT', message: 'cap' }, 402));
    expect(marked.getResponse()).toEqual({ statusCode: 402, code: 'PLAN_LIMIT', message: 'cap', attempt: 'none' });
  });

  it('does not mutate the original exception', () => {
    const original = new BadRequestException({ statusCode: 400, message: 'm' });
    withNoAttempt(original);
    expect(hasNoAttemptMarker(original)).toBe(false);
  });

  it('an unmarked exception, a non-HTTP error and a body with another attempt value are not "no attempt"', () => {
    expect(hasNoAttemptMarker(new ConflictException('x'))).toBe(false);
    expect(hasNoAttemptMarker(new Error('boom'))).toBe(false);
    expect(hasNoAttemptMarker(new HttpException({ attempt: 'some' }, 409))).toBe(false);
    expect(hasNoAttemptMarker(null)).toBe(false);
  });

  it('NO replay answer ever carries the marker — a replay is about an attempt that exists, so the journal stays open', () => {
    const row = (over: Partial<AttemptRowView>): AttemptRowView => ({
      _id: 'v', azureId: 'pending:v', accountId: 'a', name: 'n', powerState: 'creating', createRequestId: 'r', payloadHash: 'h', createState: null, createLeftovers: [], createProgress: null, fromTemplate: null, ...over,
    });
    const tomb = (state: CreateTombstoneDoc['state']): CreateTombstoneDoc => ({
      _id: 't', orgId: 'o', requestId: 'r', state, payloadHash: 'h', accountId: 'a', boxName: 'n', boxId: 'v', error: null, fromTemplate: null, createProgress: null, resolved: false, appends: [], createdAt: new Date(),
    });
    const answers = [
      decideReplay({ row: row({}), tombstone: null, hash: 'h' }),
      decideReplay({ row: row({ createState: 'compensation-unresolved' }), tombstone: null, hash: 'h' }),
      decideReplay({ row: row({ createState: 'landed-incomplete', azureId: '/subscriptions/s/vm' }), tombstone: null, hash: 'h' }),
      decideReplay({ row: row({}), tombstone: null, hash: 'different' }),
      decideReplay({ row: null, tombstone: tomb('deleted'), hash: 'h' }),
      decideReplay({ row: null, tombstone: tomb('reaped-unresolved'), hash: 'h' }),
      decideReplay({ row: null, tombstone: tomb('failed-safely'), hash: 'h' }),
    ];
    for (const a of answers) {
      expect(a.action).toBe('reject');
      if (a.action === 'reject') expect(a.body).not.toHaveProperty('attempt');
    }
  });
});
