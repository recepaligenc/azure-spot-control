import { quarantineReasonWords } from './quarantine-reason';

describe('quarantineReasonWords', () => {
  const TAG_DRIFT = 'its workspace tag changed outside the app';
  const NOT_FOUND = 'not found — deleted, untagged or no longer readable';

  it.each([
    ['tag-drift', TAG_DRIFT],
    ['not-found', NOT_FOUND],
    // legacy codes written before 2026-10-21 still sit on stored rows
    ['vm-deleted', NOT_FOUND],
    ['spotOrg-removed', TAG_DRIFT],
  ])('reads %p in plain words', (code, words) => {
    expect(quarantineReasonWords(code)).toBe(words);
  });

  it.each(['unknown', 'something-else', '', null, undefined])('reads %p as "reason unknown" and never echoes the code', (code) => {
    expect(quarantineReasonWords(code)).toBe('reason unknown');
  });
});
