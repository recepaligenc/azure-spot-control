import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { MtSystemHealthService } from '../src/org/mt-health/mt-system-health.service';
import { IngestDeliveryRepo } from '../src/mt-events/ingest-delivery.repo';
import { EventIngestController } from '../src/mt-events/event-ingest.controller';
import { MtEventsModule } from '../src/mt-events/mt-events.module';
import { MtEventDrainService } from '../src/mt-events/mt-event-drain.service';

/**
 * The platform health snapshot reports the delivery log's index-backstop counters. Two things have to be true for
 * that to mean anything, and NEITHER is visible to a unit test:
 *
 * 1. The dependency is actually WIRED. I added it to the service's constructor and forgot the module import; every
 *    unit test stayed green because they construct the service by hand, and the whole app then failed to boot —
 *    237 e2e failures across 41 suites, from one missing import (2026-08-31). This is the third time this project
 *    has recorded that lesson, so it gets a test rather than another docblock.
 *
 * 2. It is the SAME INSTANCE the ingest path writes to. The counters are per-instance process state, so a second
 *    registration would leave the health surface reading its own repo's zeros — worse than a missing field,
 *    because zeros look like a healthy quiet system rather than like a broken wire.
 */
describe('the health snapshot is wired to the REAL delivery repo, not a second one', () => {
  it('boots the real graph and reports the same instance the ingest path uses', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();

    const health = moduleRef.get(MtSystemHealthService, { strict: false });
    const ingest = moduleRef.get(EventIngestController, { strict: false });

    /**
     * Identity is compared between the two CONSUMERS — the ingest controller that writes the counters and the
     * health service that reports them — not against a container lookup. A lookup returns whichever instance the
     * container resolves for the test, which can be the right one while the health service holds a different
     * one: the first version of this test asserted exactly that and passed against a deliberately duplicated
     * registration (mutation M49).
     */
    const writer = (ingest as never as { deliveries: IngestDeliveryRepo }).deliveries;
    const reader = (health as never as { deliveryLog: IngestDeliveryRepo }).deliveryLog;
    expect(reader).toBe(writer);

    // …and the values really travel: move the WRITER's counters, read them through the health surface.
    (writer as never as { ensureStats: { denied: number } }).ensureStats.denied += 3;
    const snapshot = await health.get();
    expect(snapshot.deliveryIndexEnsure).toBeDefined();
    expect(snapshot.deliveryIndexEnsure!.denied).toBe(3); // a second instance would report 0 here
    await moduleRef.close();
  });

  it('reports the SAME event drain worker the events module runs — not a never-armed copy (2026-09-19)', async () => {
    /**
     * The drain's health is per-INSTANCE state (armed or not, last pass, counters). A local re-registration in the
     * health module would boot fine and report a worker that never ran — "not-started", forever, and plausible.
     * So identity is taken from the OWNING module by a strict select, and then a value is made to travel.
     */
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const owner = moduleRef.select(MtEventsModule).get(MtEventDrainService, { strict: true });
    const health = moduleRef.get(MtSystemHealthService, { strict: false });
    expect((health as never as { drain: MtEventDrainService }).drain).toBe(owner);

    expect((await health.get()).eventDrain?.lastRunAt).toBeNull(); // no pass yet
    const pass = await owner.runOnce();
    const snapshot = await health.get();
    expect(snapshot.eventDrain?.lastRunAt).toBe(pass.lastRunAt); // the pass the OWNER ran, read through health
    await moduleRef.close();
  });
});
