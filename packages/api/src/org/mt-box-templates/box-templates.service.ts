import { BadRequestException, ConflictException, HttpException, HttpStatus, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import type {
  BoxTemplateV1, CreateBoxTemplateRequestV1, DeleteTemplateReceiptV1, StartAgainKeptDiskV1, StartAgainPrefillV1, TemplateSshKeyV1,
} from '@idlezero/contracts';
import { UserStore } from '../../users/user-store.service';
import { MtSshKeysService } from '../mt-ssh-keys/mt-ssh-keys.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MongoVmsRepo, type VmDoc } from '../repos/vms.repo';
import type { OrgContext } from '../org.service';
import { BoxStorageReader, KeptDiskReader } from './box-storage.reader';
import { buildTemplateSettings, sourceKindOf } from './build-settings';
import { BoxTemplatesRepo, duplicateOn, isDuplicateKey } from './box-templates.repo';
import { REQUEST_ID_REUSED, TEMPLATE_NAME_TAKEN, PENDING_PREFIX } from './create-attempt';
import { KeptDiskHoldsRepo } from './kept-disk-holds.repo';
import { payloadHash } from './payload-hash';
import { receiptMatches, type ReceiptTarget } from './template-receipt';
import { nameKey, REQUEST_ID_RE, templateNameError } from './template-name';
import type { BoxTemplateDoc } from './box-template.types';

// The shapes of `GET mt/box-templates/:id/start-again` are published in @idlezero/contracts; they are imported, never re-declared here.
/** `GET mt/box-templates/:id/start-again` — the template as the reader may see it, plus the kept-disk eligibility read. */
export type BoxTemplateStartAgainV1 = StartAgainPrefillV1;

const newTemplateId = (): string => 'tpl' + randomBytes(12).toString('hex');
const newVersionId = (): string => 'tv' + randomBytes(12).toString('hex');

/** The stored document as the contract shape: internal keys (`_id`, `orgId`, `nameLower`, `requestId`, `payloadHash`) stay behind. */
export function toTemplateV1(doc: BoxTemplateDoc): BoxTemplateV1 {
  return {
    id: doc.id, versionId: doc.versionId, name: doc.name, createdAt: doc.createdAt, createdBy: doc.createdBy,
    source: { ...doc.source, deleteOperationIds: [...doc.source.deleteOperationIds] },
    settings: doc.settings, os: doc.os, reference: doc.reference ? { ...doc.reference } : null,
  };
}

@Injectable()
export class BoxTemplatesService {
  constructor(
    private readonly repo: BoxTemplatesRepo,
    private readonly vms: MongoVmsRepo,
    private readonly storage: BoxStorageReader,
    private readonly keptReader: KeptDiskReader,
    private readonly sshKeys: MtSshKeysService,
    private readonly audit: MongoAuditRepo,
    private readonly holds: KeptDiskHoldsRepo,
    @Optional() private readonly users?: UserStore,
  ) {}

  // ── save (from the delete dialog) ───────────────────────────────────────────────────────────────────────────────────
  /**
   * `POST mt/box-templates`. The SERVER builds the template from what it reads itself (the box row, Azure's disks), saves it
   * durably BEFORE the delete is accepted, and refuses a template for a machine it cannot pin down. Idempotent per
   * `requestId`: same payload → the same template (`created: false`); a different payload → 409 REQUEST_ID_REUSED.
   */
  async save(ctx: OrgContext, req: CreateBoxTemplateRequestV1, now: Date = new Date()): Promise<{ template: BoxTemplateV1; created: boolean }> {
    const nameErr = templateNameError(req.name);
    if (nameErr) throw new BadRequestException(nameErr);
    if (typeof req.requestId !== 'string' || !REQUEST_ID_RE.test(req.requestId)) throw new BadRequestException('requestId must be a UUID');
    const hash = payloadHash({ boxId: req.boxId, name: req.name, dataDiskChoice: req.dataDiskChoice, sshKey: req.sshKey });

    const prior = await this.repo.findByRequestId(ctx, req.requestId);
    if (prior) return { template: await this.replay(ctx, prior, hash), created: false };

    const box = await this.vms.get(ctx, req.boxId);
    if (!box) throw new NotFoundException('box not found'); // a cross-org id is not in this org's collection
    if (box.azureId.startsWith(PENDING_PREFIX)) throw new ConflictException('this box is still being created — save the template when it is ready');
    if (await this.repo.findByNameLower(ctx, nameKey(req.name))) {
      // A matching request may have committed after our first lookup and now owns this name.
      // Reuse its receipt (and payload check), just as the insert-race recovery below does.
      const winner = await this.repo.findByRequestId(ctx, req.requestId);
      if (winner) return { template: await this.replay(ctx, winner, hash), created: false };
      throw this.nameTaken();
    }

    const kind = sourceKindOf(box.azureId);
    const storage = await this.storage.read(ctx, box); // a failed read rejects (→ 502): nothing is saved
    let vmId = '';
    if (kind === 'real') {
      if (!box.vmId) throw new ConflictException('box identity not yet observed — refresh and retry'); // R3-07
      if (storage.kind !== 'real' || !storage.vmId || storage.vmId !== box.vmId) {
        throw new ConflictException('the VM at this address is not the machine this box was — it was replaced; refresh the box list');
      }
      vmId = box.vmId;
    }
    const sshKey = await this.resolveSshKey(ctx, box, req.sshKey);
    const settings = buildTemplateSettings({ row: box, storage, dataDiskChoice: req.dataDiskChoice, sshKey, now });
    const dd = settings.dataDisk;
    const id = newTemplateId();
    const doc: BoxTemplateDoc = {
      _id: id, orgId: ctx.orgId, id, versionId: newVersionId(), name: req.name, nameLower: nameKey(req.name),
      requestId: req.requestId, payloadHash: hash, createdAt: now.toISOString(),
      createdBy: { userId: ctx.userId, label: await this.labelOf(ctx.userId) },
      source: { boxId: box._id, boxName: box.name, kind, azureId: box.azureId, vmId, deleteOperationIds: [] },
      settings, os: { image: 'ubuntu-22.04', version: 'latest-at-create' },
      reference: dd.kind === 'known' && dd.value.kind === 'kept' ? { kind: 'kept', state: 'available' } : null,
    };
    try {
      await this.repo.create(ctx, doc);
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
      // A concurrent save of the SAME request id won the race: answer exactly as a replay would. This is checked BEFORE the
      // name, because that winner also owns the name — Mongo may report either unique key, and it is a replay, not a clash.
      const winner = await this.repo.findByRequestId(ctx, req.requestId);
      if (winner) return { template: await this.replay(ctx, winner, hash), created: false };
      if (duplicateOn(err) === 'nameLower') throw this.nameTaken();
      throw err;
    }
    await this.auditSaved(ctx, doc, box);
    return { template: await this.project(ctx, doc), created: true };
  }

  private async replay(ctx: OrgContext, prior: BoxTemplateDoc, hash: string): Promise<BoxTemplateV1> {
    if (prior.payloadHash !== hash) {
      throw new HttpException(
        { statusCode: HttpStatus.CONFLICT, code: REQUEST_ID_REUSED, message: 'this request id was already used for a different request — a new request needs a new id' },
        HttpStatus.CONFLICT,
      );
    }
    // a crash between the insert and the audit row heals here: the audit id is deterministic per request id
    await this.auditSaved(ctx, prior, null);
    return this.project(ctx, prior);
  }

  private nameTaken(): HttpException {
    return new HttpException({ statusCode: HttpStatus.CONFLICT, code: TEMPLATE_NAME_TAKEN, message: 'a template with this name already exists — pick another name' }, HttpStatus.CONFLICT);
  }

  /**
   * SSH: `{kind:'saved', keyId}` must be visible to the CALLER (their personal keys + the org's) and match one of the BOX's
   * fingerprints, else 400. A template never holds key material — only the reference and the fingerprint.
   */
  private async resolveSshKey(ctx: OrgContext, box: VmDoc, req: CreateBoxTemplateRequestV1['sshKey']): Promise<TemplateSshKeyV1> {
    if (req.kind === 'none') {
      if ((req as { keyId?: unknown }).keyId !== undefined) throw new BadRequestException('sshKey "none" takes no keyId');
      return { kind: 'none' };
    }
    if (req.kind !== 'saved' || typeof req.keyId !== 'string') throw new BadRequestException('sshKey must be {kind:"saved", keyId} or {kind:"none"}');
    const list = await this.sshKeys.list(ctx);
    const key = [...list.personal, ...list.org].find((k) => k.id === req.keyId);
    if (!key) throw new BadRequestException('no such saved key is visible to you');
    const boxPrints = new Set<string>([
      ...(box.assignedSshKeys ?? []).map((k) => k.fingerprint),
      ...(box.sshKeyObservation?.fingerprints ?? []),
    ]);
    if (!boxPrints.has(key.fingerprint)) throw new BadRequestException('this is not that box\'s key');
    return { kind: 'saved', keyId: key.id, fingerprint: key.fingerprint, scope: key.scope === 'user' ? 'personal' : 'org' };
  }

  private async labelOf(userId: string): Promise<string> {
    try {
      return (await this.users?.usernamesByIds([userId]))?.get(userId) ?? userId;
    } catch {
      return userId; // a label is for display; the user id is the authority
    }
  }

  private async auditSaved(ctx: OrgContext, doc: BoxTemplateDoc, box: Pick<VmDoc, 'azureId' | 'name'> | null): Promise<void> {
    await this.audit.append(ctx, {
      actorUserId: ctx.userId, action: 'box-template-saved', vmAzureId: doc.source.azureId,
      detail: `template "${doc.name}" (${doc.id}) saved from box ${box?.name ?? doc.source.boxName}`,
      providerEventId: `box-template-save:${doc.requestId}`,
    });
  }

  // ── reads ───────────────────────────────────────────────────────────────────────────────────────────────────────────
  async list(ctx: OrgContext): Promise<BoxTemplateV1[]> {
    const docs = await this.repo.listNewestFirst(ctx);
    const visible = await this.visibleKeys(ctx);
    return docs.map((d) => this.projectWith(d, visible));
  }

  async get(ctx: OrgContext, id: string): Promise<BoxTemplateV1> {
    const doc = await this.repo.get(ctx, id);
    if (!doc) throw new NotFoundException('template not found'); // a cross-org id is not in this org's collection
    return this.project(ctx, doc);
  }

  private async visibleKeys(ctx: OrgContext): Promise<Set<string>> {
    const list = await this.sshKeys.list(ctx);
    return new Set([...list.personal, ...list.org].map((k) => k.id));
  }

  private async project(ctx: OrgContext, doc: BoxTemplateDoc): Promise<BoxTemplateV1> {
    return this.projectWith(doc, await this.visibleKeys(ctx));
  }

  /**
   * `sshKey` projected per reader: a saved key the READER cannot see (someone else's personal key, or one removed since) is
   * shown as not known, with the reason — never the reference or fingerprint of a key the reader may not use.
   */
  private projectWith(doc: BoxTemplateDoc, visible: Set<string>): BoxTemplateV1 {
    const t = toTemplateV1(doc);
    const s = t.settings.sshKey;
    if (s.kind === 'known' && s.value.kind === 'saved' && !visible.has(s.value.keyId)) {
      t.settings = { ...t.settings, sshKey: { kind: 'unknown', reason: 'the key saved with this template is not available to you' } };
    }
    return t;
  }

  // ── start again (prefill + the kept-disk eligibility read) ──────────────────────────────────────────────────────────
  async startAgain(ctx: OrgContext, id: string): Promise<BoxTemplateStartAgainV1> {
    const doc = await this.repo.get(ctx, id);
    if (!doc) throw new NotFoundException('template not found');
    const template = await this.project(ctx, doc);
    return { template, keptDisk: await this.keptDiskFor(ctx, doc) };
  }

  private async keptDiskFor(ctx: OrgContext, doc: BoxTemplateDoc): Promise<StartAgainKeptDiskV1 | null> {
    const dd = doc.settings.dataDisk;
    if (dd.kind !== 'known' || dd.value.kind !== 'kept') return null;
    const saved = dd.value;
    const none = { disk: null, heldBy: null };
    const ref = doc.reference;
    if (!ref || ref.state === 'consumed') return { state: 'consumed', reason: 'the kept disk was already re-attached to a box once; a template can re-attach it only once', ...none };
    if (ref.state === 'reserved') return { state: 'held', reason: 'another start from this template is using the disk right now', ...none };
    if (ref.state === 'gone') return { state: 'gone', reason: 'the kept disk no longer exists', ...none };
    const account = doc.settings.accountId;
    const region = doc.settings.region;
    if (account.kind !== 'known' || region.kind !== 'known') {
      return { state: 'unreadable', reason: 'the template does not say which account or region the disk is in', ...none };
    }
    const facts = await this.keptReader.read(ctx, account.value, saved.diskId, region.value);
    if (facts.state === 'gone') return { state: 'gone', reason: 'the kept disk no longer exists in Azure', ...none };
    if (facts.state === 'unreadable') return { state: 'unreadable', reason: facts.reason, ...none };
    const disk = { id: facts.id, name: facts.name, instanceId: facts.instanceId ?? '', sizeGiB: facts.sizeGiB, sku: facts.sku, region: facts.location };
    if (!facts.instanceId || facts.instanceId !== saved.instanceId) {
      return { state: 'replaced', reason: 'a different disk now sits at that address — it is not the one the template saved', disk: null, heldBy: null };
    }
    const hold = await this.holds.findByDisk(ctx, saved.diskId, saved.instanceId);
    if (hold) return { state: 'held', reason: `held by a ${hold.purpose} since ${hold.since.toISOString()}`, disk, heldBy: { purpose: hold.purpose, since: hold.since.toISOString() } };
    if (!facts.isKept) return { state: 'ineligible', reason: 'the disk is attached to a box or is not a kept disk the app created', disk, heldBy: null };
    if (!facts.fit.ok) return { state: 'ineligible', reason: facts.fit.reason, disk, heldBy: null };
    if (facts.deleting) return { state: 'ineligible', reason: 'Azure reports the disk Deleting', disk, heldBy: null };
    return { state: 'offered', reason: null, disk, heldBy: null };
  }

  // ── rename / delete ─────────────────────────────────────────────────────────────────────────────────────────────────
  async rename(ctx: OrgContext, id: string, name: string): Promise<BoxTemplateV1> {
    const nameErr = templateNameError(name);
    if (nameErr) throw new BadRequestException(nameErr);
    const before = await this.repo.get(ctx, id);
    if (!before) throw new NotFoundException('template not found');
    try {
      if (!(await this.repo.rename(ctx, id, name))) throw new NotFoundException('template not found');
    } catch (err) {
      if (isDuplicateKey(err)) throw this.nameTaken();
      throw err;
    }
    if (before.name !== name) {
      await this.audit.append(ctx, {
        actorUserId: ctx.userId, action: 'box-template-renamed', vmAzureId: before.source.azureId,
        detail: `template ${before.id} renamed "${before.name}" → "${name}"`,
      });
    }
    return this.get(ctx, id);
  }

  /**
   * `DELETE mt/box-templates/:id` — deletes the TEMPLATE only (C5). Nothing in Azure changes; the provenance ids survive on
   * boxes and audit rows. A kept-disk reference that is `reserved` by a start in flight is settled by that start's hold, which
   * tolerates the template being gone.
   */
  async remove(ctx: OrgContext, id: string): Promise<void> {
    const doc = await this.repo.get(ctx, id);
    if (!doc) throw new NotFoundException('template not found');
    if (!(await this.repo.remove(ctx, id))) throw new NotFoundException('template not found');
    await this.audit.append(ctx, {
      actorUserId: ctx.userId, action: 'box-template-deleted', vmAzureId: doc.source.azureId,
      detail: `template "${doc.name}" (${doc.id}) deleted; saved from box ${doc.source.boxName}. Nothing in Azure changed`,
      providerEventId: `box-template-delete:${doc.id}`,
    });
  }

  // ── what the delete and create paths (T4) call ──────────────────────────────────────────────────────────────────────
  /**
   * The delete RECEIPT check (design §3.2): the template must exist in THIS org (cross-org → 404) and be for exactly this
   * machine, else 409 "This template is not for this machine — reload" and the box is not fenced / not removed.
   */
  async checkReceipt(ctx: OrgContext, receipt: DeleteTemplateReceiptV1, target: ReceiptTarget, session?: ClientSession): Promise<BoxTemplateDoc> {
    const doc = session ? await this.repo.getInSession(ctx, receipt.templateId, session) : await this.repo.get(ctx, receipt.templateId);
    if (!doc) throw new NotFoundException('template not found');
    if (!receiptMatches(doc, target)) throw new ConflictException('This template is not for this machine — reload');
    return doc;
  }

  /** APPEND-ONLY: the delete operation (or the mock delete's audit id) that removed the source box. Idempotent per id. */
  appendDeleteOperationId(ctx: OrgContext, templateId: string, operationId: string, session?: ClientSession): Promise<boolean> {
    return this.repo.appendDeleteOperationId(ctx, templateId, operationId, session);
  }

  /** Every USE is audited (C8). Deterministic per request id, so a replayed create never writes a second row. */
  async auditUsed(ctx: OrgContext, args: { templateId: string; versionId: string; boxId: string; boxName: string; boxAzureId: string; requestId: string }): Promise<void> {
    await this.audit.append(ctx, {
      actorUserId: ctx.userId, action: 'box-template-used', vmAzureId: args.boxAzureId,
      detail: `template ${args.templateId} (version ${args.versionId}) used to create box ${args.boxName} (${args.boxId})`,
      providerEventId: `box-template-use:${args.requestId}`,
    });
  }
}
