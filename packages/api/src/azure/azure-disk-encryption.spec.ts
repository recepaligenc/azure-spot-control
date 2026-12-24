import { mapDiskEncryption } from './azure-disk.service';

describe('mapDiskEncryption', () => {
  it('maps Azure encryption types to the contract enum', () => {
    expect(mapDiskEncryption('EncryptionAtRestWithCustomerKey')).toBe('customer');
    expect(mapDiskEncryption('EncryptionAtRestWithPlatformAndCustomerKeys')).toBe('double');
    expect(mapDiskEncryption('EncryptionAtRestWithPlatformKey')).toBe('platform');
  });
  it('treats undefined as platform-managed (Azure always encrypts at rest — never "none")', () => {
    expect(mapDiskEncryption(undefined)).toBe('platform');
  });
  it('maps an unrecognised future type to "unknown" (honest, not a false "platform")', () => {
    expect(mapDiskEncryption('EncryptionAtRestWithSomethingNew')).toBe('unknown');
  });
});
