import { BadRequestException, Body, Controller, Get, InternalServerErrorException, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { OrgContextGuard } from '../org/org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org/org-roles.guard';
import { CurrentOrg } from '../org/current-org.decorator';
import type { OrgContext } from '../org/org.service';
import { EventSourcesService, InconsistentAccountStateError } from './event-sources.service';
import { IngestDeliveryRepo, InvalidPagingError } from './ingest-delivery.repo';
import { isCorrelationId, type IngestDeliveryDoc } from './ingest-delivery-log';
import type { EventSourceView, EventSourceCreatedV1, EventSourcePrereqV1, CreateEventSourceRequestV1 } from '../../../contracts/src/m5-event-ingestion';

/**
 * The validator for `CreateEventSourceRequestV1`. It `implements` the contract so the two cannot drift: adding a
 * field to the wire type without validating it here stops compiling, which is the only reason a shared request
 * type is worth having (2026-08-31).
 */
/**
 * Which query keys arrived more than once — exported so the guard can be tested DIRECTLY.
 *
 * The route-level test could only assert a 400, and a 400 came out either way: an array coerces to `'a,b'` and
 * the comma fails the field's own charset, so the refusal survived by ACCIDENT when the guard was removed. The
 * fix for that was asserting the message, which couples correctness to copy editing — a rename would break a
 * test that is not about wording (review, 2026-08-31). Testing the predicate itself makes the guard
 * load-bearing without blessing prose; the route test keeps a semantic assertion so the WIRING cannot vanish.
 */
export function repeatedQueryKeys(params: Record<string, unknown>): string[] {
  // A repeated key arrives as an ARRAY. Refused, never resolved: there is no correct way to guess which of two
  // conflicting values the caller meant, and the dev mock reads the FIRST by default — one surface narrowing
  // where the other refuses is precisely the drift the shared refusal table exists to catch.
  return Object.entries(params).filter(([, v]) => v !== undefined && typeof v !== 'string').map(([k]) => k);
}

class CreateEventSourceDto implements CreateEventSourceRequestV1 {
  @IsString() @MinLength(1) @MaxLength(64) accountId!: string;
  @IsIn(['eventgrid-entra', 'eventgrid-secret', 'hmac-relay']) authMode!: 'eventgrid-entra' | 'eventgrid-secret' | 'hmac-relay';
  // a topic/subscription name is alphanumeric/hyphen — bound to the source, checked on validation + each delivery (T7)
  @IsOptional() @IsString() @MaxLength(128) @Matches(/^[A-Za-z0-9._-]+$/, { message: 'invalid subscription name' }) expectedSubscriptionName?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(4) @IsString({ each: true })
  @MaxLength(128, { each: true }) @Matches(/^[A-Za-z0-9._-]+$/, { each: true, message: 'invalid additional subscription name' })
  expectedSubscriptionNames?: string[];
}

/**
 * EventSource management — the ONE mutating M5 surface (design §8.4). Org-scoped + ORG-ADMIN ONLY: register/rotate/
 * disable the inbound channel a customer wires their Event Grid subscription to. It is metadata-only (a registry
 * write, NO cloud mutation → SAFE), but it mints an internet-reachable ingress credential, so it is org-admin-gated,
 * audited, and any shared secret is returned EXACTLY ONCE (T1). Every mutating route has happy + 401 + 403 + 400.
 */
@Controller('mt/event-sources')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class EventSourcesController {
  constructor(
    private readonly sources: EventSourcesService,
    private readonly deliveryLog: IngestDeliveryRepo,
  ) {}

  /**
   * evt-4c — CAN this account's subscription host an Event Grid subscription yet?
   *
   * A READ, and advisory: it never registers anything (that would write to the customer's Azure). Any org member may
   * ask, exactly like the source list — knowing a prerequisite is unmet is not privileged, and gating it behind
   * org-admin would hide the one fact that explains a failure the customer is already staring at.
   */
  @Get('prerequisites/:accountId')
  prerequisites(
    @CurrentOrg() ctx: OrgContext,
    @Param('accountId') accountId: string,
  ): Promise<EventSourcePrereqV1> {
    // The id lands in a repo lookup, not a URL path — but it is still shape-checked here rather than trusted by
    // provenance (§5.1); an out-of-grammar id is a 400, never a lookup.
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(accountId ?? '')) throw new BadRequestException('invalid accountId');
    return this.sources.prerequisites(ctx, accountId);
  }

  /** List the org's sources (no secret material). Any org member may read the source list (auditor included). */
  @Get()
  list(@CurrentOrg() ctx: OrgContext): Promise<EventSourceView[]> {
    return this.sources.list(ctx);
  }

  /**
   * The inbound-DELIVERY log: what actually arrived at this org's endpoints and what was done about it.
   *
   * ORG-ADMIN ONLY, unlike the source list above. The rows carry request headers and body previews — redacted of
   * credential material, but still the raw shape of traffic aimed at this tenant's ingress. That is operator
   * material, not general-membership material, so it takes the same role as the surfaces that mint the ingress
   * credential rather than the read-only listing beside it.
   *
   * Cross-tenant reads are prevented STRUCTURALLY, not by this filter: the rows live in `o_<orgId>_ingest_deliveries`,
   * so the org id is part of the collection NAME and another org's rows are not addressable from here at all.
   */
  @Get('deliveries')
  @OrgRoles('org-admin')
  async deliveries(
    @CurrentOrg() ctx: OrgContext,
    @Query('endpointId') endpointId?: string,
    @Query('before') before?: string,
    @Query('beforeId') beforeId?: string,
    @Query('limit') limit?: string,
  ): Promise<{ rows: IngestDeliveryDoc[]; hasMore: boolean; scope: 'tenant-attributed'; sourceFiltered: boolean }> {
    /**
     * The narrowing is OPTIONAL, and the response says what the view COVERS (2026-08-31).
     *
     * Without it a screen offering "deliveries for this source" had to filter the newest 50 org-wide rows itself,
     * and a quiet source whose rows had fallen off the end read as "nothing arrived" — a confident falsehood.
     *
     * `scope` says what the view covers: only ever tenant-attributed, because a delivery matching no source has no
     * defensible tenant owner and belongs to a platform capability rather than this one. `sourceFiltered` says
     * whether it was narrowed. The pair replaced a single flag that meant "a filter was applied" while being read
     * as "unattributed rows were excluded" — two different claims under one name.
     *
     * Every parameter is shape-checked here rather than trusted (§5.1); an unparseable `before` is treated as
     * absent instead of becoming an Invalid Date the query would silently ignore.
     */
    /**
     * A REPEATED query key arrives here as an ARRAY, not a string — `?limit=10&limit=20` is `['10','20']`.
     *
     * Refused rather than resolved, because there is no correct way to guess which of two conflicting values the
     * caller meant, and because the dev mock reads `URLSearchParams.get()`, which silently takes the FIRST: one
     * surface narrowing where the other refuses is exactly the drift the shared refusal table exists to catch
     * (review, 2026-08-31, named before either side had a test).
     */
    const repeated = repeatedQueryKeys({ endpointId, before, beforeId, limit });
    if (repeated.length > 0) throw new BadRequestException(`${repeated.join(', ')} was given more than once`);
    if (endpointId !== undefined && !/^[A-Za-z0-9_:-]{1,128}$/.test(endpointId)) {
      throw new BadRequestException('invalid endpointId');
    }
    /**
     * PRESENCE, never truthiness. `?before=` arrives as the empty string: a truthy test reads that as absent while
     * `before !== undefined` reads it as present, and the two disagreeing turned a malformed query into a 500 —
     * once by dereferencing an undefined date, and once by handing the repository half a cursor it refuses.
     * One test decides presence, and an empty value is simply an invalid date: a 400, which is what it is.
     */
    const beforeAt = before === undefined ? undefined : new Date(before);
    if (beforeAt !== undefined && Number.isNaN(beforeAt.getTime())) throw new BadRequestException('invalid before');
    // Both halves of the cursor or neither: `before` alone silently steps over rows sharing that millisecond.
    if ((before === undefined) !== (beforeId === undefined)) {
      throw new BadRequestException('paging needs both `before` and `beforeId`, or neither');
    }
    /**
     * The cursor's id half is checked against the shape `_id` REALLY holds, via the same rule the id is minted by.
     * The first version borrowed the ENDPOINT id's grammar, which is a different field: it admitted values `_id`
     * can never take, and a wrong-typed cursor half in Mongo matches nothing rather than erroring — a silently
     * short page instead of a 400.
     */
    if (beforeId !== undefined && !isCorrelationId(beforeId)) throw new BadRequestException('invalid beforeId');
    const n = limit === undefined ? undefined : Number(limit);
    /**
     * The BOUNDARY refuses a bad page size itself rather than leaning on the repository to do it.
     *
     * It checked only integer-ness, so `limit=0` reached the repository and became a 400 there — correct for a
     * caller, but it made this boundary's behaviour depend on a layer it should not need. A shared refusal table
     * (`DELIVERY_QUERY_REFUSALS`) found the divergence within minutes of existing: the dev mock refused zero
     * directly while this route only refused it by delegation (review, 2026-08-31).
     */
    if (n !== undefined && (!Number.isInteger(n) || n < 1)) throw new BadRequestException('invalid limit');
    /**
     * The checks above are the boundary's job. This catch exists because the REPOSITORY also defends its
     * contract, and if the two ever disagree the caller must still get the 400 their input earned rather than a
     * 500 from a layer they cannot see.
     *
     * `try`/`await`, not `.catch()`: a `.catch()` on the returned promise misses a throw that happens BEFORE the
     * promise exists. `listForOrg` is `async` today so it cannot throw synchronously — but that is a property of
     * the callee this boundary should not have to depend on (round 3).
     */
    try {
      return await this.deliveryLog.listForOrg(ctx, { endpointId, before: beforeAt, beforeId, limit: n });
    } catch (err) {
      throw err instanceof InvalidPagingError ? new BadRequestException(err.message) : err;
    }
  }

  @Post()
  @OrgRoles('org-admin')
  async create(@CurrentOrg() ctx: OrgContext, @Body() dto: CreateEventSourceDto): Promise<EventSourceCreatedV1> {
    try {
      return await this.sources.create(ctx, dto);
    } catch (err) {
      /**
       * The BOUNDARY decides the status, because only the boundary speaks HTTP. An account whose persisted state
       * contradicts itself is OUR fault, not the caller's — a 400 would tell a customer to fix something they
       * cannot see or reach. The message is replaced rather than forwarded: the internal one names the account's
       * shape, which is not a customer's business (§5.4).
       */
      if (err instanceof InconsistentAccountStateError) {
        // "support has been notified" would be a LIE: nothing on this path notifies anyone (review, 2026-08-31).
        // A message that promises an action nobody takes is worse than a bare failure — it stops the customer
        // doing the one thing that would actually get it looked at.
        throw new InternalServerErrorException('this account cannot own an event source; please contact support');
      }
      throw err;
    }
  }

  @Post(':id/rotate-key')
  @OrgRoles('org-admin')
  rotate(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<EventSourceCreatedV1> {
    return this.sources.rotateKey(ctx, id);
  }

  @Post(':id/disable')
  @OrgRoles('org-admin')
  disable(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<EventSourceView> {
    return this.sources.disable(ctx, id);
  }
}
