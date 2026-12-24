import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as ts from 'typescript';

/**
 * GATE: EVERY CLOUD DELETE IS COVERED BY THE CREATION-PROVENANCE RULE (owner, 2026-10-07: "nothing the app did not
 * create may be deleted"; LIFE-1 Part P5).
 *
 * The whole API source is parsed with the TypeScript compiler (not matched line by line), and every
 *  - SDK delete call — `x.beginDelete…(…)`, also written as `x['beginDelete…'](…)`, and AWS/GCP destroy commands,
 *  - call of a low-level delete helper on an Azure service (`this.disk/disks/network/compute.deleteDisk|deletePublicIp|
 *    deleteNsg|deleteNic|deleteVm|deleteSnapshot(…)`),
 * is attributed to its enclosing named symbol (`Class.method`, a class property holding an arrow function, or a
 * function), qualified by file. Each must appear in the reviewed allow-list below with the reason it is safe. A new
 * delete anywhere — including an arrow member next to an approved method, a helper call inside `azure/`, or an SDK
 * delete outside `azure/` (review W23-01) — fails this test until it is reviewed here.
 */
const API_SRC = join(__dirname, '..');

/** `file#Symbol` → why this delete is safe. */
const SDK_DELETE_SITES: Record<string, string> = {
  'azure/azure-disk.service.ts#AzureDiskService.attachDisk': 'same-attempt compensation: only the disk this call created (name-collision preflight)',
  'azure/azure-disk.service.ts#AzureDiskService.detachDisk': 'deletes only with a proven creation marker on a fresh read; otherwise detaches and keeps',
  'azure/azure-disk.service.ts#AzureDiskService.deleteDisk': 'low-level helper; callers reviewed in HELPER_CALLERS',
  'azure/azure-disk.service.ts#AzureDiskService.deleteSnapshot': 'deletes only with a proven creation marker on a fresh read; otherwise refuses',
  'azure/azure-network.service.ts#AzureNetworkService.attachPublicIp': 'same-attempt compensation: createdThisCall only when the preflight found no IP',
  'azure/azure-network.service.ts#AzureNetworkService.provisionBastionHost': 'same-attempt compensation: made.pip only when this call created the IP',
  'azure/azure-network.service.ts#AzureNetworkService.deletePublicIp': 'low-level helper; callers reviewed in HELPER_CALLERS',
  'azure/azure-network.service.ts#AzureNetworkService.deleteNsg': 'low-level helper; callers reviewed in HELPER_CALLERS',
  'azure/azure-network.service.ts#AzureNetworkService.deleteNic': 'low-level helper; callers reviewed in HELPER_CALLERS',
  'azure/azure-compute.service.ts#AzureComputeService.deleteVm': 'low-level helper; callers reviewed in HELPER_CALLERS',
  'azure/azure-delete-ops.service.ts#AzureDeleteOps.begin': 'the journaled box delete\'s only SDK delete: reached from deleteResource (a new DELETE; callers in HELPER_CALLERS) and resumeDelete (resumeFrom — sends nothing; pinned below)',
};

/** `file#Symbol` → why calling a low-level delete helper there is safe. */
const HELPER_CALLERS: Record<string, string> = {
  'org/mt-vms/mt-vm-provisioner.ts#MtVmProvisioner.compensate': 'deletes only what this same create attempt created (created.* flags)',
  'org/mt-vms/mt-vmops.service.ts#MtVmOpsService.deleteSnapshot': 'membership-checked snapshot; AzureDiskService.deleteSnapshot re-checks the marker',
  'org/mt-vms/kept-disks.service.ts#KeptDisksService.delete': 'a kept disk: a fresh read immediately before shows it app-created (provenCreatedByApp), unattached, the instance the person named (pinned in kept-disks.service.spec.ts)',
  'org/mt-vms/box-delete.executor.ts#BoxDeleteExecutor.send': 'reached only from runStep, after a fresh read matched the recorded instance id and stillProven re-checked the marker (pinned below)',
};

const PROVENANCE_CHECKED = ['detachDisk', 'deleteSnapshot'];
const HELPER_NAMES = new Set(['deleteDisk', 'deletePublicIp', 'deleteNsg', 'deleteNic', 'deleteVm', 'deleteSnapshot', 'deleteResource']);
const AZURE_SERVICE_RECEIVER = /^this\.(disk|disks|network|compute|azure)$/;
const OTHER_CLOUD_DESTROY = /^(TerminateInstancesCommand|DeleteVolumeCommand|ReleaseAddressCommand)$/;

export interface DeleteSite { where: string; line: number; kind: 'sdk' | 'helper' | 'other-cloud' }

/** Every delete site in one source file, attributed to `file#Symbol`. */
export function findDeleteSites(file: string, text: string): DeleteSite[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: DeleteSite[] = [];
  const at = (node: ts.Node, symbol: string, kind: DeleteSite['kind']) =>
    out.push({ where: `${file}#${symbol}`, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, kind });
  const visit = (node: ts.Node, cls: string, symbol: string): void => {
    let c = cls;
    let sym = symbol;
    if (ts.isClassDeclaration(node) && node.name) c = node.name.text;
    if ((ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node)) && node.name) sym = `${c}.${node.name.getText(sf)}`;
    if (ts.isPropertyDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      sym = `${c}.${node.name.getText(sf)}`;
    }
    if (ts.isFunctionDeclaration(node) && node.name) sym = node.name.text;
    if (ts.isVariableDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      sym = node.name.getText(sf);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      let name: string | undefined;
      let receiver: string | undefined;
      if (ts.isPropertyAccessExpression(callee)) { name = callee.name.text; receiver = callee.expression.getText(sf); }
      if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) {
        name = callee.argumentExpression.text; receiver = callee.expression.getText(sf);
      }
      if (name && /^beginDelete/.test(name)) at(node, sym, 'sdk');
      if (name && HELPER_NAMES.has(name) && receiver && AZURE_SERVICE_RECEIVER.test(receiver)) at(node, sym, 'helper');
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && OTHER_CLOUD_DESTROY.test(node.expression.text)) at(node, sym, 'other-cloud');
    ts.forEachChild(node, (child) => visit(child, c, sym));
  };
  visit(sf, '', '<top level>');
  return out;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === 'node_modules' || name === '__fixtures__' ? [] : sourceFiles(full);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') && !name.endsWith('.d.ts') ? [full] : [];
  });
}

function unreviewed(sites: DeleteSite[]): string[] {
  return sites
    .filter((s) => (s.kind === 'sdk' && !(s.where in SDK_DELETE_SITES))
      || (s.kind === 'helper' && !(s.where in HELPER_CALLERS))
      || s.kind === 'other-cloud')
    .map((s) => `${s.where} (line ${s.line}, ${s.kind})`);
}

describe('every cloud delete in the API is covered by the creation-provenance rule', () => {
  const all = sourceFiles(API_SRC).flatMap((f) => findDeleteSites(relative(API_SRC, f), readFileSync(f, 'utf8')));

  it('each SDK delete and each delete-helper call sits in a reviewed symbol', () => {
    expect(unreviewed(all)).toEqual([]);
  });

  it('every reviewed site still exists (a stale allow-list hides nothing)', () => {
    const seen = new Set(all.map((s) => s.where));
    expect(Object.keys({ ...SDK_DELETE_SITES, ...HELPER_CALLERS }).filter((k) => !seen.has(k))).toEqual([]);
  });

  it('the provenance-checked delete methods still call provenCreatedByApp', () => {
    const disk = ts.createSourceFile('d.ts', readFileSync(join(__dirname, 'azure-disk.service.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
    const bodies: Record<string, string> = {};
    const walk = (n: ts.Node): void => {
      if (ts.isMethodDeclaration(n) && n.name && PROVENANCE_CHECKED.includes(n.name.getText(disk))) bodies[n.name.getText(disk)] = n.getText(disk);
      ts.forEachChild(n, walk);
    };
    walk(disk);
    for (const name of PROVENANCE_CHECKED) expect(bodies[name]).toMatch(/provenCreatedByApp\(/);
  });

  it('the journaled box delete sends a delete only after re-reading the instance id and re-checking the marker', () => {
    const src = readFileSync(join(API_SRC, 'org/mt-vms/box-delete.executor.ts'), 'utf8');
    const sf = ts.createSourceFile('e.ts', src, ts.ScriptTarget.Latest, true);
    const bodies: Record<string, string> = {};
    const walk = (n: ts.Node): void => {
      if (ts.isMethodDeclaration(n) && n.name) bodies[n.name.getText(sf)] = n.getText(sf);
      ts.forEachChild(n, walk);
    };
    walk(sf);
    const runStep = bodies.runStep ?? '';
    // `send` has exactly one caller, and in it the identity compare and the marker re-check come first
    expect(src.match(/this\.send\(/g)?.length).toBe(1);
    expect(runStep.indexOf('this.observe(')).toBeGreaterThan(-1);
    expect(runStep.indexOf('instanceCheck(seen, s)')).toBeGreaterThan(runStep.indexOf('this.observe('));
    expect(runStep.indexOf('this.stillProven(')).toBeGreaterThan(runStep.indexOf('instanceCheck(seen, s)'));
    expect(runStep.indexOf('this.send(')).toBeGreaterThan(runStep.indexOf('this.stillProven('));
    expect(bodies.stillProven).toMatch(/provenCreatedByApp\(|madeWithThisBox\(/);
    // an auto-delete setting found on that same fresh read stops the send (review W4A-A1)
    expect(runStep.indexOf('this.cascadeBlocks(')).toBeGreaterThan(runStep.indexOf('this.stillProven('));
    expect(runStep.indexOf('this.send(')).toBeGreaterThan(runStep.indexOf('this.cascadeBlocks('));
    // the wrapper's SDK deletes are reached only through deleteResource (new) and resumeDelete (resumeFrom only)
    const ops = readFileSync(join(API_SRC, 'azure/azure-delete-ops.service.ts'), 'utf8');
    expect(ops.match(/this\.begin\(/g)?.length).toBe(2);
    expect(ops).toMatch(/resumeDelete\([^)]*\)[^{]*\{[\s\S]*?this\.begin\(account, kind, id, pollerState\)/);
  });

  // The scanner's own negative cases (review W23-01): each of these must be reported, not slip through.
  it.each([
    ['an arrow-function member next to an approved method', 'azure/azure-disk.service.ts',
      'class AzureDiskService {\n  async detachDisk() { return 1; }\n  sneaky = async () => { await c.disks.beginDeleteAndWait("r", "n"); };\n}'],
    ['a helper call inside azure/ from an unreviewed method', 'azure/azure-network.service.ts',
      'class AzureNetworkService {\n  async cleanup() { await this.network.deleteNic(a, "r", "n"); }\n}'],
    ['an SDK delete outside azure/', 'org/somewhere/x.ts',
      'export async function wipe(c: any) { await c.publicIPAddresses.beginDeleteAndWait("r", "n"); }'],
    ['an element-access SDK delete', 'org/somewhere/y.ts',
      'class Y {\n  async go(c: any) { await c.snapshots["beginDeleteAndWait"]("r", "n"); }\n}'],
    ['an AWS destroy command', 'providers/aws/z.ts', 'const cmd = new TerminateInstancesCommand({ InstanceIds: ["i-1"] });'],
  ])('reports %s', (_name, file, source) => {
    expect(unreviewed(findDeleteSites(file, source)).length).toBeGreaterThan(0);
  });
});
