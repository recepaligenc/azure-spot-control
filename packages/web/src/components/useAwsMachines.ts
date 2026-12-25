import { useEffect, useState } from 'react';
import type { CloudConnectionV1, CloudInventoryV1 } from '@idlezero/contracts';
import { api } from '../api';
import { connectionRead } from '../lib/awsConnectionRead';
import { debugLog } from '../lib/debug';

/** One connected AWS connection's inventory read, kept per connection so one failure never hides another's rows. */
export type AwsConnectionRead =
  | { connection: CloudConnectionV1; state: 'loading' }
  | { connection: CloudConnectionV1; state: 'ok'; data: CloudInventoryV1 }
  | { connection: CloudConnectionV1; state: 'error'; message: string };

export type AwsMachinesLoad =
  | { state: 'off' }
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ok'; reads: AwsConnectionRead[] };

const message = (error: unknown) => (error instanceof Error ? error.message : 'AWS read request failed.');

/**
 * The AWS rows of the merged Machines list: the connected AWS connections, then each one's inventory — ONCE per visit
 * (and again only on an explicit refresh), one connection after another, through the shared per-connection queue
 * (`connectionRead`), so it never runs beside another read of the same connection (the server lease answers 409).
 * `enabled` false (a role whose AWS nav has no machines) issues no request at all.
 */
export function useAwsMachines(enabled: boolean): { load: AwsMachinesLoad; refresh: () => void } {
  const [load, setLoad] = useState<AwsMachinesLoad>(enabled ? { state: 'loading' } : { state: 'off' });
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled) {
      setLoad({ state: 'off' });
      return;
    }
    let active = true;
    setLoad({ state: 'loading' });
    const setRead = (read: AwsConnectionRead) =>
      setLoad((old) => (old.state === 'ok' ? { state: 'ok', reads: old.reads.map((r) => (r.connection.id === read.connection.id ? read : r)) } : old));
    debugLog('machines.aws.connections.start', { revision });
    // Promise.resolve().then: a client that throws synchronously still ends as a per-list error, never a crashed screen.
    Promise.resolve().then(() => api.cloudConnections.list()).then(async (rows) => {
      const connections = rows.filter((r) => r.provider === 'aws' && r.status === 'connected');
      debugLog('machines.aws.connections.end', { outcome: 'ok', count: connections.length, active });
      if (!active) return;
      setLoad({ state: 'ok', reads: connections.map((connection) => ({ connection, state: 'loading' })) });
      for (const connection of connections) {
        if (!active) return;
        const started = Date.now();
        debugLog('machines.aws.inventory.start', { connectionId: connection.id });
        try {
          const data = await connectionRead(connection.id, () => active, () => api.cloudConnections.inventory(connection.id));
          if (!active || !data) {
            debugLog('machines.aws.inventory.end', { connectionId: connection.id, outcome: 'skipped', ms: Date.now() - started });
            return;
          }
          debugLog('machines.aws.inventory.end', {
            connectionId: connection.id, outcome: 'ok', count: data.resources.length, complete: data.complete, errors: data.errors.length, ms: Date.now() - started,
          });
          setRead({ connection, state: 'ok', data });
        } catch (error) {
          debugLog('machines.aws.inventory.end', { connectionId: connection.id, outcome: 'error', ms: Date.now() - started });
          if (active) setRead({ connection, state: 'error', message: message(error) });
        }
      }
    }).catch((error: unknown) => {
      debugLog('machines.aws.connections.end', { outcome: 'error' });
      if (active) setLoad({ state: 'error', message: message(error) });
    });
    return () => { active = false; };
  }, [enabled, revision]);
  return { load, refresh: () => setRevision((r) => r + 1) };
}
