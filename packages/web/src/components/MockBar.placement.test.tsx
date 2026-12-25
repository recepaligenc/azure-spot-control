/**
 * THE DEV BAR OWNS A STRIP AT THE BOTTOM AND NOTHING ELSE — pinned, because it was only a comment.
 *
 * It used to be `position: sticky; top: 0`, in a fight with the application's own fixed header for the top of the
 * viewport, and at 400px it wrapped to two rows and covered the header entirely: burger, product title and user
 * menu unreachable IN MOCK MODE. Not a shipped defect — this package is a devDependency proven absent from the
 * production build — but it made narrow-viewport verification blind to the header, which is exactly how a
 * navigation defect sat unnoticed until an eyes-on capture could not click through.
 *
 * It was moved to the bottom in August and nothing guarded it, so a future edit could put it back and every suite
 * would stay green. And moving it created the MIRROR defect: `position: fixed` covered the last strip of every
 * page instead, which these tests also pin.
 */
import { describe, expect, it, afterEach } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { MantineProvider } from '@mantine/core';
import { MockBar } from '@idlezero/web-mock';

const draw = () => render(<MantineProvider><MockBar /></MantineProvider>);
afterEach(cleanup);

describe('MockBar placement', () => {
  it('sits at the BOTTOM and never claims the top, where the app header lives', () => {
    const { container } = draw();
    const bar = container.querySelector('[style*="position: fixed"]') as HTMLElement | null;
    expect(bar).not.toBeNull();
    expect(bar!.style.bottom).toBe('0px');
    // The whole point: the top belongs to the application, at every width.
    expect(bar!.style.top).toBe('');
    expect(bar!.style.position).not.toBe('sticky');
  });

  it('RESERVES its own room, so it does not cover the bottom of the page instead', () => {
    draw();
    expect(document.body.style.paddingBottom).toBe('44px');
  });

  it('reserves room for the FIXED navbar too, through the AppShell footer offset — body padding cannot reach it', () => {
    // Body padding moved the page; the navbar is position:fixed, so its last item stayed under the bar (2026-09-22).
    const { unmount } = draw();
    expect(document.documentElement.style.getPropertyValue('--app-shell-footer-offset')).toBe('44px');
    unmount();
    expect(document.documentElement.style.getPropertyValue('--app-shell-footer-offset')).toBe('');
  });

  /** Same-model falsification T13: the AppShell main pads itself by the offset and is a full viewport tall, so body
   *  padding on top made every page scroll by the bar's height. */
  it('does NOT pad the body where an AppShell main already pads itself — the room is reserved once', () => {
    const main = document.createElement('main');
    main.className = 'mantine-AppShell-main';
    document.body.appendChild(main);
    try {
      draw();
      expect(document.body.style.paddingBottom).toBe('');
      expect(document.documentElement.style.getPropertyValue('--app-shell-footer-offset')).toBe('44px');
    } finally {
      main.remove();
    }
  });

  it('re-decides when the shell mounts AFTER the bar (it mounts after sign-in)', async () => {
    draw();
    expect(document.body.style.paddingBottom).toBe('44px');
    const main = document.createElement('main');
    main.className = 'mantine-AppShell-main';
    document.body.appendChild(main);
    try {
      await waitFor(() => expect(document.body.style.paddingBottom).toBe(''));
    } finally {
      main.remove();
    }
    await waitFor(() => expect(document.body.style.paddingBottom).toBe('44px'));
  });

  /** The bar SETS the footer offset; an app footer would have its offset replaced, not added to. This keeps that
   *  a checked fact rather than a hope: the day the app declares a footer, this fails and points here. */
  it('the application declares no AppShell footer (the bar would replace its offset)', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(path);
      }
    };
    walk(join(__dirname, '..'));
    expect(files.length).toBeGreaterThan(20); // the walk really read the app
    const offenders = files.filter((f) => /AppShell\.Footer|<AppShell[^>]*\bfooter=/s.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('gives the room back on unmount, restoring whatever was there before', () => {
    document.body.style.paddingBottom = '7px'; // somebody else's padding must survive
    const { unmount } = draw();
    expect(document.body.style.paddingBottom).toBe('44px');
    unmount();
    expect(document.body.style.paddingBottom).toBe('7px');
    document.body.style.paddingBottom = '';
  });
});
