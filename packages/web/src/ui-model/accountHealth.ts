import type { CloudConnectionV1 } from '@idlezero/contracts';
import type { MtAccount } from '../api';
import type { ConnectionChip } from './connectionState';

/**
 * The merged Cloud accounts list (UI redesign wave 7, Mock 2): every row says what is wrong in one chip and what that
 * MEANS for the customer in one line ("machines can't be managed", "cost won't show"). Pure — derived only from the
 * saved rows the list already reads (`/mt/accounts`, `/mt/cloud-connections`); no provider call is made for it, so a
 * line never claims more than the last stored check (CLAUDE.md verification-UI rule (a)).
 */

/** The one-line consequence of an Azure account's stored health. */
export function azureConsequence(a: Pick<MtAccount, 'health' | 'healthStatus'>): string {
  switch (a.healthStatus) {
    case 'ok': return 'Passed its last access check';
    case 'token-error': return 'Sign-in fails, so machines can’t be managed';
    case 'secret-expired': return 'Secret expired, so machines can’t be managed';
    case 'secret-expiring': return 'Still working; replace the secret before it expires';
    case 'role-blocked': return 'A permission is missing, so machines can’t be managed';
    case 'cost-blocked': return 'Machines work, but cost won’t show';
    case 'unchecked': return 'Not checked yet; verify it to see what works';
    default:
      if (a.health === 'healthy') return 'Passed its last access check';
      if (a.health === 'down') return 'Machines can’t be managed';
      return 'Needs attention; open it to see which check failed';
  }
}

/** An AWS connection's row state: chip, consequence and whether the row's one action is a repair. */
export interface AwsRowHealth extends ConnectionChip { consequence: string; needsFix: boolean }

/**
 * PURE: the AWS row state from the saved connection record. The first problem wins, in the order a customer feels it:
 * the connection itself, then power access (machines), then billing access (cost), then schedule access.
 */
export function awsRowHealth(c: Pick<CloudConnectionV1, 'status' | 'errorCode' | 'awsControl' | 'awsBilling' | 'awsSchedule'>): AwsRowHealth {
  if (c.status === 'pending') return { label: 'setup not finished', color: 'blue', consequence: 'Machines aren’t listed until the setup is verified', needsFix: true };
  if (c.status === 'error') return { label: 'broken: connection', color: 'red', consequence: 'Machines can’t be read until the connection is fixed', needsFix: true };
  if (c.status === 'disconnected') return { label: 'disconnected', color: 'gray', consequence: 'Application access is disabled', needsFix: false };
  if (c.awsControl?.status !== 'verified') return { label: 'attention: power access missing', color: 'yellow', consequence: 'Machines are listed but can’t be started or stopped', needsFix: true };
  if (c.awsBilling?.status !== 'trust-verified') return { label: 'attention: cost access missing', color: 'yellow', consequence: 'Machines work, but cost won’t show', needsFix: true };
  if (c.awsSchedule?.status !== 'verified') return { label: 'attention: schedule access missing', color: 'yellow', consequence: 'Machines work, but active hours can’t be applied', needsFix: true };
  return { label: 'connected', color: 'green', consequence: 'Passed its last setup checks', needsFix: false };
}

/** One row of the AWS account's health-check tab. */
export interface AwsCheck { name: string; state: string; color: string; detail: string }

const when = (iso: string | null | undefined): string | null => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? new Date(t).toLocaleString() : null;
};

/**
 * PURE: the AWS account's stored checks. EVIDENCE FRESHNESS (CLAUDE.md verification-UI rule (b)): while the connection
 * itself is not working, a dependent access check's old pass never reads as current — it reads "unknown" with the time
 * it was last verified.
 */
export function awsChecks(c: Pick<CloudConnectionV1, 'status' | 'errorCode' | 'verifiedAt' | 'awsControl' | 'awsBilling' | 'awsSchedule' | 'signingKey'>): AwsCheck[] {
  const connected = c.status === 'connected';
  const connection: AwsCheck = {
    name: 'Connection',
    state: c.status,
    color: connected ? 'green' : c.status === 'error' ? 'red' : 'gray',
    detail: c.errorCode ? `Error: ${c.errorCode}` : when(c.verifiedAt) ? `Verified ${when(c.verifiedAt)}` : 'Not verified yet',
  };
  const dependent = (name: string, status: string | undefined, passed: string, at: string | null | undefined, optional = false): AwsCheck => {
    const last = when(at);
    if (!connected) return { name, state: 'unknown', color: 'gray', detail: `Connection not working${last ? ` · last verified ${last}, not re-verified` : ''}` };
    if (!status) return { name, state: 'not prepared', color: optional ? 'gray' : 'yellow', detail: optional ? 'Optional' : 'Not set up' };
    if (status === passed) return { name, state: status, color: 'green', detail: last ? `Verified ${last}` : 'Verified' };
    return { name, state: status, color: status === 'revoked' ? 'red' : 'yellow', detail: last ? `Last verified ${last}` : 'Not verified yet' };
  };
  const rows = [
    connection,
    dependent('Power access (start and stop)', c.awsControl?.status, 'verified', c.awsControl?.verifiedAt),
    dependent('Billing access (tagged cost)', c.awsBilling?.status, 'trust-verified', c.awsBilling?.trustVerifiedAt, true),
    dependent('Schedule access (active hours)', c.awsSchedule?.status, 'verified', c.awsSchedule?.verifiedAt),
  ];
  if (c.signingKey) rows.push({ name: 'Signing key', state: c.signingKey.status, color: c.signingKey.status === 'unavailable' ? 'red' : 'gray', detail: c.signingKey.kid ?? 'unbound' });
  return rows;
}
