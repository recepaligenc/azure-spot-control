import { Injectable } from '@nestjs/common';
import { ASSISTANT_SETTINGS_DEFAULTS } from '../../../../contracts/src/m-assistant';
import type { AssistantActionV1, AssistantSettingsV1, AssistantSourceReadV1, AssistantSourceV1, AssistantTopicV1 } from '@idlezero/contracts';
import { OrgStore } from '../org-store';

/** The assistant's settings live beside the org settings doc ('org') in the same tenant collection. */
const SETTINGS_DOC_ID = 'assistant';

/**
 * Persistence for the read-only Assistant (UI-P1-003 wave 8). Planner-owned: every read is filtered by the caller's
 * organisation (the tenant collection itself) AND by the owner (`ownerUserId`) — a chat is private to the person who
 * started it (BUILD-PLAN wave 8, Codex B1). There is no method that reads a thread without an owner.
 */

/** Org roles that may see a record; stored with every tool result and answer so a later role change hides it. */
export type RoleSet = string[];

export interface ThreadDoc {
  _id: string;
  orgId: string;
  ownerUserId: string;
  title: string;
  topic: AssistantTopicV1 | null;
  /** Machine name at creation (shown as the topic label), with the roles that may see it (any member for a vm). */
  topicLabel: string | null;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
  /** Next message sequence number. */
  nextSeq: number;
}

export interface StoredToolResult {
  source: AssistantSourceV1;
  target: string | null;
  /** Roles the source route requires; the result is dropped from history for anyone outside them. */
  roles: RoleSet;
  /** REDACTED text exactly as it was sent to the provider. */
  text: string;
}

export interface MessageDoc {
  _id: string;
  orgId: string;
  threadId: string;
  ownerUserId: string;
  seq: number;
  author: 'user' | 'assistant';
  /** REDACTED. */
  text: string;
  at: Date;
  expiresAt: Date;
  /** Assistant answers: roles that may see it = the intersection of the roles of every source it used. */
  roles?: RoleSet;
  sources?: AssistantSourceReadV1[];
  actions?: AssistantActionV1[];
  toolResults?: StoredToolResult[];
  failed?: true;
}

interface UsageDoc {
  _id: string; // YYYY-MM (UTC)
  reserved: number;
  used: number;
}

export function monthKey(now: Date): string {
  return now.toISOString().slice(0, 7);
}

@Injectable()
export class AssistantStore {
  constructor(private readonly orgStore: OrgStore) {}

  private threads(orgId: string) {
    return this.orgStore.for(orgId).collection<ThreadDoc>('assistant_threads');
  }
  private messages(orgId: string) {
    return this.orgStore.for(orgId).collection<MessageDoc>('assistant_messages');
  }
  private usage(orgId: string) {
    return this.orgStore.for(orgId).collection<UsageDoc>('assistant_usage');
  }

  // ---------------------------------------------------------------- threads (always org + owner)

  listThreads(orgId: string, ownerUserId: string, limit = 100): Promise<ThreadDoc[]> {
    return this.threads(orgId).find({ ownerUserId }).sort({ updatedAt: -1 }).limit(limit).toArray();
  }

  /** The thread when it exists in this org AND belongs to this person; otherwise null (the caller answers 404, never 403). */
  getThread(orgId: string, ownerUserId: string, id: string): Promise<ThreadDoc | null> {
    return this.threads(orgId).findOne({ _id: id, ownerUserId });
  }

  async insertThread(doc: ThreadDoc): Promise<void> {
    await this.threads(doc.orgId).insertOne(doc);
  }

  async renameThread(orgId: string, ownerUserId: string, id: string, title: string): Promise<boolean> {
    const r = await this.threads(orgId).updateOne({ _id: id, ownerUserId }, { $set: { title } });
    return r.matchedCount === 1;
  }

  async deleteThread(orgId: string, ownerUserId: string, id: string): Promise<boolean> {
    const r = await this.threads(orgId).deleteOne({ _id: id, ownerUserId });
    if (r.deletedCount !== 1) return false;
    await this.messages(orgId).deleteMany({ threadId: id, ownerUserId });
    return true;
  }

  /** Reserve `count` sequence numbers on a thread the person owns; bumps updatedAt/expiresAt. Null when not theirs. */
  async reserveSeq(orgId: string, ownerUserId: string, id: string, count: number, now: Date, expiresAt: Date): Promise<number | null> {
    const r = await this.threads(orgId).findOneAndUpdate(
      { _id: id, ownerUserId },
      { $inc: { nextSeq: count }, $set: { updatedAt: now, expiresAt } },
      { returnDocument: 'before' },
    );
    return r ? r.nextSeq : null;
  }

  async insertMessages(orgId: string, docs: MessageDoc[]): Promise<void> {
    if (docs.length) await this.messages(orgId).insertMany(docs, { ordered: true });
  }

  /** Messages of a thread the caller has already proven they own (`getThread`), oldest first. */
  listMessages(orgId: string, ownerUserId: string, threadId: string, limit = 400): Promise<MessageDoc[]> {
    return this.messages(orgId).find({ threadId, ownerUserId }).sort({ seq: 1 }).limit(limit).toArray();
  }

  /** The latest answer per thread for the list's preview line (role-filtered by the caller). */
  latestAnswers(orgId: string, ownerUserId: string, threadIds: string[]): Promise<MessageDoc[]> {
    if (!threadIds.length) return Promise.resolve([]);
    return this.messages(orgId)
      .aggregate<MessageDoc>([
        { $match: { ownerUserId, threadId: { $in: threadIds }, author: 'assistant' } },
        { $sort: { seq: -1 } },
        { $group: { _id: '$threadId', doc: { $first: '$$ROOT' } } },
        { $replaceRoot: { newRoot: '$doc' } },
      ])
      .toArray();
  }

  // ---------------------------------------------------------------- settings (one doc in the org's `settings` collection)

  async getSettings(orgId: string): Promise<AssistantSettingsV1> {
    const d = await this.orgStore.for(orgId).collection<{ _id: string } & Partial<AssistantSettingsV1>>('settings').findOne({ _id: SETTINGS_DOC_ID });
    const s = { ...ASSISTANT_SETTINGS_DEFAULTS, ...(d ?? {}) };
    return { enabled: s.enabled === true, sources: s.sources, monthlyQuestionLimit: s.monthlyQuestionLimit, retentionDays: s.retentionDays };
  }

  async putSettings(orgId: string, s: AssistantSettingsV1): Promise<void> {
    await this.orgStore.for(orgId).collection<{ _id: string } & AssistantSettingsV1>('settings').updateOne({ _id: SETTINGS_DOC_ID }, { $set: s }, { upsert: true });
  }

  // ---------------------------------------------------------------- monthly question budget (Codex B4)

  /**
   * Take ONE question from the organisation's monthly budget, atomically: the conditional `$inc` only matches while
   * `reserved < limit`, so parallel requests at the limit cannot overspend — no reservation, no provider call.
   */
  async reserveQuestion(orgId: string, month: string, limit: number): Promise<boolean> {
    if (limit <= 0) return false;
    const coll = this.usage(orgId);
    try {
      await coll.updateOne({ _id: month }, { $setOnInsert: { reserved: 0, used: 0 } }, { upsert: true });
    } catch (e) {
      if ((e as { code?: number }).code !== 11000) throw e; // a parallel first write created it — fine
    }
    const r = await coll.findOneAndUpdate({ _id: month, reserved: { $lt: limit } }, { $inc: { reserved: 1 } }, { returnDocument: 'after' });
    return r !== null;
  }

  /** Give an unused reservation back (no provider call was made for it). */
  async releaseQuestion(orgId: string, month: string): Promise<void> {
    await this.usage(orgId).updateOne({ _id: month, reserved: { $gt: 0 } }, { $inc: { reserved: -1 } });
  }

  /** Count a question whose provider call(s) were made (answered or failed after the call). */
  async markQuestionUsed(orgId: string, month: string): Promise<void> {
    await this.usage(orgId).updateOne({ _id: month }, { $inc: { used: 1 } });
  }

  async usageOf(orgId: string, month: string): Promise<{ reserved: number; used: number }> {
    const d = await this.usage(orgId).findOne({ _id: month });
    return { reserved: d?.reserved ?? 0, used: d?.used ?? 0 };
  }
}
