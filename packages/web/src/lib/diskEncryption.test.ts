import { describe, expect, it } from 'vitest';
import { diskEncryptionLabel, DISK_ENCRYPTION_NOTE } from './diskEncryption';

/**
 * The value was produced by the API and carried in the contract since the multi-tenant cut-over and NOTHING
 * rendered it (finding `api-capabilities-unreachable-from-ui`, group A of decision D13).
 */
describe('diskEncryptionLabel', () => {
  it('names whose key it is, for each answer Azure gives', () => {
    expect(diskEncryptionLabel('platform').text).toBe('Azure key');
    expect(diskEncryptionLabel('customer').text).toBe('your key');
    expect(diskEncryptionLabel('double').text).toBe('Azure + your key');
  });

  it('treats an unreadable value as a MISSING ANSWER, never as unprotected data', () => {
    const u = diskEncryptionLabel('unknown');
    expect(u.text).toBe('key unknown');
    expect(u.dim).toBe(true);
    // The wording must not let a reader infer that the disk is unencrypted — an Azure managed disk always is.
    expect(u.text).not.toMatch(/none|off|unencrypted|not encrypted|disabled/i);
  });

  it('a value this build has never seen falls back to the same honest answer, not to "platform"', () => {
    // Defaulting an unrecognised future enum to `platform` would INVENT a security fact about a real disk.
    const future = diskEncryptionLabel('EncryptionWithSomethingNew' as never);
    expect(future.text).toBe('key unknown');
    expect(future.dim).toBe(true);
  });

  it('only a missing reading is dimmed — the normal case is not styled as a problem', () => {
    expect(diskEncryptionLabel('platform').dim).toBe(false);
    expect(diskEncryptionLabel('customer').dim).toBe(false);
    expect(diskEncryptionLabel('double').dim).toBe(false);
  });

  it('the footnote says which key, and explicitly that encryption is not the question', () => {
    expect(DISK_ENCRYPTION_NOTE).toMatch(/always encrypted at rest/i);
    expect(DISK_ENCRYPTION_NOTE).toMatch(/which key/i);
  });
});
