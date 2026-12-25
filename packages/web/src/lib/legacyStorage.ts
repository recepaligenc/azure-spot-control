import { debugLog } from './debug';

/**
 * Carries browser storage over the product rename (OSS-P2-005): a draft, journal or preference saved under an old key
 * name must still be found after the update. This table is the ONLY place that knows the old names; each row names the
 * storage area its key really uses (the draft is per tab on purpose, see createDraft.ts).
 */
const RENAMED_KEYS: ReadonlyArray<{ area: 'localStorage' | 'sessionStorage'; from: string; to: string }> = [
  // The debug switch goes first, so a failure on a later row is already logged for someone who had it on.
  { area: 'localStorage', from: 'spot.debug', to: 'idlezero.debug' },
  { area: 'sessionStorage', from: 'spotctl.create.draft.v1', to: 'idlezero.create.draft.v1' },
  { area: 'localStorage', from: 'spotctl.create.journal.v1', to: 'idlezero.create.journal.v1' },
  { area: 'localStorage', from: 'spotctl.templates.dismissedAttempts.v1', to: 'idlezero.templates.dismissedAttempts.v1' },
  { area: 'localStorage', from: 'spot.navRail', to: 'idlezero.navRail' },
];

/** Call once at app start, before anything reads these keys. Calling it again is harmless. */
export function migrateLegacyStorage(): void {
  for (const { area, from, to } of RENAMED_KEYS) {
    try {
      const storage = window[area]; // inside the try: with site data blocked, reading the property itself throws
      const old = storage.getItem(from);
      if (old === null) continue;
      // A value under the new name is newer than the old one, so it wins.
      if (storage.getItem(to) === null) storage.setItem(to, old);
      storage.removeItem(from); // only after the copy succeeded: a full storage must not lose the value
    } catch (e) {
      debugLog('storage.legacy-key.failed', { area, key: to, error: String(e) }); // never a reason to stop app start
    }
  }
}
