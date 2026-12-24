/**
 * PURE domain — the AWS instance-ARN ↔ canonical `VmLocatorV1` parse/round-trip (design §1, codex F3).
 *
 * The canonical box id is an EC2 **instance ARN** (`arn:aws:ec2:<region>:<acct>:instance/i-…`), but the EC2 SDK
 * (`DescribeInstances`/`StartInstances`/`StopInstances`) takes an **instance-id** (`i-…`), NOT the ARN. So the
 * adapter parses `{ region, instance-id }` out of the ARN and feeds the instance-id to the native call — the ARN
 * is never sent to EC2. Zero I/O; trivially unit-testable (a parse bug reproduces with a string, no AWS — §3.7).
 *
 * SECURITY (design §6 T6/A3): `INSTANCE_ARN` is the grammar gate. A free-form / traversal-shaped / injected id
 * (`../../x`, a bare word, an arbitrary URL) does NOT match → the caller marks it malformed BEFORE any SDK call or
 * collection-name build, so a grammar-invalid id never reaches EC2 or the store (mirrors `azure-event-adapter`).
 */
import type { VmLocatorV1 } from '../provider-seam';

/**
 * The full EC2 instance-ARN grammar (T6 — the AWS analog of `VM_RESOURCE_ID`): a usable box id MUST be a
 * well-formed `arn:aws:ec2:<region>:<12-digit-account>:instance/i-<hex>`. Anchored, case-insensitive on the hex.
 * The region is the AWS region token grammar; the account is exactly 12 digits; the instance-id is `i-` + hex.
 */
export const INSTANCE_ARN = /^arn:aws:ec2:([a-z]{2}-[a-z]+-\d+):(\d{12}):instance\/(i-[0-9a-f]+)$/i;

/** A safe string read — coerces only real strings, never an object/array (defends against injected shapes). */
function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** True iff `id` is a well-formed EC2 instance ARN (the grammar gate). Fail-closed on blank/non-string. */
export function isWellFormedInstanceArn(id: unknown): boolean {
  return INSTANCE_ARN.test(str(id));
}

/**
 * Extract the 12-digit AWS account embedded in an instance ARN (group 2 of the grammar), or null when the id is not
 * a well-formed ARN. The caller compares it to the assumed-role account so a cross-account ARN never reaches EC2
 * (A3 IDOR — the ARN's account is part of the authority, not just its region/instance-id).
 */
export function accountOfInstanceArn(arn: unknown): string | null {
  const m = INSTANCE_ARN.exec(str(arn));
  return m ? m[2] : null;
}

/**
 * Parse an EC2 instance ARN into the canonical `VmLocatorV1` the seam carries. Returns null when the id is NOT a
 * well-formed ARN (the caller treats null as malformed — never a guess). `name` is the instance-id `i-…` the EC2
 * API takes; `resourceId` keeps the opaque ARN (the dedupe/UI key); `region` is parsed from the ARN.
 */
export function arnToLocator(arn: unknown): VmLocatorV1 | null {
  const s = str(arn);
  const m = INSTANCE_ARN.exec(s);
  if (!m) return null;
  const [, region, , instanceId] = m;
  return {
    resourceId: s,
    region,
    name: instanceId, // the instance-id `i-…` — EC2 takes THIS, never the ARN
  };
}

/**
 * Re-compose the canonical instance ARN from a locator's parts (the round-trip inverse of `arnToLocator`). Used to
 * normalize a state-change event (which carries only `region` + instance-id) back to its canonical ARN id. Returns
 * null if the parts can't form a valid ARN (region/account/instance-id missing or malformed) — never a guessed id.
 */
export function locatorToArn(account: string, region: string, instanceId: string): string | null {
  if (!/^\d{12}$/.test(account)) return null;
  if (!/^[a-z]{2}-[a-z]+-\d+$/i.test(region)) return null;
  if (!/^i-[0-9a-f]+$/i.test(instanceId)) return null;
  const arn = `arn:aws:ec2:${region}:${account}:instance/${instanceId}`;
  // re-validate through the SAME grammar gate (no path that produces a non-matching ARN)
  return INSTANCE_ARN.test(arn) ? arn : null;
}
