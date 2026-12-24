// Simulated server push (PROTOTYPE-PLAN §6 / global §3.8 async-UI): in place of a
// real WS/SSE stream, periodically emit domain events. The UI reacts to the push
// (not an interval poll). Swapping to a real event source changes only this file.
import { db, nextId } from './data';

const SAMPLES = [
  { action: 'cost-updated', actor: 'system:cost', detail: 'billed actuals refreshed' },
  { action: 'recovered', actor: 'system:eviction', detail: 'Standard_F8s_v2@eastus came back' },
  { action: 'reconcile', actor: 'system:reconcile', detail: 'converged 4 machines' },
];
let i = 0;
let timer: ReturnType<typeof setInterval> | null = null;

export interface MockEvent {
  id: string;
  action: string;
  actor: string;
  detail: string;
  createdAt: string;
}

export function startMockEventStream(): void {
  if (timer) return;
  timer = setInterval(() => {
    const s = SAMPLES[i++ % SAMPLES.length];
    const entry: MockEvent = { id: nextId('ev'), ...s, createdAt: new Date().toISOString() };
    db.audit.unshift(entry);
    window.dispatchEvent(new CustomEvent<MockEvent>('mock:notify', { detail: entry }));
  }, 18_000);
}
