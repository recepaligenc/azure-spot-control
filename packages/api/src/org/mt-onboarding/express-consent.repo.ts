import { Injectable } from '@nestjs/common';
import type { Document } from 'mongodb';
import type { OrgContext } from '../org.service';
import { OrgStore, type TenantCollection } from '../org-store';

/**
 * Which directories this org has already had admin consent granted in.
 *
 * WHY IT EXISTS. Approval and access have different lifetimes, and conflating them makes the product repeat itself.
 * Admin consent is PER DIRECTORY: once an administrator approves, our application exists in their tenant and does
 * not need approving again. A role assignment is PER SCOPE: every additional subscription or resource group needs
 * its own. Before this, connecting a second subscription started a fresh sign-in and a fresh consent — both already
 * answered — which works and quietly teaches the customer that the product does not remember what they did.
 *
 * IT HOLDS NO CREDENTIAL. A directory id and a timestamp. Consent itself lives in the customer's tenant, where they
 * can revoke it; this only records that we saw it happen, which is why the surface reports it as "last approved at"
 * rather than as a standing fact.
 */
export interface ExpressConsentDoc extends Document {
  _id: string; // the directory (tenant) id, lower-cased — one row per directory
  orgId: string;
  grantedAt: Date;
  /** The attempt that obtained it, for an audit trail back to the callback. */
  attemptId: string;
  /**
   * Did we CONFIRM this with Microsoft, or only observe a callback claiming it? (F05, 2026-09-08.)
   *
   * The callback is not evidence. Microsoft says so in its own documentation: the `tenant` and `admin_consent`
   * parameters can be forged, and the `state` proves only that the caller is whoever received the consent URL —
   * which is the org-admin themselves. A reviewer drove the whole flow with zero network calls and zero token
   * validations and obtained a record here that read exactly like a real one.
   *
   * So the row still exists — the audit trail is worth keeping — but it now carries whether it means anything.
   * `false` is the honest default for everything we can obtain today.
   */
  verified: boolean;
  /** WHAT established it, in words, so a future reader does not have to infer the strength of the claim. */
  verificationBasis: string;
  /**
   * WHEN verification was established — and `has()` requires it, which is the point.
   *
   * `verified` alone is a bare boolean, and a boolean is exactly what a migration, a backfill or an operator with
   * a mongo shell can set. That would grant a PERMANENT approval skip for a directory nobody ever approved, and
   * nothing in the product would ever say so. Demanding a real date alongside it means the flag cannot be
   * conjured by writing `true`; something has to have recorded a moment. Nothing in the product writes either
   * field today (see `ConsentBasis`), so this guards the vector that remains.
   *
   * NOT THE SAME `verifiedAt` as three others in this repo, and the collision is worth naming (§3.6 — one word,
   * one meaning): the express-connect ATTEMPT's `evidence.verifiedAt` is when a role assignment was last
   * confirmed against Azure; `mt-ssh-keys` uses it for key-possession; `mt-domains` for domain ownership. Each
   * lives in a different collection and answers a different question. This one means only: when this DIRECTORY's
   * consent row was marked verified — which nothing currently does.
   */
  verifiedAt?: Date | null;
}

/**
 * The bases a consent row can rest on — and there is EXACTLY ONE, deliberately.
 *
 * `callback-echo` is named for what it is: the customer's browser told us, and nothing checked.
 *
 * THE RAISING MEMBER WAS REMOVED (2026-09-08), and removing it is the finding, not a tidy-up. It was written as a
 * hook for a client-credentials probe that would confirm our service principal exists in the customer's
 * directory. A design round then established that such a probe carries NO information beyond the gate that would
 * guard it: the raise would be gated on a verified id_token from that directory, and obtaining that token — a
 * user sign-in to our MULTI-TENANT app (`express-signin.ts:95-101`) — is itself the event that provisions our
 * service principal there. The probe would therefore fire identically whether the administrator approved or
 * clicked Cancel. A token proves at most that the service principal EXISTS in the directory; it does not prove
 * an administrator consented, nor that the grant is tenant-wide, nor WHICH ORG may act on it — the fact is
 * directory-global while this row is per-org.
 *
 * So a second member is not merely unimplemented, it is the wrong shape. Leaving it in the union invited someone
 * to wire a permanent approval skip by editing a string. Adding one back must be a deliberate, visible change
 * that has to answer the argument above.
 */
export type ConsentBasis = 'callback-echo';

@Injectable()
export class ExpressConsentRepo {
  private readonly collectionName: TenantCollection = 'express_consents';

  constructor(private readonly orgStore: OrgStore) {}

  /**
   * Record an OBSERVED consent, saying plainly what established it.
   *
   * The caller must name its basis; there is no default, because a default would be the place the distinction
   * quietly disappears. Idempotent — re-approving refreshes the timestamp — but a row NEVER loses verification it
   * already had: a later callback-echo cannot downgrade a row an Entra confirmation established.
   */
  async record(ctx: OrgContext, tenantId: string, attemptId: string): Promise<void> {
    /**
     * NO BASIS PARAMETER, and that is the structural half of the change above. While `record` took one, "nothing
     * can raise a consent" was a convention held by every call site; now it is a fact about the code. There is
     * one basis and this method is the only writer of the row, so the raise cannot be reintroduced by passing a
     * different string — it takes editing the type, which is visible.
     */
    const coll = this.orgStore.for(ctx.orgId).collection<ExpressConsentDoc>(this.collectionName);
    await coll.updateOne(
      { _id: key(tenantId) } as never,
      {
        $set: { orgId: ctx.orgId, grantedAt: new Date(), attemptId },
        // `$setOnInsert` so an existing row keeps whatever verification it already earned — an unverified
        // observation must never downgrade a confirmed one, even though nothing can currently confirm one.
        $setOnInsert: { verified: false, verificationBasis: 'callback-echo' satisfies ConsentBasis },
      } as never,
      { upsert: true },
    );
  }

  /**
   * May this org SKIP the approval step for this directory?
   *
   * VERIFIED ONLY (F05). This answer short-circuits consent entirely — `express-connect.service.ts` sends the
   * attempt straight to `granting` on a `true` — so answering it from a row the customer's own browser wrote
   * turns a forged callback into a permanent bypass. An unverified row is kept for the audit trail and grants
   * nothing.
   */
  async has(ctx: OrgContext, tenantId: string): Promise<boolean> {
    const doc = await this.orgStore.for(ctx.orgId).collection<ExpressConsentDoc>(this.collectionName)
      // `verifiedAt` must be a real DATE, not merely present and not merely truthy. A bare `verified: true` is
      // one shell command away for anyone who can reach the database, and it would buy a permanent approval skip
      // for a directory nobody approved. Demanding a recorded moment means the flag cannot be conjured.
      .findOne({ _id: key(tenantId), orgId: ctx.orgId, verified: true, verifiedAt: { $type: 'date' } } as never);
    return doc !== null;
  }

  /** Everything we have OBSERVED, verified or not — for the audit trail and for an honest surface. */
  async observed(ctx: OrgContext, tenantId: string): Promise<ExpressConsentDoc | null> {
    return this.orgStore.for(ctx.orgId).collection<ExpressConsentDoc>(this.collectionName)
      .findOne({ _id: key(tenantId), orgId: ctx.orgId } as never) as Promise<ExpressConsentDoc | null>;
  }

  /** The directories this org can add another subscription in without approving again. */
  async list(ctx: OrgContext): Promise<Array<{ tenantId: string; grantedAt: string; verified: boolean }>> {
    const docs = await this.orgStore.for(ctx.orgId).collection<ExpressConsentDoc>(this.collectionName)
      .find({ orgId: ctx.orgId } as never).sort({ grantedAt: -1 }).limit(50).toArray();
    // The surface gets the distinction too: presenting an unverified observation as an approval would move the
    // false claim from the database into the UI rather than removing it.
    return docs.map((d) => ({ tenantId: d._id, grantedAt: d.grantedAt.toISOString(), verified: d.verified === true }));
  }
}

/** Azure does not preserve GUID casing, so the key is normalised — otherwise the same directory could be stored twice. */
const key = (tenantId: string): string => tenantId.trim().toLowerCase();
