import { ConflictException } from '@nestjs/common';
import type { CloudConnectionDoc } from './cloud-connections.repo';
import { generationOf } from '../../azure/ownership-names';
/** Ownership identifies a connection's resources, independently of rotating inventory/power/billing trust secrets. */
export function knownAwsOwnershipNonce(doc: CloudConnectionDoc): string | null {
  const values = [doc.aws?.ownershipNonce, doc.aws?.control?.nonce, doc.aws?.billing?.ownershipNonce, doc.aws?.schedule?.nonce].filter((v): v is string => v !== undefined);
  if (values.some(v => generationOf(v) === null) || new Set(values).size > 1) throw new ConflictException('AWS ownership scope is inconsistent; repair it before preparing another grant');
  return values[0] ?? null;
}
