/**
 * The ONE read path for AWS connection checks (inventory and VM detail), shared by every screen that reads them.
 *
 * On the server, an inventory or detail read is a LIVE provider check that holds a per-connection lease: a second read of
 * the same connection started while one is running gets 409. So reads of one connection run strictly one after
 * another, across screens, navigation and remounts — the queue lives at module level for that reason. A queued read whose
 * caller is gone by the time its turn comes (`active()` is false) never starts.
 */
const connectionReads = new Map<string, Promise<void>>();

export function connectionRead<T>(id: string, active: () => boolean, read: () => Promise<T>): Promise<T | undefined> {
  const result = (connectionReads.get(id) ?? Promise.resolve()).then(() => active() ? read() : undefined);
  const tail = result.then(() => undefined, () => undefined);
  connectionReads.set(id, tail);
  void tail.then(() => { if (connectionReads.get(id) === tail) connectionReads.delete(id); });
  return result;
}

/** The refresh-safe detail id of one AWS VM (the `/boxes/<id>?cloud=aws` entity): its connection and resource. */
export function awsVmDetailId(connectionId: string, resourceId: string): string {
  return JSON.stringify({ connectionId, resourceId });
}
