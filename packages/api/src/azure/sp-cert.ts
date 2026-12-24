import { X509Certificate } from 'node:crypto';

// Pure validation/parsing for a service-principal client-certificate PEM (§3.6, offline-testable). Azure's
// ClientCertificateCredential (inline PEM) needs BOTH a certificate AND an UNENCRYPTED private key — a
// cert-only or passphrase-protected PEM is accepted by a naive regex but can NEVER authenticate, so the
// account would silently go dark (review MAJOR-1). Reject it at the boundary instead.

/** Returns a human reason the PEM is unusable, or null if it is a usable cert+key PEM. */
export function validateSpCertPem(pem: string): string | null {
  if (!/-----BEGIN CERTIFICATE-----/.test(pem)) return 'must contain a CERTIFICATE block';
  if (/-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(pem)) {
    return 'private key must NOT be passphrase-encrypted (the Azure SDK requires an unencrypted key)';
  }
  if (!/-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/.test(pem)) return 'must include an unencrypted PRIVATE KEY block';
  return null;
}

/** The certificate's true `notAfter` (expiry embedded in the PEM), or null if it can't be parsed. */
export function certNotAfter(pem: string): Date | null {
  try {
    const d = new Date(new X509Certificate(pem).validTo);
    return Number.isNaN(d.getTime()) ? null : d;
  } catch {
    return null; // not a parseable cert (e.g. a test fixture) — caller falls back to the operator-entered date
  }
}
