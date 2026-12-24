import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { OwnershipModule } from '../src/org/ownership/ownership.module';
import { MtReconcileModule } from '../src/org/mt-reconcile/mt-reconcile.module';
import { OwnershipRepo } from '../src/org/ownership/ownership.repo';
import { OwnershipOperationsService } from '../src/org/ownership/ownership-operations.service';
import { OwnershipAdminService } from '../src/org/ownership/ownership-admin.service';
import { MtReconcileService } from '../src/org/mt-reconcile/mt-reconcile.service';
import { MtVmsService } from '../src/org/mt-vms/mt-vms.service';
import { BoxDeleteExecutor } from '../src/org/mt-vms/box-delete.executor';
import { BoxOperationsModule } from '../src/org/mt-vms/box-operations.module';

/**
 * `OwnershipRepo` has ONE owning module (`OwnershipModule`); every consumer resolves that instance by importing the
 * module (the project rule for a constructor dependency, CLAUDE.md "A new constructor dependency requires the COMPOSITION
 * ROOT"). It used to be provided twice — in `OwnershipModule` and again in `MtReconcileModule` — so the reconcile worker
 * held a second copy. The repository is stateless today, which is why nothing broke; the rule exists because the day it
 * gains a counter or a cache the second copy reports its own empty state forever, and an empty state reads as healthy.
 *
 * Identity is compared between the CONSUMERS (the worker, the box service, the operations, the admin service), not
 * against a container lookup: a lookup returns whichever instance the container resolves for the test, which can be the
 * right one while a consumer holds a different one (the lesson of `health-delivery-counters.e2e-spec.ts`, mutation M49).
 */
describe('OwnershipRepo is ONE instance, owned by OwnershipModule', () => {
  it('every consumer — the reconcile worker, the box service, the operations and the admin service — holds the instance the owner provides', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const owner = moduleRef.select(OwnershipModule).get(OwnershipRepo, { strict: true });

    const worker = moduleRef.get(MtReconcileService, { strict: false }) as never as { ownership: OwnershipRepo };
    const boxes = moduleRef.get(MtVmsService, { strict: false }) as never as { ownership: OwnershipRepo };
    const operations = moduleRef.get(OwnershipOperationsService, { strict: false });
    const admin = moduleRef.get(OwnershipAdminService, { strict: false }) as never as { repo: OwnershipRepo };
    // the box delete's bookkeeping step removes the registry record (§13.3): it must reach the SAME repository
    const deleter = moduleRef.get(BoxDeleteExecutor, { strict: false }) as never as { registry: OwnershipRepo };

    expect(worker.ownership).toBe(owner);
    expect(boxes.ownership).toBe(owner);
    expect(operations.repo).toBe(owner);
    expect(admin.repo).toBe(owner);
    expect(deleter.registry).toBe(owner);
    // …and a value really travels: a marker set on the OWNER's instance is seen through every consumer's reference
    (owner as never as { probe?: number }).probe = 7;
    for (const seen of [worker.ownership, boxes.ownership, operations.repo, admin.repo, deleter.registry]) expect((seen as never as { probe?: number }).probe).toBe(7);
    await moduleRef.close();
  });

  it('MtReconcileModule does NOT provide it again: asked strictly for its OWN providers it has none, and it imports the owner instead', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    expect(() => moduleRef.select(MtReconcileModule).get(OwnershipRepo, { strict: true })).toThrow(); // a local re-registration would resolve here
    expect(moduleRef.select(MtReconcileModule).get(OwnershipRepo, { strict: false })).toBe(moduleRef.select(OwnershipModule).get(OwnershipRepo, { strict: true }));
    await moduleRef.close();
  });

  it('BoxOperationsModule does NOT provide it either: strictly asked for its OWN providers it has none, and it resolves the owner\'s instance', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    expect(() => moduleRef.select(BoxOperationsModule).get(OwnershipRepo, { strict: true })).toThrow();
    expect(moduleRef.select(BoxOperationsModule).get(OwnershipRepo, { strict: false })).toBe(moduleRef.select(OwnershipModule).get(OwnershipRepo, { strict: true }));
    await moduleRef.close();
  });
});
