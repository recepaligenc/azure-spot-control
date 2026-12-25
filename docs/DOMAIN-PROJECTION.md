# M6 domain event consumer

M8 publishes to `idlezero.domain-events.v1`; the default-off M6 consumer uses group
`idlezero.m6.domain-projection.v1`. Enable with `DOMAIN_CONSUMER_ENABLED=true` and
explicit `DOMAIN_KAFKA_BROKERS`. It uses the existing local Kafka and Mongo services.
No additional paid service, credential issuance or grant expansion is performed.

The Kafka key, orgId/eventId headers and strict event payload must agree. The
consumer independently checks the active organization and current M8 domain,
account and host revision records. Event payloads never supply routing addresses.
A per-event Mongo ledger and host projection commit in one transaction. Only then
is the Kafka offset committed. Delivery remains at least once; repeated event IDs
with the same payload have one effect. Changed payloads under an existing ID are
rejected. Ordering and deduplication records have no TTL.

Ownership epochs and host revisions fence delayed events. Unverified ownership
closes projected routing; future mappings stay disabled until exactly matching
verified ownership. Old mappings cannot undo an unmap. A failed new authoritative
mapping disables the older route and requires prerequisite repair plus audited
operator replay. No safe address or signing identity means no enabled route.

Cloud materialization reads the account-scoped VM and NIC, checks the mirrored VM
instance identity and managed ownership tags, and uses only cloud-reported private
addresses inside independent account policy. Existing account `wifConfig` must
carry `vnetCidrs`, optional `upstreamPorts`, and explicit
`domainUpstream: {scheme: "http" | "https", port: number}`. This policy does not
supply an address. An existing enabled `activator_keys` row must bind its kid to
this organization/account and contain usable signing material and revocation epoch.
The consumer neither creates keys nor changes policy automatically.

Operators use `GET /api/v1/mt/domain-projection` for pending/quarantined counts and
sanitized failed IDs, codes and revisions. Permanent failures create a health
notification. Repair the prerequisite, then
`POST /api/v1/mt/domain-projection/:id/retry` with the current `revision` and a
nonempty `reason`; normal authenticated org-admin/operator session and CSRF apply.
Stale revisions return 409, absent/foreign IDs 404. Replay and its actor/reason
audit commit together. Transient failures keep exponential retry state across
restart. Invalid/unattributable Kafka ingress stores only topic/partition/offset,
a hash ID and a fixed code in the global rejection ledger; no raw body is stored.

Verification uses a disposable Mongo replica set and an explicitly selected
isolated broker (`M6_TEST_KAFKA_BROKER`). The E2E fixture controls cloud-read material;
it proves real Kafka/Mongo effects, ordering, rollback, restart, HTTP authorization,
and replay, not actual cloud routing. Materializer unit tests independently cover
VM identity, scope, existing key and unsafe address rejection. Never run these
fixtures against a shared business topic/group.
