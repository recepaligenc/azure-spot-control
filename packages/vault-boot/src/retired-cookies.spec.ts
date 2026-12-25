import { clearRetiredCookies, clearRetiredCookiesOn, retiredCookiesIn, RETIRED_COOKIE_NAMES } from './retired-cookies';

function recorder() {
  const cleared: Array<{ name: string; options: Record<string, unknown> }> = [];
  return { cleared, res: { clearCookie: (name: string, options: Record<string, unknown> = {}) => { cleared.push({ name, options }); } } };
}

describe('cookies from before the rename are removed at sign-in and sign-out', () => {
  it('knows the four old names, each plain and with the production prefix', () => {
    expect([...RETIRED_COOKIE_NAMES].sort()).toEqual([
      '__Host-spot.csrf', '__Host-spot.gw.csrf', '__Host-spot.gw.sid', '__Host-spot.sid',
      'spot.csrf', 'spot.gw.csrf', 'spot.gw.sid', 'spot.sid',
    ]);
  });

  it('finds only the old cookies the request carries, and leaves the new ones alone', () => {
    expect(retiredCookiesIn('idlezero.sid=a; spot.sid=b; other=c; __Host-spot.gw.csrf=d')).toEqual(['spot.sid', '__Host-spot.gw.csrf']);
    expect(retiredCookiesIn('idlezero.sid=a; idlezero.gw.csrf=b')).toEqual([]);
    expect(retiredCookiesIn(undefined)).toEqual([]);
  });

  it('removes each on path / and marks a prefixed one Secure', () => {
    const { cleared, res } = recorder();
    expect(clearRetiredCookies('spot.gw.sid=1; __Host-spot.sid=2; idlezero.gw.sid=3', res)).toEqual(['__Host-spot.sid', 'spot.gw.sid']);
    expect(cleared).toEqual([
      { name: '__Host-spot.sid', options: { path: '/', httpOnly: true, sameSite: 'lax', secure: true } },
      { name: 'spot.gw.sid', options: { path: '/', httpOnly: true, sameSite: 'lax', secure: false } },
    ]);
  });

  it('as middleware it acts on the named paths only and always passes the request on', () => {
    const run = clearRetiredCookiesOn(/^\/session\/(?:callback|logout)\/?$/);
    for (const [path, expected] of [['/session/logout', 1], ['/session/callback', 1], ['/session/me', 0], ['/api/mt/vms', 0]] as const) {
      const { cleared, res } = recorder();
      let passed = false;
      run({ headers: { cookie: 'spot.gw.sid=1' }, path }, res, () => { passed = true; });
      expect(cleared).toHaveLength(expected);
      expect(passed).toBe(true);
    }
  });
});
