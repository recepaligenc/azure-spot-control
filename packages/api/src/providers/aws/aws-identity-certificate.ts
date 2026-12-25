import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ServiceUnavailableException } from '@nestjs/common';
import { fromProcess } from '@aws-sdk/credential-provider-process';
import type { STSClientConfig } from '@aws-sdk/client-sts';

/**
 * When the app's own AWS client certificate ends, or null when none is configured or it cannot be read (PLAT-P2-026).
 * Read on every call: a renewal replaces the file while the app runs. A certificate is public; no key is read here.
 */
export function awsCertificateExpiresAt(): Date | null {
  const file = process.env.AWS_IDENTITY_CERTIFICATE_FILE;
  if (!file) return null;
  try {
    const end = new Date(new X509Certificate(readFileSync(file)).validTo);
    return Number.isFinite(end.getTime()) ? end : null;
  } catch { return null; }
}

/**
 * The one source of the app's own AWS credentials. With a certificate identity (docker-compose.aws-identity.yml) it is
 * the named profile's credential_process and NOTHING else: keys in the environment, a shared credentials file or the
 * host's own role can never stand in for it, and a missing setting refuses instead of falling back. Without one,
 * `undefined` keeps the documented workload role of a deployment that runs on AWS itself (.env.example).
 */
export function awsRuntimeCredentials(): STSClientConfig['credentials'] {
  if (!process.env.AWS_IDENTITY_CERTIFICATE_FILE) return undefined;
  const profile = process.env.AWS_PROFILE, configFilepath = process.env.AWS_CONFIG_FILE;
  if (!profile || !configFilepath) throw new ServiceUnavailableException({ code: 'vendor-unconfigured', message: 'AWS vendor runtime identity is not configured' });
  return fromProcess({ profile, configFilepath, filepath: '/dev/null', ignoreCache: true });
}
