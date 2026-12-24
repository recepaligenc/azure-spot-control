import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import {
  AttemptIdParams, CreateAttemptFieldsDto, CreateBoxTemplateDto, DeleteTemplateFieldsDto, RenameBoxTemplateDto, TemplateIdParams,
} from './box-template.dtos';

// the same pipe configuration as app.setup.ts
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const run = (metatype: new () => object, value: unknown, type: 'body' | 'param' | 'query' = 'body') => pipe.transform(value, { type, metatype });
const ok = async (metatype: new () => object, value: unknown, type: 'body' | 'param' | 'query' = 'body') => run(metatype, value, type);
const bad = async (metatype: new () => object, value: unknown, type: 'body' | 'param' | 'query' = 'body') => {
  await expect(run(metatype, value, type)).rejects.toBeInstanceOf(BadRequestException);
};

const RID = '3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e';
const TID = 'tpl' + 'a'.repeat(24);
const VID = 'tv' + 'b'.repeat(24);

/** Stand-ins for the DTOs T4 changes: they EXTEND the base classes, exactly as the real ones will. */
class CreateServerLike extends CreateAttemptFieldsDto {
  @IsString() @MinLength(1) @MaxLength(64) name!: string;
}
class DeleteVmLike extends DeleteTemplateFieldsDto {
  @IsOptional() @IsIn(['delete', 'keep']) dataDisks?: 'delete' | 'keep';
}

describe('the additive optional fields of CreateBoxRequestV1 are whitelist-safe', () => {
  it('an OLD client (no new fields) still passes', async () => {
    await ok(CreateServerLike, { name: 'box' });
  });
  it('requestId and fromTemplate are accepted and kept (forbidNonWhitelisted would 400 them otherwise)', async () => {
    const out = (await ok(CreateServerLike, { name: 'box', requestId: RID, fromTemplate: { templateId: TID, versionId: VID } })) as CreateServerLike;
    expect(out.requestId).toBe(RID);
    expect(out.fromTemplate).toEqual({ templateId: TID, versionId: VID });
  });
  it('an undeclared field is still a 400 (the whitelist is not widened)', async () => {
    await bad(CreateServerLike, { name: 'box', requestId: RID, sneaky: 1 });
    await bad(CreateServerLike, { name: 'box', fromTemplate: { templateId: TID, versionId: VID, extra: true } });
  });
  it.each([
    ['a non-UUID request id', { requestId: 'not-a-uuid' }],
    ['a numeric request id', { requestId: 5 }],
    ['an array request id', { requestId: [RID] }],
    ['a template id of the wrong shape', { fromTemplate: { templateId: '../x', versionId: VID } }],
    ['a version id of the wrong shape', { fromTemplate: { templateId: TID, versionId: 'v1' } }],
    ['fromTemplate as a string', { fromTemplate: 'x' }],
    ['fromTemplate missing a field', { fromTemplate: { templateId: TID } }],
    ['fromTemplate as an array', { fromTemplate: [TID] }],
  ])('%s → 400', async (_n, extra) => {
    await bad(CreateServerLike, { name: 'box', ...extra });
  });
});

describe('the additive optional fields of DeleteBoxInputV1 are whitelist-safe', () => {
  const disk = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/disks/d1';
  it('the old body ({dataDisks}) and the empty body pass', async () => {
    await ok(DeleteVmLike, { dataDisks: 'keep' });
    await ok(DeleteVmLike, {});
  });
  it('templateReceipt and dataDiskIds are accepted', async () => {
    const out = (await ok(DeleteVmLike, { dataDisks: 'delete', templateReceipt: { templateId: TID }, dataDiskIds: [{ id: disk, instanceId: 'inst' }] })) as DeleteVmLike;
    expect(out.templateReceipt?.templateId).toBe(TID);
    expect(out.dataDiskIds).toHaveLength(1);
  });
  it('an empty dataDiskIds list is accepted (it means: delete nothing)', async () => {
    await ok(DeleteVmLike, { dataDisks: 'delete', dataDiskIds: [] });
  });
  it.each([
    ['an unknown receipt field', { templateReceipt: { templateId: TID, boxId: 'x' } }],
    ['a receipt id of the wrong shape', { templateReceipt: { templateId: 'tpl-short' } }],
    ['a disk id that is not a managed-disk resource id', { dataDiskIds: [{ id: '/etc/passwd', instanceId: 'i' }] }],
    ['a disk entry without an instance id', { dataDiskIds: [{ id: disk }] }],
    ['an empty instance id', { dataDiskIds: [{ id: disk, instanceId: '' }] }],
    ['more than 16 disks', { dataDiskIds: Array.from({ length: 17 }, () => ({ id: disk, instanceId: 'i' })) }],
    ['a non-array dataDiskIds', { dataDiskIds: 'x' }],
    ['an unknown field on a disk entry', { dataDiskIds: [{ id: disk, instanceId: 'i', evil: 1 }] }],
  ])('%s → 400', async (_n, extra) => {
    await bad(DeleteVmLike, extra);
  });
});

describe('POST mt/box-templates body (CreateBoxTemplateRequestV1)', () => {
  const body = { boxId: 'vabc123', name: 'dev-box', requestId: RID, dataDiskChoice: 'keep', sshKey: { kind: 'saved', keyId: 'kabc' } };
  it('accepts the contract shape, with and without a key', async () => {
    await ok(CreateBoxTemplateDto, body);
    await ok(CreateBoxTemplateDto, { ...body, dataDiskChoice: 'none', sshKey: { kind: 'none' } });
  });
  it('accepts an ARM-id box id (a discovered box row is keyed by it)', async () => {
    await ok(CreateBoxTemplateDto, { ...body, boxId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm1' });
  });
  it.each([
    ['an oversized name', { name: 'x'.repeat(65) }],
    ['an uppercase name', { name: 'Dev' }],
    ['a name with control characters', { name: 'a\u0000b' }],
    ['a name with a newline', { name: 'a\nb' }],
    ['a unicode look-alike', { name: 'dév' }],
    ['a name of the wrong type', { name: ['a'] }],
    ['a missing request id', { requestId: undefined }],
    ['a non-UUID request id', { requestId: 'abc' }],
    ['a data-disk choice outside the enum', { dataDiskChoice: 'maybe' }],
    ['an oversized box id', { boxId: 'v'.repeat(513) }],
    ['a box id with a space', { boxId: 'v 1' }],
    ['a box id with a control character', { boxId: 'v\u0007' }],
    ['a key id with a path in it', { sshKey: { kind: 'saved', keyId: '../../x' } }],
    ['a saved key without an id', { sshKey: { kind: 'saved' } }],
    ['an unknown key kind', { sshKey: { kind: 'pasted', publicKey: 'ssh-rsa AAA' } }],
    ['no sshKey', { sshKey: undefined }],
    ['an unknown field', { extra: 1 }],
    ['an unknown field inside sshKey', { sshKey: { kind: 'none', publicKey: 'ssh-rsa AAAA' } }],
  ])('%s → 400', async (_n, over) => {
    await bad(CreateBoxTemplateDto, { ...body, ...over });
  });
  it('the DTO pipe on its own drops a literal __proto__ key and never pollutes — which is exactly why the controller also runs UnsafeJsonGuard', async () => {
    const raw = JSON.parse('{"boxId":"v1","name":"n","requestId":"' + RID + '","dataDiskChoice":"none","sshKey":{"kind":"none"},"__proto__":{"polluted":true}}');
    const out = await ok(CreateBoxTemplateDto, raw);
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    // a `constructor` key is dropped the same way (measured), so the guard — not the whitelist — is what refuses it
    const ctor = await ok(CreateBoxTemplateDto, JSON.parse('{"boxId":"v1","name":"n","requestId":"' + RID + '","dataDiskChoice":"none","sshKey":{"kind":"none"},"constructor":{"prototype":{"polluted":true}}}'));
    expect(Object.prototype.hasOwnProperty.call(ctor, 'constructor')).toBe(false);
  });
  it('a non-object body is a 400', async () => {
    await bad(CreateBoxTemplateDto, 'x');
    await bad(CreateBoxTemplateDto, null);
    await bad(CreateBoxTemplateDto, []);
  });
});

describe('rename body and path parameters', () => {
  it('rename takes exactly a valid name', async () => {
    await ok(RenameBoxTemplateDto, { name: 'new-name' });
    await bad(RenameBoxTemplateDto, { name: 'New Name' });
    await bad(RenameBoxTemplateDto, { name: 'x'.repeat(65) });
    await bad(RenameBoxTemplateDto, { name: 'ok', extra: 1 });
    await bad(RenameBoxTemplateDto, {});
  });
  it('template id and request id params are shape-checked before any lookup', async () => {
    await ok(TemplateIdParams, { id: TID }, 'param');
    await bad(TemplateIdParams, { id: 'x' }, 'param');
    await bad(TemplateIdParams, { id: TID + 'x' }, 'param');
    await bad(TemplateIdParams, { id: '{"$ne":null}' }, 'param');
    await ok(AttemptIdParams, { requestId: RID }, 'param');
    await bad(AttemptIdParams, { requestId: 'audit' }, 'param');
  });
});
