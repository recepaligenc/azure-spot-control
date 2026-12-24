import { validateSpCertPem, certNotAfter } from './sp-cert';

const CERT = '-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----';
const KEY = '-----BEGIN PRIVATE KEY-----\nMIIfake\n-----END PRIVATE KEY-----';

describe('validateSpCertPem', () => {
  it('accepts a cert + unencrypted private key (returns null)', () => {
    expect(validateSpCertPem(`${CERT}\n${KEY}`)).toBeNull();
    expect(validateSpCertPem(`${CERT}\n-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----`)).toBeNull();
    expect(validateSpCertPem(`${CERT}\n-----BEGIN EC PRIVATE KEY-----\nx\n-----END EC PRIVATE KEY-----`)).toBeNull();
  });

  it('REJECTS a PEM with no certificate block', () => {
    expect(validateSpCertPem(KEY)).toMatch(/CERTIFICATE block/i);
  });

  it('REJECTS a cert-only PEM (no private key) — it could never authenticate', () => {
    expect(validateSpCertPem(CERT)).toMatch(/PRIVATE KEY/i);
  });

  it('REJECTS a passphrase-encrypted private key (Azure SDK needs it unencrypted)', () => {
    expect(validateSpCertPem(`${CERT}\n-----BEGIN ENCRYPTED PRIVATE KEY-----\ny\n-----END ENCRYPTED PRIVATE KEY-----`)).toMatch(/passphrase-encrypted/i);
  });
});

describe('certNotAfter', () => {
  it('returns null for an unparseable (fake) cert — caller falls back to the operator date', () => {
    expect(certNotAfter(`${CERT}\n${KEY}`)).toBeNull();
    expect(certNotAfter('garbage')).toBeNull();
  });
});
