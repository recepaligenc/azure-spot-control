import { notificationCursor, parseNotificationCursor } from './notification-stream.store';

describe('notification reconnect positions grant no authority', () => {
  const epoch = '00000000-0000-4000-8000-000000000001';
  it('round-trips a safe position only for the authenticated tenant', () => {
    const cursor = notificationCursor('orgA', epoch, 42);
    expect(parseNotificationCursor(cursor, 'orgA')).toEqual({ epoch, seq: 42 });
    expect(parseNotificationCursor(cursor, 'orgB')).toBeNull();
  });
  it.each(['', 'orgA.bad.1', `orgA.${epoch}.-1`, `orgA.${epoch}.01`, `orgA.${epoch}.9007199254740992`, '../tenant', 'x'.repeat(201), undefined])('rejects malformed/unsafe position %s', value => {
    expect(parseNotificationCursor(value, 'orgA')).toBeNull();
  });
});
