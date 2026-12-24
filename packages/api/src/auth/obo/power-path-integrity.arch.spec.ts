import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * ARCHITECTURAL FITNESS — the OBO power-path integrity gate (W6 · §5.6 threat model · §1.3 "a high-value rule
 * needs a gate, not just prose").
 *
 * SCOPE (deliberately precise — it does NOT overclaim): this gate covers the VM POWER + MANUAL/SCHEDULE INTENT
 * mutation surface as it exists today (the W4 start/stop OBO slice). It is a SOURCE-level tripwire that pins the
 * exact set of files allowed to invoke each security-critical mutation, so a NEW caller — a candidate OBO-bypass,
 * an unsanctioned intent write that re-directs the autonomous worker, or a direct-to-SDK call that skips the seam —
 * FAILS LOUDLY here and must be threat-modelled before it is allowlisted. (The W6 audit that produced this gate
 * confirmed the invariant HOLDS today; this test keeps it holding as the code grows.)
 *
 * THE AIRTIGHT LAYER IS THE TYPE SYSTEM, NOT THIS TEST. The crown-jewel invariant — the 24/7 autonomous worker
 * (mt-reconcile) can NEVER perform a delegated user op NOR write an intent tag (T7 / read-only-on-intent) — is
 * enforced at COMPILE TIME: the worker is injected a `WorkerSeamFactory` whose `.power` is a `WorkerPowerPort`
 * that STRUCTURALLY LACKS `startAsUser`/`stopAsUser`/`casOverrideTagAsUser`/`casOverrideTag`/`setScheduleTag`, so a
 * worker op cannot even NAME them (aliasing/destructuring included — you can't destructure a property a type
 * doesn't have). See provider-seam.spec / mt-reconcile.service.spec. THIS test is DEFENSE-IN-DEPTH for the
 * NON-worker surface, catching the realistic ways a new caller is introduced (a direct `.op(` call, a
 * `const { op } = seam.power` destructure, a `seam.power['op']` computed access). A deliberately obfuscated /
 * reflective bypass (a runtime-built method name) can defeat any static scan and is out of scope — that is a
 * code-review + threat-model concern, and for the worker the type gate covers it regardless.
 *
 * The THREE sanctioned identity paths for a VM power mutation — every legitimate caller is one of these:
 *   - WORKER (mt-reconcile) — autonomous, schedule/override-driven: WORKLOAD identity, start/stop ONLY,
 *       READ-ONLY on intent (never writes a manual-override OR schedule tag, T7).
 *   - ACTIVATOR (mt-activator + wake-expiry) — autonomous, TRAFFIC-driven, M2M-authenticated (a signed
 *       `x-activator-token`, NOT a user session): WORKLOAD identity, writes/clears the wake (manual-override)
 *       intent by design. A system action (scale-from-zero on traffic), NOT a delegated human op → not OBO-gated.
 *   - INTERACTIVE (mt-vmops) — human, authenticated session: the OBO-gated delegated `*-AsUser` ops (W4) when
 *       AUTH_OBO_ENABLED else the workload fallback, and the manual/schedule intent writes. The ONLY path that
 *       may perform a delegated user op.
 */
describe('OBO power-path integrity (architectural fitness — §5.6 / §1.3)', () => {
  const SRC_ROOT = join(__dirname, '..', '..'); // packages/api/src

  function walk(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('__')) continue;
        out.push(...walk(full));
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') && !entry.name.endsWith('.d.ts')) {
        out.push(full);
      }
    }
    return out;
  }

  const files = walk(SRC_ROOT).map((f) => ({
    rel: relative(SRC_ROOT, f).split('\\').join('/'),
    src: readFileSync(f, 'utf8'),
  }));

  /**
   * The EXACT definition/adapter files that legitimately IMPLEMENT the power primitives behind the seam — the
   * single sanctioned implementation site. (Precise file allowlist, NOT a `providers/*` directory exclusion:
   * `providers/` also holds factories/identity/inventory/cost/event adapters where a bypass could otherwise hide.)
   */
  const ADAPTER_IMPL = new Set([
    'providers/provider-seam.ts', // the interface declarations
    'providers/azure/azure-power-control.ts', // the Azure power/intent + *AsUser impl (delegates to azure-compute)
    'providers/aws/aws-power-control.ts', // AWS impl (delegated ops throw — Azure-only)
    'providers/gcp/gcp-compute.adapter.ts', // GCP impl (delegated ops throw — Azure-only)
    'azure/azure-compute.service.ts', // the low-level Azure SDK wrapper the Azure adapter calls
  ]);

  /**
   * True if `src` INVOKES any of `names` in a form a real caller uses: a dot-call `.op(`, a computed access
   * `['op']` / `["op"]`, or a destructuring assignment `const { op } = …`. (Doc comments wrap the names in
   * backticks / slashes — `\`startAsUser\``, `startAsUser/stopAsUser` — which none of these three match.)
   */
  function invokes(src: string, names: string[]): boolean {
    const alt = names.join('|');
    const dotCall = new RegExp(`\\.(${alt})\\(`);
    const computed = new RegExp(`\\[\\s*['"](${alt})['"]\\s*\\]`);
    const destructure = new RegExp(`\\{[^}]*\\b(${alt})\\b[^}]*\\}\\s*=`);
    return dotCall.test(src) || computed.test(src) || destructure.test(src);
  }

  const DELEGATED = ['startAsUser', 'stopAsUser', 'casOverrideTagAsUser']; // OBO per-user ops
  const MANUAL_INTENT = ['casOverrideTag']; // the manual-override tag write (worker-consumable intent)
  const SCHEDULE_INTENT = ['setScheduleTag']; // the schedule tag write (also worker-consumable intent)

  const appFiles = files.filter((f) => !ADAPTER_IMPL.has(f.rel));
  const callersOf = (names: string[]): string[] =>
    appFiles.filter((f) => invokes(f.src, names)).map((f) => f.rel).sort();

  it('DELEGATED (OBO) user power ops are confined to the INTERACTIVE path — only mt-vmops may call *-AsUser (§5.5(a)/T7)', () => {
    // A new file here is a NON-interactive code path performing a per-user delegated op = the T7/OBO-bypass breach.
    // Do NOT just add it: threat-model WHY a non-interactive path holds a user credential before allowlisting.
    expect(callersOf(DELEGATED)).toEqual(['org/mt-vms/mt-vmops.service.ts']);
  });

  it('MANUAL-OVERRIDE intent writes (casOverrideTag) are confined to activator (wake) · wake-expiry (clear) · interactive (mt-vmops) — NEVER the worker', () => {
    // A new intent writer changes what the autonomous worker will converge to (spoofed intent → unwanted start/stop).
    expect(callersOf(MANUAL_INTENT)).toEqual(
      ['mt-activator/mt-activator.service.ts', 'mt-activator/wake-expiry.service.ts', 'org/mt-vms/mt-vmops.service.ts'].sort(),
    );
  });

  it('SCHEDULE intent writes (setScheduleTag) are confined to the INTERACTIVE path (mt-vmops) — the worker is read-only on schedule too (T7)', () => {
    // codex-HIGH: schedule is intent just like manual-override; the worker READS it and must never WRITE it.
    expect(callersOf(SCHEDULE_INTENT)).toEqual(['org/mt-vms/mt-vmops.service.ts']);
  });

  it('the autonomous WORKER (mt-reconcile) performs NO delegated user op and writes NO intent tag — manual OR schedule (read-only on intent + T7)', () => {
    const worker = appFiles.find((f) => f.rel === 'org/mt-reconcile/mt-reconcile.service.ts');
    expect(worker).toBeDefined();
    expect(invokes(worker!.src, [...DELEGATED, ...MANUAL_INTENT, ...SCHEDULE_INTENT])).toBe(false);
  });

  it('no SDK-bypass: the VM-power Azure SDK ops (beginStart/beginDeallocate) are invoked ONLY by the azure-compute wrapper — all VM power funnels through it', () => {
    // codex-HIGH: deallocate-alone did not prove "all power flows through the seam". Pin the ACTUAL SDK power ops.
    // (beginUpdateAndWait is shared with disk ops, so the tag-write funnel is proven via casOverrideTag/setSchedule/
    // mergeScheduleTags below, not via the generic SDK update.)
    const sdkPowerCallers = files
      .filter((f) => /\.(beginStart|beginDeallocate)\(/.test(f.src))
      .map((f) => f.rel)
      .sort();
    expect(sdkPowerCallers).toEqual(['azure/azure-compute.service.ts']);
  });

  it('no seam-bypass: azure-compute VM-power/tag mutations (start/deallocate/mergeScheduleTags) are called ONLY by the azure-power-control adapter', () => {
    // codex-round-2: pinning `deallocate` alone left the sibling `compute.start(...)` unpinned — a new non-adapter
    // `compute.start(...)` caller would skip `PowerControlV1` and still pass. `deallocate`/`mergeScheduleTags` are
    // distinctive names (matched bare); `.start(` is generic (poller.start / GET /auth/oidc/start / seam `power.start`),
    // so it is ANCHORED to a compute-named receiver — the wrapper is conventionally `compute`/`azureCompute`. (The
    // seam calls `power.start(...)` are the SANCTIONED workload path and are correctly NOT flagged — `power` ≠ compute.)
    const bypass = files
      .filter(
        (f) =>
          f.rel !== 'azure/azure-compute.service.ts' &&
          (/\.(deallocate|mergeScheduleTags)\(/.test(f.src) || /\b[A-Za-z_]*[Cc]ompute[A-Za-z_]*\.start\(/.test(f.src)),
      )
      .map((f) => f.rel)
      .sort();
    expect(bypass).toEqual(['providers/azure/azure-power-control.ts']);
  });
});
