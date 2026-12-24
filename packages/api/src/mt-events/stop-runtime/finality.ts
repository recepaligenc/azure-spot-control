import { ServiceUnavailableException } from '@nestjs/common';

export interface Finality { state: 'provisional' | 'final'; pointMs?: number; timerMs?: number }
export interface PredecessorFinality extends Finality { key: string; signature: string }
export interface FinalityTransition {
  kind: 'birth' | 'continuation' | 'merge' | 'split'; key: string; atMs: number; computedF: number;
  signature: string; predecessor?: PredecessorFinality; earliestFinalPoint?: number;
  returning: boolean; previousOwnPoint?: number;
}

/** The reference core's six finality rules, expressed with finite predecessor reductions for paged replay. */
export function transitionFinality(t: FinalityTransition): Finality {
  const provisionalOrNow = (): Finality => t.computedF <= t.atMs
    ? { state: 'final', pointMs: t.atMs } : { state: 'provisional', timerMs: t.computedF };
  if (t.kind === 'birth') return provisionalOrNow();
  if (t.kind === 'merge') return t.earliestFinalPoint === undefined
    ? { state: 'provisional', timerMs: t.computedF } : { state: 'final', pointMs: t.earliestFinalPoint };
  const parent = t.predecessor;
  if (!parent) throw new ServiceUnavailableException('Missing finality predecessor');
  if (parent.state === 'final') {
    if (parent.pointMs === undefined) throw new ServiceUnavailableException('Missing predecessor finalization point');
    return { state: 'final', pointMs: t.kind === 'split' && t.key !== parent.key && t.returning && t.previousOwnPoint !== undefined
      ? t.previousOwnPoint : parent.pointMs };
  }
  if (t.kind === 'continuation' && t.signature === parent.signature) {
    if (parent.timerMs === undefined) throw new ServiceUnavailableException('Missing predecessor timer');
    return { state: 'provisional', timerMs: parent.timerMs };
  }
  return provisionalOrNow();
}
