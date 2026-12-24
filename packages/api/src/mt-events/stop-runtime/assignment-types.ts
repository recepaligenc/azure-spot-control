import type { Document } from 'mongodb';
import type { GroupIdentity, Ownership, Priority } from './types';

export interface CauseBinding { identity: GroupIdentity; ownership: Ownership; priority: Priority }
/** Mutable current pointer only. Original facts and arrival tokens stay in stop_evidence. */
export interface EvidenceAssignment extends Document, CauseBinding {
  _id: string; orgId: string; accountId: string; resourceId: string; groupId: string;
  version: number; bindingVersion: number; updatedAt: Date;
  /** Immutable arrival identity, copied from evidence; never the later transfer time. */
  arrivalAt?: Date; arrivalGroup?: string; arrivalSeq?: number;
}
export interface AssignmentTransfer extends Document {
  _id: string; orgId: string; evidenceId: string; accountId: string; resourceId: string;
  historyVersion: number; assignmentVersion: number; from: EvidenceAssignment; to: EvidenceAssignment;
  fromGeneration: number; toGeneration: number; recordedAt: Date;
  /** Downstream publication must retract/switch contributions before this obligation can be acknowledged. */
  state: 'pending' | 'installed'; publicationBatch?: string;
}
