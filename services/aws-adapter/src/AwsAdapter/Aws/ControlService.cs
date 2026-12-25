using System.Text.Json;
using System.Text.RegularExpressions;
using Amazon.EC2.Model;
using Amazon.Runtime;
using AwsAdapter.Secrets;

namespace AwsAdapter.Aws;

/// <summary>Who a dispatch is for: (organisation, safety-record id, phase) — plan §3.1.</summary>
public sealed record DispatchIdentity(string OrgId, string RecordId, string Phase);

public sealed record TagValue(string Key, string Value);

/// <summary>What prepare saw. The token binds these facts to the request; dispatch compares them field by field (plan §3.2).</summary>
public sealed record PowerPrepared(string Token, string PreparedAt, bool AlreadyDesired, string State, List<TagValue>? IntentTags);
public sealed record IntentPrepared(string Token, string PreparedAt, List<TagValue> IntentTags);
public sealed record IntentObserved(List<TagValue> IntentTags, string State, string ObservedAt);

/// <summary>
/// One dispatch answer (plan §3): accepted / observed (sent, or already as wanted), rejected (AWS refused), not-sent (the
/// adapter stopped before sending), duplicate-dispatch (this identity was already dispatched; proves nothing about the
/// first), outcome-unknown (the request may have reached AWS but no readable receipt came back).
/// </summary>
public sealed record DispatchAnswer(string Outcome, string? State = null, string? Reason = null);

/// <summary>
/// Slice 2: power (start/stop) and schedule-intent tag writes, as prepare → (API fence) → dispatch. Ports of
/// aws-control-sdk.ts, aws-schedule-sdk.ts and aws-owned-instance.ts. The API keeps the authority over who may act on which
/// record; the adapter re-runs every pre-send check of today's code on a fresh read before any write.
/// </summary>
public sealed class ControlService(IdentityChain identity, IAwsClients clients, AdapterSecrets secrets, TimeProvider clock, DispatchMemory memory)
{
    public static readonly TimeSpan PrepareLifetime = PrepareTokens.Lifetime;
    private readonly PrepareTokens tokens = new(secrets, clock);
    private static readonly Regex Target = new(@"^arn:aws:ec2:([a-z0-9-]+):([0-9]{12}):instance\/(i-[0-9a-f]{1,32})$", RegexOptions.CultureInvariant);
    private static readonly Regex SpotRequestId = new("^sir-[a-z0-9]{1,64}$", RegexOptions.CultureInvariant);
    private static readonly Regex TypeName = new(@"^[a-z0-9][a-z0-9-]*\.[a-z0-9]+$", RegexOptions.CultureInvariant);
    private static readonly Regex ExternalId = new("^[a-f0-9]{64}$", RegexOptions.CultureInvariant);
    private static readonly Regex Controller = new("fleet|autoscaling|eks:cluster", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
    private static readonly Regex IdPart = new("^[A-Za-z0-9_-]{1,64}$", RegexOptions.CultureInvariant);
    private static readonly string[] PowerRejected = ["UnauthorizedOperation", "AccessDenied", "AccessDeniedException", "IncorrectInstanceState", "InvalidInstanceID.NotFound", "UnsupportedOperation"];
    private static readonly string[] IntentRejected = ["UnauthorizedOperation", "AccessDenied", "AccessDeniedException", "InvalidInstanceID.NotFound", "TagLimitExceeded", "InvalidParameterValue"];

    private enum Role { Control, Schedule }
    private sealed record Scope(string Region, string InstanceId);
    private sealed record Owned(Instance Instance, SpotInstanceRequest Request);

    // ───────────────────────────── power ─────────────────────────────

    /// <summary>DryRun start and stop on this owned VM: proves permission, never a power transition (aws-control-sdk.ts verifyControl).</summary>
    public Task<object> VerifyPower(CustomerBinding b, string nonce, string resourceId, CancellationToken ct)
    {
        var scope = CheckScope(b, nonce, resourceId, Role.Control);
        return identity.WithCustomerCredentials(b, true, ControlPolicies.Control(b, nonce, resourceId), async (credentials, token) =>
        {
            using var ec2 = clients.Ec2NoRetry(credentials, scope.Region);
            await Fresh(() => PowerChecks(ec2, b, nonce, scope, "stop", token));
            foreach (var start in new[] { true, false })
            {
                var verified = false;
                try
                {
                    if (start) await ec2.StartInstancesAsync(new StartInstancesRequest { InstanceIds = [scope.InstanceId], DryRun = true }, token);
                    else await ec2.StopInstancesAsync(new StopInstancesRequest { InstanceIds = [scope.InstanceId], DryRun = true }, token);
                }
                catch (AmazonServiceException e) { verified = e.ErrorCode == "DryRunOperation"; }
                catch (Exception) when (!ct.IsCancellationRequested) { }
                if (!verified) throw new AdapterException(403, "control-permission-unverified", "AWS control dry-run permission was not verified.");
            }
            return (object)new { verified = true };
        }, ct);
    }

    public Task<PowerPrepared> PreparePower(CustomerBinding b, string nonce, string resourceId, string action, bool intentGuard, DispatchIdentity dispatch, string? generation, CancellationToken ct)
    {
        var scope = CheckScope(b, nonce, resourceId, Role.Control);
        CheckAction(action); CheckDispatch(dispatch, "power");
        return identity.WithCustomerCredentials(b, false, ControlPolicies.Control(b, nonce, resourceId), async (credentials, token) =>
        {
            using var ec2 = clients.Ec2NoRetry(credentials, scope.Region);
            var (owned, alreadyDesired, protection) = await Fresh(() => PowerChecks(ec2, b, nonce, scope, action, token));
            var tags = intentGuard ? IntentTags(owned.Instance) : null;
            var preparedAt = clock.GetUtcNow();
            var facts = PowerFacts(b, scope, nonce, generation, dispatch, action, intentGuard, owned, protection, tags);
            return new PowerPrepared(Sign(facts, preparedAt), Iso(preparedAt), alreadyDesired, owned.Instance.State!.Name!.Value, tags);
        }, ct);
    }

    public async Task<DispatchAnswer> DispatchPower(CustomerBinding b, string nonce, string resourceId, string action, bool intentGuard, DispatchIdentity dispatch, string? generation, string token, CancellationToken ct)
    {
        if (memory.Seen(dispatch)) return new DispatchAnswer("duplicate-dispatch"); // before any shape refusal (review R1)
        Scope scope;
        try { scope = CheckScope(b, nonce, resourceId, Role.Control); CheckAction(action); CheckDispatch(dispatch, "power"); }
        catch (AdapterException e) { return NotSent(e.Code); } // a request that cannot be served was definitely not sent
        if (memory.Claim(dispatch) is { } refused) return refused;
        var sent = false;
        try
        {
            if (Verify(token) is not { } prepared) return NotSent("prepare-invalid");
            if (Expired(prepared.PreparedAt)) return NotSent("prepare-expired");
            return await identity.WithCustomerCredentials(b, false, ControlPolicies.Control(b, nonce, resourceId), async (credentials, ctoken) =>
            {
                using var ec2 = clients.Ec2NoRetry(credentials, scope.Region);
                var (owned, alreadyDesired, protection) = await Fresh(() => PowerChecks(ec2, b, nonce, scope, action, ctoken));
                var facts = PowerFacts(b, scope, nonce, generation, dispatch, action, intentGuard, owned, protection, intentGuard ? IntentTags(owned.Instance) : null);
                if (!FixedTimeEquals(facts, prepared.DigestHex)) return NotSent("facts-changed");
                if (Expired(prepared.PreparedAt)) return NotSent("prepare-expired");
                if (alreadyDesired) return new DispatchAnswer("observed", action == "start" ? "running" : "stopped");
                sent = true; // from here on, no failure may ever be reported as not-sent
                return await SendPower(ec2, scope.InstanceId, action);
            }, ct);
        }
        catch (Exception) when (sent) { return Unknown("power-outcome-unknown"); }
        catch (AdapterException e) { return NotSent(e.Code); }
        catch (Exception) when (!ct.IsCancellationRequested) { return NotSent("adapter-error"); }
    }

    /// <summary>The one power write. No retry; nothing but the receipt check runs after it.</summary>
    private static async Task<DispatchAnswer> SendPower(IEc2Port ec2, string instanceId, string action)
    {
        List<InstanceStateChange>? rows;
        try
        {
            // Never cancelled: once the request may be on the wire, abandoning it only loses the receipt.
            rows = action == "start"
                ? (await ec2.StartInstancesAsync(new StartInstancesRequest { InstanceIds = [instanceId] }, CancellationToken.None))?.StartingInstances
                : (await ec2.StopInstancesAsync(new StopInstancesRequest { InstanceIds = [instanceId] }, CancellationToken.None))?.StoppingInstances;
        }
        catch (AmazonServiceException e) when ((int)e.StatusCode is >= 400 and < 500 && PowerRejected.Contains(e.ErrorCode))
        {
            return new DispatchAnswer("rejected", Reason: "provider-rejected");
        }
        catch (Exception) { return Unknown("power-outcome-unknown"); }
        var state = rows is { Count: 1 } && rows[0]?.InstanceId == instanceId ? rows[0].CurrentState?.Name?.Value : null;
        string[] allowed = action == "start" ? ["pending", "running"] : ["stopping", "stopped"];
        return state is not null && allowed.Contains(state)
            ? new DispatchAnswer("accepted", state)
            : Unknown("power-outcome-unknown");
    }

    /// <summary>readOwnedAwsInstance + withPower's state, request-state and stop-protection checks (aws-control-sdk.ts:40-49).</summary>
    private static async Task<(Owned, bool, bool?)> PowerChecks(IEc2Port ec2, CustomerBinding b, string nonce, Scope scope, string action, CancellationToken ct)
    {
        var owned = await ReadOwned(ec2, b, nonce, scope, ct);
        var state = owned.Instance.State?.Name?.Value;
        var desired = action == "start" ? "running" : "stopped";
        var alreadyDesired = state == desired;
        if (!alreadyDesired)
        {
            if (action == "start" && (state != "stopped" || owned.Request.State?.Value != "disabled" || owned.Request.Status?.Code != "instance-stopped-by-user")) throw Refuse("manual-stop-required");
            if (action == "stop" && (state != "running" || owned.Request.State?.Value != "active" || owned.Request.Status?.Code != "fulfilled")) throw Refuse("running-request-required");
        }
        bool? protection = null;
        if (action == "stop" && !alreadyDesired)
        {
            var a = await ec2.DescribeInstanceAttributeAsync(new DescribeInstanceAttributeRequest { InstanceId = scope.InstanceId, Attribute = "disableApiStop" }, ct);
            if (a?.InstanceAttribute?.InstanceId != scope.InstanceId || a.InstanceAttribute.DisableApiStop != false) throw Refuse("stop-protection-unverified");
            protection = false;
        }
        return (owned, alreadyDesired, protection);
    }

    // ──────────────────────────── schedule ────────────────────────────

    /// <summary>DryRun CreateTags of every intent key on this owned VM (aws-schedule-sdk.ts verifySchedule).</summary>
    public Task<object> VerifySchedule(CustomerBinding b, string nonce, string resourceId, CancellationToken ct)
    {
        var scope = CheckScope(b, nonce, resourceId, Role.Schedule);
        return identity.WithCustomerCredentials(b, true, ControlPolicies.Schedule(b, nonce, resourceId), async (credentials, token) =>
        {
            using var ec2 = clients.Ec2NoRetry(credentials, scope.Region);
            await Fresh(() => ReadOwned(ec2, b, nonce, scope, token));
            var verified = false;
            try
            {
                await ec2.CreateTagsAsync(new CreateTagsRequest { Resources = [scope.InstanceId], Tags = ControlPolicies.IntentKeys.Select(k => new Tag(k, "")).ToList(), DryRun = true }, token);
            }
            catch (AmazonServiceException e) { verified = e.ErrorCode == "DryRunOperation"; }
            catch (Exception) when (!ct.IsCancellationRequested) { }
            if (!verified) throw new AdapterException(403, "intent-permission-unverified", "AWS intent-tag permission was not verified");
            return (object)new { verified = true };
        }, ct);
    }

    /// <summary>The intent tags (every case alias, so the API's strict parser sees ambiguity) and the power state.</summary>
    public Task<IntentObserved> ObserveSchedule(CustomerBinding b, string nonce, string resourceId, CancellationToken ct)
    {
        var scope = CheckScope(b, nonce, resourceId, Role.Schedule);
        return identity.WithCustomerCredentials(b, false, ControlPolicies.Schedule(b, nonce, resourceId), async (credentials, token) =>
        {
            using var ec2 = clients.Ec2NoRetry(credentials, scope.Region);
            var owned = await Fresh(() => ReadOwned(ec2, b, nonce, scope, token));
            return new IntentObserved(IntentTags(owned.Instance), owned.Instance.State?.Name?.Value ?? "unknown", Iso(clock.GetUtcNow()));
        }, ct);
    }

    public Task<IntentPrepared> PrepareIntent(CustomerBinding b, string nonce, string resourceId, Dictionary<string, string> patch, DispatchIdentity dispatch, string? generation, CancellationToken ct)
    {
        var scope = CheckScope(b, nonce, resourceId, Role.Schedule);
        CheckPatch(patch); CheckDispatch(dispatch, "intent");
        return identity.WithCustomerCredentials(b, false, ControlPolicies.Schedule(b, nonce, resourceId), async (credentials, token) =>
        {
            using var ec2 = clients.Ec2NoRetry(credentials, scope.Region);
            var owned = await Fresh(() => IntentChecks(ec2, b, nonce, scope, patch, token));
            var tags = IntentTags(owned.Instance);
            var preparedAt = clock.GetUtcNow();
            return new IntentPrepared(Sign(IntentFacts(b, scope, nonce, generation, dispatch, patch, tags), preparedAt), Iso(preparedAt), tags);
        }, ct);
    }

    public async Task<DispatchAnswer> DispatchIntent(CustomerBinding b, string nonce, string resourceId, Dictionary<string, string> patch, DispatchIdentity dispatch, string? generation, string token, CancellationToken ct)
    {
        if (memory.Seen(dispatch)) return new DispatchAnswer("duplicate-dispatch"); // before any shape refusal (review R1)
        Scope scope;
        try { scope = CheckScope(b, nonce, resourceId, Role.Schedule); CheckPatch(patch); CheckDispatch(dispatch, "intent"); }
        catch (AdapterException e) { return NotSent(e.Code); } // a request that cannot be served was definitely not sent
        if (memory.Claim(dispatch) is { } refused) return refused;
        var sent = false;
        try
        {
            if (Verify(token) is not { } prepared) return NotSent("prepare-invalid");
            if (Expired(prepared.PreparedAt)) return NotSent("prepare-expired");
            return await identity.WithCustomerCredentials(b, false, ControlPolicies.Schedule(b, nonce, resourceId), async (credentials, ctoken) =>
            {
                using var ec2 = clients.Ec2NoRetry(credentials, scope.Region);
                var owned = await Fresh(() => IntentChecks(ec2, b, nonce, scope, patch, ctoken));
                var tags = IntentTags(owned.Instance);
                if (!FixedTimeEquals(IntentFacts(b, scope, nonce, generation, dispatch, patch, tags), prepared.DigestHex)) return NotSent("facts-changed");
                if (Expired(prepared.PreparedAt)) return NotSent("prepare-expired");
                if (patch.All(p => tags.Count(t => t.Key == p.Key) == 1 && tags.Single(t => t.Key == p.Key).Value == p.Value)) return new DispatchAnswer("observed");
                sent = true; // from here on, no failure may ever be reported as not-sent
                try
                {
                    await ec2.CreateTagsAsync(new CreateTagsRequest { Resources = [scope.InstanceId], Tags = patch.OrderBy(p => p.Key, StringComparer.Ordinal).Select(p => new Tag(p.Key, p.Value)).ToList() }, CancellationToken.None);
                    return new DispatchAnswer("accepted"); // accepted is not a later authoritative read-back
                }
                catch (AmazonServiceException e) when ((int)e.StatusCode is >= 400 and < 500 && IntentRejected.Contains(e.ErrorCode))
                {
                    return new DispatchAnswer("rejected", Reason: "intent-provider-rejected");
                }
                catch (Exception) { return Unknown("intent-outcome-unknown"); }
            }, ct);
        }
        catch (Exception) when (sent) { return Unknown("intent-outcome-unknown"); }
        catch (AdapterException e) { return NotSent(e.Code); }
        catch (Exception) when (!ct.IsCancellationRequested) { return NotSent("adapter-error"); }
    }

    /// <summary>Ownership checks + the 50-tag limit (aws-schedule-sdk.ts:66-68). Intent writes do not get the power checks.</summary>
    private static async Task<Owned> IntentChecks(IEc2Port ec2, CustomerBinding b, string nonce, Scope scope, Dictionary<string, string> patch, CancellationToken ct)
    {
        var owned = await ReadOwned(ec2, b, nonce, scope, ct);
        var custom = new HashSet<string>(owned.Instance.Tags.Where(t => !t.Key.StartsWith("aws:", StringComparison.OrdinalIgnoreCase)).Select(t => t.Key), StringComparer.Ordinal);
        custom.UnionWith(patch.Keys);
        if (custom.Count > 50) throw new AdapterException(409, "intent-tag-limit", "AWS intent would exceed the instance tag limit");
        return owned;
    }

    private static void CheckPatch(Dictionary<string, string>? patch)
    {
        if (patch is null || patch.Count == 0 || patch.Any(p => !ControlPolicies.IntentKeys.Contains(p.Key) || p.Value is null || p.Value.Length > 256))
            throw new AdapterException(400, "bad-request", "Invalid AWS intent patch");
    }

    // ─────────────────────────── shared checks ───────────────────────────

    /// <summary>Port of aws-owned-instance.ts: ownership tags and nonce, no AWS controller, persistent spot on EBS, no local storage, a standalone persistent request.</summary>
    private static async Task<Owned> ReadOwned(IEc2Port ec2, CustomerBinding b, string nonce, Scope scope, CancellationToken ct)
    {
        var id = scope.InstanceId;
        var described = await ec2.DescribeInstancesAsync(new DescribeInstancesRequest { InstanceIds = [id] }, ct);
        if (!string.IsNullOrEmpty(described?.NextToken) || described?.Reservations is not { Count: 1 } || described.Reservations[0]?.OwnerId != b.AccountId
            || described.Reservations[0].Instances is not { Count: 1 } || described.Reservations[0].Instances[0]?.InstanceId != id) throw Refuse("instance-identity-unverified");
        var instance = described.Reservations[0].Instances[0];
        var tags = instance.Tags;
        if (tags is null || tags.Any(t => t is null || t.Key is null || t.Value is null)) throw Refuse("ownership-unverified");
        var names = OwnershipNames.For(nonce) ?? throw Refuse("ownership-unverified");
        foreach (var (key, expected) in new[] { (names.ManagedBy, names.ManagedValue), (names.Owner, nonce) })
        {
            var aliases = tags.Where(t => string.Equals(t.Key, key, StringComparison.OrdinalIgnoreCase)).ToList();
            if (aliases.Count != 1 || aliases[0].Key != key || aliases[0].Value != expected) throw Refuse("ownership-unverified");
        }
        // Any key of the other name generation means two claims on one machine: refused for everybody, equal owners included.
        if (tags.Any(t => names.Other.OwnKeys.Contains(t.Key, StringComparer.OrdinalIgnoreCase))) throw Refuse("ownership-unverified");
        if (tags.Any(t => t.Key.StartsWith("aws:", StringComparison.OrdinalIgnoreCase) && Controller.IsMatch(t.Key))) throw Refuse("controller-managed");
        if (instance.InstanceLifecycle?.Value != "spot" || instance.RootDeviceType?.Value != "ebs") throw Refuse("persistent-spot-required");
        var type = instance.InstanceType?.Value;
        if (type is null || !TypeName.IsMatch(type)) throw Refuse("instance-type-unverified");
        var types = await ec2.DescribeInstanceTypesAsync(new DescribeInstanceTypesRequest { InstanceTypes = [type] }, ct);
        if (!string.IsNullOrEmpty(types?.NextToken) || types?.InstanceTypes is not { Count: 1 } || types.InstanceTypes[0]?.InstanceType?.Value != type
            || types.InstanceTypes[0].InstanceStorageSupported != false || types.InstanceTypes[0].InstanceStorageInfo is not null) throw Refuse("local-storage-unverified");
        var requestId = instance.SpotInstanceRequestId;
        if (requestId is null || !SpotRequestId.IsMatch(requestId)) throw Refuse("spot-request-unverified");
        var requests = await ec2.DescribeSpotInstanceRequestsAsync(new DescribeSpotInstanceRequestsRequest { SpotInstanceRequestIds = [requestId] }, ct);
        if (!string.IsNullOrEmpty(requests?.NextToken) || requests?.SpotInstanceRequests is not { Count: 1 }) throw Refuse("spot-request-unverified");
        var request = requests.SpotInstanceRequests[0];
        if (request is null || request.SpotInstanceRequestId != requestId || request.InstanceId != id || request.Type?.Value != "persistent"
            || request.State?.Value is not ("active" or "disabled") || !string.IsNullOrEmpty(request.LaunchGroup) || !string.IsNullOrEmpty(request.AvailabilityZoneGroup))
            throw Refuse("standalone-persistent-request-required");
        return new Owned(instance, request);
    }

    /// <summary>Every tag whose key equals an intent key ignoring case, sorted, so prepare and dispatch compare the same list.</summary>
    private static List<TagValue> IntentTags(Instance instance) =>
        instance.Tags.Where(t => ControlPolicies.IntentKeys.Any(k => string.Equals(k, t.Key, StringComparison.OrdinalIgnoreCase)))
            .Select(t => new TagValue(t.Key, t.Value)).OrderBy(t => t.Key, StringComparer.Ordinal).ThenBy(t => t.Value, StringComparer.Ordinal).ToList();

    /// <summary>Shape checks the adapter repeats even though the API checked them (defence in depth): role name, ExternalId, nonce, target.</summary>
    private static Scope CheckScope(CustomerBinding b, string nonce, string resourceId, Role role)
    {
        if (b is null || b.ConnectionId is null || b.AccountId is null || OwnershipNames.For(nonce) is not { } names
            || b.ExternalId is null || !ExternalId.IsMatch(b.ExternalId)
            || b.RoleArn != OwnershipNames.RoleArn(role == Role.Control ? names.ControlRole : names.ScheduleRole, b))
            throw new AdapterException(403, role == Role.Control ? "control-not-verified" : "schedule-not-verified", "An active verified AWS binding is required.");
        var m = resourceId is { Length: <= 512 } ? Target.Match(resourceId) : Match.Empty;
        if (!m.Success || m.Groups[2].Value != b.AccountId || b.Regions is null || !b.Regions.Contains(m.Groups[1].Value))
            throw new AdapterException(400, "vm-out-of-scope", "Choose a VM in this connection scope");
        return new Scope(m.Groups[1].Value, m.Groups[3].Value);
    }

    private static void CheckAction(string action)
    {
        if (action is not ("start" or "stop")) throw new AdapterException(400, "bad-request", "Invalid power action");
    }

    private static void CheckDispatch(DispatchIdentity? d, string phase)
    {
        if (d is null || d.OrgId is null || d.RecordId is null || !IdPart.IsMatch(d.OrgId) || !IdPart.IsMatch(d.RecordId) || d.Phase != phase)
            throw new AdapterException(400, "bad-request", "Invalid dispatch identity");
    }

    /// <summary>A fresh-read failure keeps its refusal code; an AWS denial is permission-denied; anything else is unavailable.</summary>
    private static async Task<T> Fresh<T>(Func<Task<T>> read)
    {
        try { return await read(); }
        catch (AdapterException) { throw; }
        catch (OperationCanceledException) { throw; }
        catch (Exception e) { throw IdentityChain.Translate(e); }
    }

    private static AdapterException Refuse(string code) => new(409, code, "Fresh AWS evidence does not permit this action.");
    private static DispatchAnswer NotSent(string reason) => new("not-sent", Reason: reason);
    private static DispatchAnswer Unknown(string reason) => new("outcome-unknown", Reason: reason);

    // ─────────────────────────── fingerprint ───────────────────────────

    private static string PowerPayload(string action, bool intentGuard) => $"power|{action}|{(intentGuard ? "guard" : "noguard")}";
    private static string IntentPayload(Dictionary<string, string> patch) =>
        "intent|" + JsonSerializer.Serialize(patch.OrderBy(p => p.Key, StringComparer.Ordinal).Select(p => new[] { p.Key, p.Value }));

    private static string Common(CustomerBinding b, Scope scope, string nonce, string? generation, DispatchIdentity d, string payload) =>
        JsonSerializer.Serialize(new object?[] { b.ConnectionId, generation, b.AccountId, b.RoleArn, Digest(b.ExternalId), scope.Region, scope.InstanceId,
            nonce, d.OrgId, d.RecordId, d.Phase, Digest(payload) });

    private static string PowerFacts(CustomerBinding b, Scope scope, string nonce, string? generation, DispatchIdentity d, string action, bool guard, Owned o, bool? protection, List<TagValue>? tags) =>
        JsonSerializer.Serialize(new object?[] { Common(b, scope, nonce, generation, d, PowerPayload(action, guard)), action, o.Instance.State?.Name?.Value,
            o.Request.SpotInstanceRequestId, o.Request.State?.Value, o.Request.Status?.Code, protection, tags?.Select(t => new[] { t.Key, t.Value }) });

    private static string IntentFacts(CustomerBinding b, Scope scope, string nonce, string? generation, DispatchIdentity d, Dictionary<string, string> patch, List<TagValue> tags) =>
        JsonSerializer.Serialize(new object?[] { Common(b, scope, nonce, generation, d, IntentPayload(patch)), tags.Select(t => new[] { t.Key, t.Value }) });

    internal static string Digest(string value) => PrepareTokens.Digest(value);

    private PrepareTokens.Prepared? Verify(string? token) => tokens.Verify(token);
    private string Sign(string facts, DateTimeOffset preparedAt) => tokens.Sign(facts, preparedAt);
    private static bool FixedTimeEquals(string facts, string preparedDigestHex) => PrepareTokens.Matches(facts, preparedDigestHex);
    private bool Expired(DateTimeOffset preparedAt) => tokens.Expired(preparedAt);
    private static string Iso(DateTimeOffset t) => PrepareTokens.Iso(t);
}

/// <summary>
/// The dispatch identities this process has seen (plan §3.1). In memory, so the adapter runs as exactly one replica and a
/// restart clears it (residual recorded in the plan). Any second dispatch of a seen identity is refused, whatever its payload,
/// so "same identity, another payload" (§3.1, counter-example g) is refused by the same rule. Bounded: when full, every new
/// dispatch is refused as not-sent — failing closed instead of forgetting an identity that could then be replayed — and the
/// adapter logs it (warning at 90 %, error when full) so the refusals are diagnosable; a restart is the recovery.
/// </summary>
public sealed class DispatchMemory(int capacity = DispatchMemory.DefaultCapacity, ILogger<DispatchMemory>? log = null)
{
    public const int DefaultCapacity = 200_000;
    private readonly HashSet<string> seen = new(StringComparer.Ordinal);
    private readonly object gate = new();
    private bool warned, full;

    private static string Key(DispatchIdentity d) => $"{d.OrgId}\u0001{d.RecordId}\u0001{d.Phase}";

    /// <summary>
    /// Whether this identity was already dispatched, asked BEFORE a request is refused for its shape: a malformed repeat of an
    /// identity whose first dispatch may have been sent must answer duplicate-dispatch, never not-sent (review R1).
    /// </summary>
    public bool Seen(DispatchIdentity? d)
    {
        if (d?.OrgId is null || d.RecordId is null || d.Phase is null) return false;
        lock (gate) return seen.Contains(Key(d));
    }

    /// <summary>Null when this identity is new (and now remembered); otherwise the answer to give without any AWS call.</summary>
    public DispatchAnswer? Claim(DispatchIdentity d)
    {
        var key = Key(d);
        lock (gate)
        {
            if (seen.Contains(key)) return new DispatchAnswer("duplicate-dispatch");
            if (seen.Count >= capacity)
            {
                if (!full) { full = true; log?.LogError("dispatch-memory-full {Capacity}", capacity); }
                return new DispatchAnswer("not-sent", Reason: "dispatch-memory-full");
            }
            seen.Add(key);
            if (!warned && seen.Count * 10L >= capacity * 9L) { warned = true; log?.LogWarning("dispatch-memory-high {Count} {Capacity}", seen.Count, capacity); }
            return null;
        }
    }
}
