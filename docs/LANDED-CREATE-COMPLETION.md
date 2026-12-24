# Completing an incomplete landed create

An existing box may be usable while its create attempt still lists unconfirmed
parts. An organization administrator can use either action on the unresolved
attempt banner or resumed create journal:

1. **Verify completion in Azure** reads the original VM instance and the exact
   intended resource graph afresh. The original OS disk unique ID and the kept
   data disk unique ID must match, disks must be attached to that VM, and linked
   NIC/security/public-IP resources must match their scoped intended identities.
   Missing, changed, denied or unreadable evidence leaves the attempt open.
2. **Accept completion yourself…** shows a fresh list of the unconfirmed parts and
   requires a reason. This records an operator attestation and retains the accepted
   unverified parts as provenance. It does not manufacture technical observations.

Both actions change application bookkeeping only. Azure resources remain unchanged.
The attempt's reserved template reference is consumed for the landed box and its
own disk hold is released. The original create admission settles as managed.
Journal closure, reference/hold settlement, admission and actor/provenance audit
commit in one Mongo transaction. An audit failure rolls everything back.

The confirmation binds the exact VM/creation identity, request/hash, manifest,
hold and unconfirmed parts shown to the operator. Changed state returns 409 and
requires a fresh review. The same confirmation is idempotent; different reasons
or closure kinds cannot overwrite the first provenance. A hold belonging to a
different attempt cannot be released. Another organization's request is 404;
non-admins are refused; normal session authentication, CSRF and strict JSON apply.

`GET /api/mt/vms/attempts/:requestId` includes `completionRevision` while incomplete.
Submit it to `POST .../verify-complete`, or to `POST .../attest-complete` with
`reason`. Once complete, status includes `resolvedBy` and `completion`, distinguishing
`technical-verified` from `operator-attested`. Replaying the original create then
returns the existing box instead of starting another create.

These actions do not delete resources, reduce their Azure charges or prove a
real paid attach operation was exercised. The mocked UI profile keeps unreadable
technical evidence open and supports explicit attestation; it never contacts Azure.
