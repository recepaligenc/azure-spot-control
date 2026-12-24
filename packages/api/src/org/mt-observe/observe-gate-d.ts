import { Injectable } from '@nestjs/common';
import { ObserveGateDError, type ObservationInventoryPort, type ObservedCostReader } from './observe-ports';

/**
 * GATE-D DEFAULT bindings — this environment has no live Azure creds, so neither the read-only inventory nor
 * Cost-Management is wired. Both throw ObserveGateDError HONESTLY (never a fabricated empty list or a $0 cost).
 * The service maps the inventory throw to a clear "not wired here" response and DEGRADES cost to
 * `observed-cost-unavailable` with a null total (§ null-not-$0). A live wave swaps these for READER-scoped adapters.
 */
@Injectable()
export class GateDObservationInventory implements ObservationInventoryPort {
  listObservableVms(): Promise<{ vms: never[]; nextPageToken?: string }> {
    throw new ObserveGateDError();
  }
  resolveVm(): Promise<null> {
    throw new ObserveGateDError();
  }
}

@Injectable()
export class GateDObservedCost implements ObservedCostReader {
  costFor(): Promise<{ currency: null; components: never[]; totalMonthToDate: null }> {
    throw new ObserveGateDError();
  }
}
