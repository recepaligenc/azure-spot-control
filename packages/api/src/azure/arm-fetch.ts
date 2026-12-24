/**
 * THE ONE PLACE AN ARM BEARER TOKEN LEAVES THIS PROCESS.
 *
 * WHY THIS EXISTS — and it is a correction, not an addition. A reviewer found that our paged ARM readers followed a
 * `nextLink` **taken from the response body** while sending the customer's ARM bearer token, so a body naming any
 * host would send that token there. I fixed it by validating the link and then by SCANNING the source for
 * unvalidated links. Two further rounds then found bypasses in the scan itself: it proved only that a read sat
 * inside a `continuationLink(...)` call, which is ANCESTRY, not dataflow —
 *
 *     continuationLink((raw = body.nextLink, 'https://management.azure.com/'));
 *     await fetch(raw as string, { headers: { Authorization: `Bearer ${token}` } });
 *
 * passes a syntactic scan while sending the unvalidated value. No amount of pattern-refining fixes that, because
 * the property being asserted is a runtime one.
 *
 * SO THE CHECK MOVES TO THE SINK. Every authenticated ARM request goes through `armFetch`, which validates the
 * destination **immediately before dispatch, at runtime**. Then it does not matter how the URL was computed,
 * laundered, aliased or shadowed on its way here: whatever arrives is checked. The source scan's remaining job
 * shrinks to something a source scan can actually do — proving no OTHER file attaches a bearer header.
 *
 * WHAT IS STILL NOT PROVEN, said plainly (§1.3). Two different things, and they are not the same size:
 *
 *   1. A token fetched and sent by future code that never imports this module is outside this function. That is
 *      what the accompanying gate test is for — and that gate is a source scan, with a source scan's limits.
 *
 *   2. PROCESS-GLOBAL TRANSPORT STATE. A reviewer reproduced a bypass by installing a process-wide undici
 *      dispatcher, and `globalThis.fetch` can likewise be replaced. Both are real, and NEITHER is defended here,
 *      deliberately: whoever can set them is already executing code in this process, and can therefore read the
 *      decrypted credential straight out of memory or `process.env` without touching this function at all.
 *      Hardening against them would buy the appearance of a boundary rather than a boundary — the honest name for
 *      that threat is process integrity (dependency review, lockfile discipline, §5.3), and it is not something a
 *      call-site check can carry.
 *
 *      The distinction that matters, and the reason 1–3 above WERE fixed while this one is only recorded: those
 *      were reachable through this function's own parameters by an ordinary caller. This one requires the attacker
 *      to already own the process. Capturing `fetch` at module load would not change that either — an attacker who
 *      loads first still wins, and it would only cost the tests their ability to exercise the real dispatch path.
 */

/** ARM's one legitimate origin. Not configurable: a per-call override is a bypass wearing a parameter. */
export const ARM_ORIGIN = 'https://management.azure.com';

/**
 * Refuse any destination that is not ARM itself.
 *
 * PARSED, never pattern-matched. `startsWith` waves through every one of these:
 *   https://management.azure.com@evil.example/   (userinfo — the real host is evil.example)
 *   https://management.azure.com.evil.example/   (a look-alike suffix)
 *   https://management.azure.com:4443/           (ARM's name on a port that is a different server)
 * The comparison is on ORIGIN, which folds scheme, host and port into one answer. ARM's default `:443`
 * normalises away rather than needing a special case.
 */
export function assertArmUrl(url: string): URL {
  /**
   * REFUSE A NON-STRING BEFORE PARSING (review round 15 — and this closes the class the round-14 fix only narrowed).
   *
   * Dispatching the validated `.href` stopped a value from answering twice. It did NOT stop the FIRST answer from
   * having side effects: `new URL(obj)` invokes `obj.toString()`, and that call runs attacker code with the process
   * to itself. `URL.prototype.href` is a CONFIGURABLE accessor, so `toString` can redefine it and make the very
   * `.href` we then dispatch return somewhere else entirely — a primitive, so every test I had written still
   * passes. The reviewer produced that counterexample directly.
   *
   * The lesson generalises past this file: a "validate then use the validated value" rule assumes the validation
   * itself is inert. It is not, once an object with a `toString` can enter it. Rejecting the non-primitive removes
   * the window rather than defending inside it — nothing of the caller's runs at all.
   */
  if (typeof url !== 'string') throw new TypeError('ARM request refused: the destination must be a primitive string');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('ARM request refused: the destination is not a URL');
  }
  if (parsed.username || parsed.password) throw new Error('ARM request refused: the destination carries credentials');
  // The origin check below already rejects http, but it would report "not ARM" for a URL whose HOST is ARM — and a
  // message that misnames the fault is how the next reader looks in the wrong place (§3.7).
  if (parsed.protocol !== 'https:') throw new Error('ARM request refused: the destination is not HTTPS');
  if (parsed.origin.toLowerCase() !== ARM_ORIGIN) throw new Error('ARM request refused: the destination is not ARM');
  return parsed;
}

/**
 * THERE IS NO TRANSPORT PARAMETER, deliberately (review round 17).
 *
 * `armFetch` used to accept a `fetchImpl` so tests could drive it without a network. A reviewer pointed out that
 * a caller could then hand the sink a transport that IGNORES the validated destination and sends the bearer
 * header anywhere — not an outside attacker, our own code, but it made "one door validates every request" false
 * in the one place the whole design rests on. Pinning the seam with a lint-style gate only listed who was using
 * it; removing the parameter means there is nothing to use.
 *
 * This is the same closure as the expected-host parameter two rounds earlier: a check a caller can route around
 * is not a check. Tests replace `globalThis.fetch` instead, which exercises the real dispatch path rather than a
 * substitute for it.
 */

/**
 * Send an authenticated request to ARM.
 *
 * The token is attached HERE and nowhere else, so a caller cannot accidentally send it somewhere unchecked —
 * the header and the destination check are the same decision and cannot drift apart.
 *
 * Redirects keep the platform default: Node strips `Authorization` when a redirect crosses origins, so a
 * redirected token does not leak. Refusing redirects outright would be stricter but would change the behaviour of
 * ARM calls that legitimately follow one, and this change is a hardening, not a behaviour rewrite.
 */
export async function armFetch(url: string, token: string, init: RequestInit = {}): Promise<Response> {
  /**
   * VALIDATE THE PRIMITIVE, THEN SEND THAT SAME PRIMITIVE. Three review rounds converged on this shape:
   *
   *   r14 — it was `assertArmUrl(url)` then `fetchImpl(url)`: validating a COERCION of the argument and sending
   *         the ARGUMENT, so an object answering differently on successive `toString` calls redirected a real
   *         bearer token. Reproduced against a live server.
   *   r15 — sending the parsed `.href` fixed the double answer but not the FIRST answer's side effects: the
   *         `toString` invoked by `new URL(obj)` can redefine the configurable `URL.prototype.href` accessor, so
   *         the `.href` we dispatched came back as an attacker URL — still a primitive, so the tests still passed.
   *         The guard in `assertArmUrl` now refuses a non-string before parsing, so none of that runs.
   *   r16 — and once the input is guaranteed a PRIMITIVE, `.href` buys nothing and costs a dependency on a mutable
   *         global accessor. A primitive cannot change between the check and the send, so the checked value and
   *         the sent value are the same value by construction rather than by careful handling. Normalisation was
   *         never the security property; identity was.
   */
  assertArmUrl(url);
  // Typed structurally: this project's lib set does not declare the DOM `HeadersInit`.
  const headers = new Headers(init.headers as ConstructorParameters<typeof Headers>[0]);
  headers.set('authorization', `Bearer ${token}`);
  /**
   * BUILD THE OPTIONS FROM AN ALLOWLIST — never spread the caller's object (review round 18, reproduced live).
   *
   * `init` was itself a transport seam. Node's `fetch` honours `init.dispatcher` (undici), so spreading a caller's
   * options let a supplied dispatcher IGNORE the validated ARM url and deliver the bearer header to 127.0.0.1 —
   * the reviewer did exactly that. Removing the `fetchImpl` parameter one round earlier had closed the obvious
   * door and left this one open, which is the whole reason a check belongs at the sink AND is written as a
   * whitelist: enumerate what may pass, rather than trying to name everything that may not (§5.1).
   *
   * `redirect: 'error'` is deliberate. Node strips `Authorization` across origins, but a redirect is still the
   * destination changing after the check, and nothing in this codebase relies on ARM redirecting.
   */
  return fetch(url, {
    method: init.method,
    body: init.body,
    signal: init.signal,
    headers,
    redirect: 'error',
  });
}
