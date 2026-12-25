# Domain — Billing, Entitlements & Auth hardening

Ubiquitous language + capability inventory for the plan/billing/auth capability set.
GATE-A confirmed by the domain expert (owner) on 2026-06-25 (see [process/lifecycle.json](../process/lifecycle.json) `multiTenantRedesign.billing.gateA`).

This sits on the multi-tenant **org** model: **the ORG is the billing subject** — a plan, a subscription, and the
entitlement counters all belong to an org, not a user. A user may belong to several orgs on different plans.

---

## 1. Plan tiers (the catalog) — CONFIRMED

| Plan          | Spot servers | Users (members) | Price (placeholder) |
|---------------|--------------|-----------------|---------------------|
| **Free**      | 1            | 2               | $0                  |
| **Standard**  | 2–5          | 10              | paid (Stripe)       |
| **Professional** | 6–10      | 25              | paid (Stripe)       |
| **Enterprise**   | 11+        | unlimited       | paid (Stripe)       |

- Bands are **non-overlapping**: Free=1, Standard=2–5, Professional=6–10, Enterprise=11+.
- "Spot servers" = **managed** VMs the org controls (the `managedBy=spot-gatekeeper` + `spotOrg=<nonce>` set, or `idlezero` + `idlezeroOrg` on a newer connection, the
  same isolation gate the worker uses — [spot-org-gate.ts](../packages/api/src/azure/spot-org-gate.ts)). Unmanaged /
  other-org VMs never count.
- The **limit is a ceiling, enforced at create/adopt/invite time** (see §3). Prices are placeholders until Stripe
  products are configured (owner, GATE D).

## 2. Entitlements (what a plan grants)

A plan resolves to a pure **Entitlement**: `{ maxServers: number; maxUsers: number }` (`Infinity` for Enterprise
users). Entitlement is a **pure function of the plan tier** — no I/O — so it is trivially testable and the same
answer everywhere (UI gate, API gate, worker).

**Resolver contract (codex — never mask a paid org as Free):** the *pure* `entitlementFor(tier)` fail-closes to
Free for an unknown enum value. But the **resolver** that reads an org's plan from the DB must distinguish:
- **read succeeded → a known tier** → `requireEntitlement(tier)` (throws on a *corrupt stored* value, so it's
  caught + alerted, never silently downgraded);
- **read FAILED** (DB/Stripe transient error) → surface an **error/503, no side effect, no persisted downgrade** —
  it must NOT collapse to `undefined`→Free, which would wrongly block a paying customer.

### 2a. Counting model — the billing subject is the ROOT org (subtree-aggregated)
*(proposed; confirm at GATE-B)* Each paying customer owns a **root org**; its **entire subtree** (the
`subtreeIds` closure) shares **one** subscription and **one** entitlement. Sub-orgs do not bill separately.
- **Servers counted** = managed spot servers across the subtree = the `managedBy=spot-gatekeeper` + matching
  `spotOrg=<nonce>` set (§1). **Evicted / deallocated still count** (a stopped spot VM still holds a capacity
  slot + disk + IP + control-plane state). **Quarantined-but-not-yet-released** rows **still count** until the
  release is confirmed; **released / deleted** do not. **Pending create** (in-flight) counts (reserve the slot).
- **Users counted** = distinct **active members** across the subtree. The **creator counts**. **Pending invites
  count** (reserve the seat, so two admins can't race past the cap). **Suspended / disabled members do NOT
  count**. A user in N sub-orgs of the same root counts **once** (distinct).

## 3. Enforcement points (where a limit is checked) — FAIL CLOSED, EVERY create path

A new managed server can be born on SEVERAL paths — **every one** runs the server gate (codex: not just create):
- **Create** a VM, **Clone** an existing VM, **Adopt** an unmanaged VM, **Restore a snapshot as a new VM**, and
  any **bulk import / API import** path. Each, beyond `maxServers` → **blocked (HTTP 402 Payment Required + an
  upgrade prompt), NO Azure mutation, audit row**. Each also **stamps `spotOrg=<nonce>`** (orgClaimTags) so the
  new server actually joins the counted set (§1) — a create that forgets the stamp would be invisible to the cap.
- **Invite / activate a user** beyond `maxUsers` → blocked, **no membership created**, no email sent.
- **Downgrade** to a plan whose limits the subtree already exceeds → **blocked** until usage is back under the
  target (never silently orphan servers/users — see §4 `pending_downgrade`).
- **Sequencing (codex BLOCKER):** these gates wire ONLY into the **org-scoped** create/adopt/clone/invite paths
  (which carry an active-org context + an org-scoped account). They are NOT wired into the legacy single-tenant
  `/vms` `/governance` routes during DB coexistence (those have no org context + no nonce). So the org-scoped
  write-path cut-over (stamping `spotOrg`) is a **prerequisite** built *before* the gates.
- All gates resolve the entitlement from the subtree's **current** plan at request time (immediate, like role
  resolution) via the §2 resolver contract, and **fail closed** (block / 503 — never silently grant).

## 4. Subscription lifecycle (Stripe) — money gate at the edge

- Provider: **Stripe** (cards + recurring subscriptions + webhooks). Built in **test mode** first.
- The **root org** has a **Subscription**: `{ planTier, status, stripeCustomerId?, stripeSubscriptionId?,
  currentPeriodEnd?, pendingDowngradeTier? }`. Free needs no Stripe object.
- Flow: choose plan → Stripe Checkout (test) → webhook confirms → plan updated → entitlements widen.
  Upgrade = immediate; cancel/downgrade = at **period end** (§4b), then entitlements narrow (subject to the §3
  downgrade rule).

### 4a. Status → EFFECTIVE entitlement (codex BLOCKER — defined, not implied)

| Status        | Effective entitlement | New create / invite | Existing servers |
|---------------|-----------------------|---------------------|------------------|
| `active`      | the paid tier         | allowed (within cap)| run normally     |
| `trialing`    | the paid tier         | allowed             | run normally     |
| `past_due`    | the paid tier, **grace** until `currentPeriodEnd`+grace; then **read-only** (no new create/invite; existing servers keep their last intent) | **blocked** | keep running during grace; the worker does NOT force-stop on billing state |
| `incomplete`  | **Free** (never confirmed) | Free cap only | n/a (no paid servers yet) |
| `canceled`    | **Free** at period end (the §3 downgrade rule applies — if the subtree is over Free, it enters `pending_downgrade`: blocked from NEW create/invite + a banner to remove excess; the worker never deletes servers for billing) | Free cap only | keep running; owner must reduce to fit Free |

**Principle:** billing state changes ENTITLEMENTS and the ability to ADD, never directly powers/deletes a
customer's servers (that stays the worker's spot/schedule/override logic). Money problems degrade to read-only +
upgrade prompts, not data loss.

### 4a-2. A refund answers ONE cancellation — the causality rule (2026-09-10)

Concepts this section keeps DISTINCT, in the same habit the VM domain uses — each pair was a single outcome at
some point and each split because the money differs:

| not the same thing | why it matters |
|---|---|
| the cancellation a plan was COMPUTED FOR · a cancellation that happened LATER | the second owes different money, usually none |
| a cancel whose outcome is AMBIGUOUS · a cancel PROVED not to have landed | the first preserves its plan, the second aborts it |
| a plan whose basis cannot be ESTABLISHED · a plan whose basis MISMATCHES | the first must refuse, the second must re-base |
| a zero-amount plan BEFORE the cancel lands · one AFTER | only the second is terminal |

**The rule.** A refund plan must be computed for **the instant the subscription actually ended**. Stripe reports
that instant as `canceled_at`; it is the join, and "is the subscription canceled?" is not — that question cannot
tell one cancellation from another. Where the plan's basis already IS that instant, the frozen amounts stand and
the freeze acts as a check. Where a later cancellation ended the subscription, the plan is re-based onto it and
the correction is recorded (`rebasedFrom`) rather than silently overwritten.

**Two repairs that look right and are not.** Recomputing at the PRESENT instant underpays a customer whose
subscription genuinely ended weeks ago. Matching `canceled_at` to the basis within a tolerance window buys a
magic number whose edges fail silently on a slow request or clock skew. Neither is used.

**Where a cancellation cannot be dated, nothing is paid.** A refund is not guessed at.

### 4b. Lifecycle policy decisions (codex — pinned vs deferred)
- **Upgrade** = immediate (entitlement widens on webhook confirm). **Downgrade** = at period end; if usage exceeds
  the target, store `pendingDowngradeTier` + block growth until usage fits, then apply.
- **The billing PERIOD is one-way: it may lengthen, never shorten** (owner decision D16, 2026-09-24 — *"aylıktan
  yıllığa geçebilir ancak yıllıktan aylığa geçememeli"*). Monthly → yearly is allowed, **including on the same
  tier**, where it is the only same-tier move that counts as an upgrade. Yearly → monthly is refused on BOTH change
  paths, and an **unrecorded** period is refused rather than assumed monthly — the assumption is what shortened a
  paid year. The one rule lives in `packages/contracts/src/billing-interval.ts` (`resolveBillingInterval`), imported
  by the api, the web app and the mock so none of the three can drift. The screen reflects it: a yearly customer
  sees Monthly disabled with its reason, never a button the server refuses.
- **No refund once the service has been USED** (owner decision D17, 2026-09-24 — *"kullanıcı servisi hiç kullanmamış
  ise iade yapılabilir. ancak kullanmış ise ay veya yıl sonuna kadar paketi korunmalı"*). Cancelling is
  `cancel_at_period_end`: the plan runs to the end of the period it was paid for and nothing is refunded. The ONLY
  refund path is the platform operator's break-glass IMMEDIATE cancel (`platform-billing.controller.ts`,
  `@Roles('admin')`) — a deliberate human action, never automatic — and since D17 that path is **gated by the rule**:
  - **"Used" = the billing subtree has ever had a managed box.** APP-CLOUD-20260926-R1 (owner-approved
    2026-09-26) excludes observing an external VM and reading its cost. Create, clone, adopt and a newly discovered
    VM admitted into management count. A successful admission sets a permanent billing-root `everManaged` fact;
    deleting a VM/account or expiring audit logs cannot erase it. A failed admission alone is not service use.
  - **Admissions and unused-cancel share one durable Mongo fence.** Create/clone/adopt/discovery touch the same
    root record in a transaction before their external effect. An unused-cancel first claims that record; pending
    or indeterminate admissions refuse cancellation. A failed/unknown historical backfill holds for inspection,
    never assumes unused. Database errors propagate. No Azure/Stripe call runs inside a database transaction.
  - **Uncertain cancellation never releases by elapsed time.** A timeout retains the business fence until Stripe
    truth is established. A worker lease controls only ownership of recovery. A confirmed cancellation records its
    identity and eligibility basis; a refund already owed is not withdrawn because the customer later uses Free.
    Legacy history is classified by known managed actions (not merely `vmAzureId`); unknown history remains held.
    The backfill tool is dry-run by default and never changes live data as part of this development wave.
  - **Rollout requires an exclusive writer cutover.** Pause managed create/clone/adopt/discovery, account deletion
    and immediate unused-refunds across all API/worker replicas before introducing the fence. Build the API and
    run `MONGO_URI=… MONGO_DB=… node scripts/backfill-managed-usage.mjs` to inspect retained evidence. A separately
    authorized `--apply --confirm-db <exact-db>` persists only positive managed-use evidence, including suspended
    descendants; it never turns historical absence into unused and never clears pending/cancellation fences.
    Deploy all compatible writers before reopening them. The persistent `billing_admission_meta` epoch marks
    history covered by those writers; roots created before the epoch remain unknown unless positive use is found.
    Observe-only events on a covered new root remain unused. Do not roll out old/new writers concurrently.
  - **Recovery is explicit.** Create timeouts retain pending admission even if a stale mirror is reaped; discovery
    of the matching managed VM commits usage. A preflight refusal with no cloud write releases only that admission.
    Unknown cloud outcomes stay held for evidence-based reconciliation. Cancellation owner expiry after five minutes
    permits takeover of the same subscription's cancellation; it never permits a new managed admission. A successful
    read reporting currently active cannot prove an earlier timed-out request will not still commit, so it does not
    release the fence. The canceled billing mirror releases it; owed refund retries retain their existing identity.
  - **Rollback is compatible-reader only.** Stop new admissions and immediate unused-refunds and reconcile open
    operations before downgrading. Keep the permanent usage and cancellation records; an older binary that ignores
    the fence must not resume financial/managed-resource writes. No production migration/deployment is authorized
    by this source-code change. Independent Claude review remains owed under the owner's explicit deferral.
  - **The window is 14 days from the CURRENT PERIOD's start**, so a renewal gets the same grace as a first purchase.
    Without it, a yearly customer who created nothing for eleven months would still be, literally, someone who never
    used it.
  - **Fail closed:** an unknowable period (no interval or no period end recorded) refuses the refund rather than
    guessing. The rule is one pure function, `refund-eligibility.ts`.
  - A refused immediate cancel changes nothing and names the alternative: cancel at period end.
- **ABUSE AND FRAUD: terminate immediately, refund nothing** (owner decision D18, 2026-09-24 — *"kötüye kullanım ve
  dolandırıcılık konusunda haklısın bu özellik olmalı. anında iptal olmalı"*). `POST …/terminate` is a SEPARATE route
  from `cancel`, deliberately: it refunds nothing, so a flag on the same request would sit one keystroke from the
  refunding path, and the refund machinery stays out of it entirely. It requires a **reason (10–500 characters,
  trimmed before measuring)** because the audit row is the only record of why an account was cut off; it carries the
  same subscription-identity guard; and it **refuses while an ordinary cancel's refund is still in flight**, so money
  owed is never stranded against a subscription nobody will revisit. D17 is untouched — that rule is about refunds,
  and this path refunds nothing. The console follows the destructive-action canon: a modal, the consequence stated,
  the organisation's name re-typed, the reason required.
- **Proration**: let Stripe prorate upgrades; show Stripe's proration preview in the UI (no custom math).
- **Tax**: Stripe Tax (automatic) — customer address collected at Checkout.
- **Refunds** — *this line said "via the Stripe dashboard, NON-GOAL in-app" until 2026-09-10, and had been wrong
  for as long as the in-app refund machinery existed. Corrected against the code, not re-decided.* An immediate
  admin cancel computes and FREEZES a refund plan before the cancel, then executes it under a lease with durable
  per-allocation checkpoints. Credits are a separate, still-open owner decision (D7).
- **Trial / coupons**: **no trial, no coupons** initially (NON-GOAL); a trial can be added later as a Stripe price
  setting without code change.
- **Webhook is the source of truth** for `status`/`planTier` (signature-verified, idempotent on event id); the
  client/Checkout success URL is NEVER trusted to grant entitlement.
- **§1.7 / GATE D money stop:** wiring Stripe (test keys, mocked/replayed webhooks, the whole flow) is safe,
  autonomous work. Flipping to **live keys = real charges** is owner-gated — never autonomous.
- **Webhook security:** verify the Stripe signature; the webhook is the source of truth for `status`, never the
  client. Idempotent on event id.

## 5. Auth hardening — CONFIRMED

- **Email-OTP as a required 2nd factor (2FA)** on top of the password. Login = password ✓ → a one-time numeric
  code emailed → code ✓ → session. Codes: short TTL, single-use, rate-limited, hashed at rest, constant-time
  compare, capped attempts then lockout. (Email send is mocked/test until a provider is configured.)
- **Per-org IP allowlist** (admin-set): an org admin defines allowed IP ranges (CIDR); members may only
  authenticate / use the API for that org from those IPs. Empty allowlist = no restriction (opt-in). Enforced at
  the edge (the org-context guard) — a denied IP → 403, no data, audit row. IPv4 + IPv6, proxy-aware (trusted
  `X-Forwarded-For` only).
- **Self-lockout safety (codex — a HARD pre-gate, not just a note):** a save/edit of the allowlist is **rejected
  unless the admin's CURRENT request IP is inside the new set** (you cannot lock yourself out in one move). A
  documented **break-glass** path (platform-operator, audited) can restore access if an org still locks itself
  out (e.g. their egress IP changes).
- **Signup hardening** (was already next): self-serve registration + **per-IP + per-email rate limits** +
  email-verify, composed with the org-creation cap already built (`MAX_ORGS_PER_USER`).

## 6. Non-goals (explicit)

- No usage-/metered billing (per-hour compute resale) — flat per-tier subscription only, for now.
- No in-app card data handling — Stripe Checkout/Elements only (PCI scope stays with Stripe).
- No SMS/phone 2FA — email OTP only.
- No per-user plans — the org is the only billing subject.
- WIF account source still deferred to P1 (unchanged).

## 7. Open items carried to design (Phase 1)

- Exact upgrade/downgrade UX (Stripe proration preview, the "you're over the new limit" `pending_downgrade`
  blocker + the remove-excess flow).
- Dunning (`past_due`) UX: the grace banner → read-only transition (§4a) presentation.
- Confirm at GATE-B: the §2a **root-org-is-billing-subject, subtree-aggregated** model (vs per-org billing).
