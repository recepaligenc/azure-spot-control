import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * BEYOND-SPOT C2 isolation INVARIANT (codex design blocker): the observe bounded context is READ-ONLY BY
 * CONSTRUCTION — an observed VM's id can NEVER flow into a power/tag/compute WRITE path, because that capability
 * does not exist here. This static architecture test fails LOUD if any mutating cloud capability is imported or
 * referenced anywhere in the mt-observe module. It is the enforcement of "observing never mutates the VM".
 */
const DIR = __dirname;
const sourceFiles = readdirSync(DIR).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts') && !f.endsWith('.arch.spec.ts'));

// Cloud-MUTATION capabilities the observe context must never reach. (Local DB ops like repo.remove / the DELETE
// route are NOT cloud mutations — they stop tracking; they never touch the VM. These tokens are Azure-write only.)
const FORBIDDEN_CLOUD_MUTATIONS = [
  'AzureComputeService', 'AzureSeamFactory', 'ProviderSeamFactory', 'WorkerPowerPort', 'MtAzureCredentialFactory',
  'casOverrideTag', 'setLabels', 'setTags', 'createSpotVm', 'createRegularVm', 'provisionSpotVm', 'provisionServer',
  'beginStartAndWait', 'beginPowerOff', 'beginDeallocate', 'beginCreateOrUpdate', 'beginDelete',
  '.deallocate(', '.powerOff(', '.powerOn(',
];

describe('mt-observe isolation invariant (read-only by construction)', () => {
  it('references at least the expected source files (guards against an empty scan)', () => {
    expect(sourceFiles).toEqual(expect.arrayContaining([
      'mt-observe.service.ts', 'mt-observe.controller.ts', 'mt-observe.module.ts', 'observe-ports.ts', 'observed-vms.repo.ts',
    ]));
  });

  it.each(sourceFiles)('%s imports/references NO cloud-mutation capability', (file) => {
    const src = readFileSync(join(DIR, file), 'utf8');
    for (const token of FORBIDDEN_CLOUD_MUTATIONS) {
      expect(src.includes(token)).toBe(false);
    }
  });

  it('the two cloud PORTS expose only READ methods (no mutating verb in the interface surface)', () => {
    const ports = readFileSync(join(DIR, 'observe-ports.ts'), 'utf8');
    // the only methods declared are the read verbs; a mutation verb appearing as a method name is a violation
    for (const verb of ['start', 'stop', 'create', 'delete', 'update', 'power', 'tag', 'deallocate', 'resize']) {
      // match "<verb>...(" as a method declaration (case-insensitive), not inside a comment word
      const methodDecl = new RegExp(`\\n\\s*${verb}[A-Za-z]*\\s*\\(`, 'i');
      expect(methodDecl.test(ports)).toBe(false);
    }
    // and the ONLY method names present are the read ports
    expect(ports).toContain('listObservableVms(');
    expect(ports).toContain('resolveVm(');
    expect(ports).toContain('costFor(');
  });

  it('the module wires NO compute/power provider (only the two read-port GATE-D stubs)', () => {
    const mod = readFileSync(join(DIR, 'mt-observe.module.ts'), 'utf8');
    expect(mod).toContain('OBSERVE_INVENTORY');
    expect(mod).toContain('OBSERVED_COST');
    expect(mod).toContain('GateDObservationInventory');
    expect(mod).toContain('GateDObservedCost');
    // no Azure/compute module imported
    expect(mod.includes('AzureModule')).toBe(false);
    expect(mod.includes('MtReconcileModule')).toBe(false);
  });
});
