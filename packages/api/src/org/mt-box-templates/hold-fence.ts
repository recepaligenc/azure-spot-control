/**
 * THE WRITER'S FENCE (design §3.2 "Fencing", R5-01/R5-04/R6-01/R7-01/R8-02).
 *
 * What is guaranteed, by what — and what is not:
 *  (a) ONE PROCESS: the api runs as one Node process, so a writer can be suspended only at an `await`;
 *  (b) LAST-POLICY CHECK: the hold's `generation` is re-read in the LAST pipeline policy before the HTTP transport
 *      (registered with `pipeline.addPolicy(policy, { afterPhase: 'Sign' })`), and no `await` of ours sits between that
 *      check and handing the request to the transport. The local check is a fast-fail, not the safety argument;
 *  (c) CLIENT ABORT: every fenced request carries a 30 s abort signal — but an abort, a timeout or a lost response proves
 *      NOTHING about the service side (R8-02): each is recorded `possibly-sent`; the ONLY request recorded `unsent` is one
 *      THIS policy refused before the transport.
 * The residual that no client-side fence can close (an accepted-but-unrecorded attach that Azure completes late) is
 * stated in the design (§3.2, §8) and pinned by a kept test.
 *
 * The policy is structural (`sendRequest(request, next)`), so it plugs into an `@azure/core-rest-pipeline` pipeline
 * without this module depending on that package.
 */

export const FENCE_ABORT_MS = 30_000;

/** The fence refused the request before the transport: nothing was sent. */
export class FenceRefused extends Error {
  readonly unsent = true as const;
  constructor(readonly holdId: string) {
    super(`kept-disk hold ${holdId} was taken over; the write was not sent`);
    this.name = 'FenceRefused';
  }
}

/** The little of an abort signal the fence needs — what `@azure/core-rest-pipeline`'s `AbortSignalLike` offers too. */
export interface AbortSignalMinimal {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
}

export interface FenceRequestLike {
  abortSignal?: AbortSignalMinimal;
}

export interface FenceDeps {
  holdId: string;
  /** The generation the writer holds. */
  expected: number;
  /** A fresh read of the hold's generation; null = the hold is gone. */
  currentGeneration: () => Promise<number | null>;
  /** Durable record of what became of the request. */
  record: (outcome: 'unsent' | 'possibly-sent') => Promise<void>;
  abortMs?: number;
}

export interface FencePolicy {
  readonly name: string;
  sendRequest<Req extends FenceRequestLike, Res>(request: Req, next: (request: Req) => Promise<Res>): Promise<Res>;
}

export function createFencePolicy(deps: FenceDeps): FencePolicy {
  const abortMs = deps.abortMs ?? FENCE_ABORT_MS;
  return {
    name: 'spotKeptDiskHoldFence',
    async sendRequest<Req extends FenceRequestLike, Res>(request: Req, next: (request: Req) => Promise<Res>): Promise<Res> {
      const generation = await deps.currentGeneration();
      if (generation !== deps.expected) {
        await deps.record('unsent');
        throw new FenceRefused(deps.holdId);
      }
      // ── from here to `next(...)` there is NO await of ours: the check above is the last thing before the transport ──
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(new Error(`fenced request aborted after ${abortMs} ms`)), abortMs);
      const upstream = request.abortSignal;
      if (upstream) {
        if (upstream.aborted) abort.abort();
        else upstream.addEventListener('abort', () => abort.abort(), { once: true });
      }
      request.abortSignal = abort.signal;
      let sent: Promise<Res>;
      try {
        sent = next(request);
      } catch (err) {
        clearTimeout(timer);
        await deps.record('possibly-sent');
        throw err;
      }
      try {
        return await sent;
      } catch (err) {
        // an abort, a timeout, a dropped connection: proves nothing about the service side
        await deps.record('possibly-sent');
        throw err;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
