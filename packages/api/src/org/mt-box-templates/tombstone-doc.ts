import { randomBytes } from 'node:crypto';
import type { CreateTombstoneDoc } from './box-template.types';

export type NewTombstone = Omit<CreateTombstoneDoc, '_id' | 'orgId' | 'createdAt' | 'resolved' | 'appends'> & Partial<Pick<CreateTombstoneDoc, 'resolved' | 'appends'>>;

/** A tombstone document, org-stamped. Pure, so the tombstone repo and the account-removal transaction build the SAME shape. */
export function newTombstoneDoc(orgId: string, t: NewTombstone): CreateTombstoneDoc {
  return { _id: 't' + randomBytes(12).toString('hex'), orgId, resolved: false, appends: [], createdAt: new Date(), ...t } as CreateTombstoneDoc;
}
