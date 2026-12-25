using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using Amazon.CostExplorer;
using Amazon.CostExplorer.Model;
using Amazon.Runtime;
using AwsAdapter.Secrets;

namespace AwsAdapter.Aws;

/// <summary>An elapsed part of one UTC calendar month: start inclusive, end exclusive, both yyyy-MM-dd (aws-cost-snapshot.ts AwsCostWindow).</summary>
public sealed record CostWindow(string Start, string EndExclusive);

public sealed record CostPrepared(string Token, string PreparedAt);

/// <summary>
/// One cost dispatch answer. Same outcomes as <see cref="DispatchAnswer"/>; `accepted` carries the Cost Explorer response,
/// reduced to the members the API's awsManagedCostSnapshot reads (it stays the one place that decides what a response
/// means). `rejected` = AWS definitely refused cost access (reason cost-forbidden).
/// </summary>
public sealed record CostDispatchAnswer(string Outcome, string? Reason = null, Dictionary<string, object?>? Response = null);

/// <summary>
/// Slice 3: the billing trust check and the paid Cost Explorer query as prepare → (API fence) → dispatch. Port of
/// aws-cost-sdk.ts. The API keeps the paid-query allowance, its consent and its records; the adapter re-checks the binding,
/// builds the query from the binding alone (no caller-chosen view, page token, grouping or retry), and sends it at most
/// once per dispatch identity. Prepare and trust verification never call Cost Explorer.
/// </summary>
public sealed class CostService(IdentityChain identity, ICostClients clients, AdapterSecrets secrets, TimeProvider clock, DispatchMemory memory)
{
    private readonly PrepareTokens tokens = new(secrets, clock);
    private static readonly Regex ExternalId = new("^[a-f0-9]{64}$", RegexOptions.CultureInvariant);
    private static readonly Regex IdPart = new("^[A-Za-z0-9_-]{1,64}$", RegexOptions.CultureInvariant);
    private static readonly Regex Day = new(@"^\d{4}-\d{2}-\d{2}$", RegexOptions.CultureInvariant);
    /// <summary>aws-cost-sdk.ts: a 4xx with one of these names is a definite refusal (cost-forbidden); anything else after the send is unknown.</summary>
    private static readonly string[] Rejected = ["AccessDenied", "AccessDeniedException", "UnauthorizedException"];

    /// <summary>Proves the separate billing role and its enforced ExternalId; never a billed query (aws-cost-sdk.ts verifyTrust).</summary>
    public Task<object> VerifyTrust(CustomerBinding b, string nonce, CancellationToken ct)
    {
        CheckBinding(b, nonce);
        return identity.WithCustomerCredentials(b, true, ControlPolicies.Billing(b), (_, _) => Task.FromResult((object)new { verified = true }), ct);
    }

    public Task<CostPrepared> Prepare(CustomerBinding b, string nonce, CostWindow window, DispatchIdentity dispatch, string? generation, CancellationToken ct)
    {
        CheckBinding(b, nonce); CheckWindow(window); CheckDispatch(dispatch);
        return identity.WithCustomerCredentials(b, false, ControlPolicies.Billing(b), (_, _) =>
        {
            var preparedAt = clock.GetUtcNow();
            return Task.FromResult(new CostPrepared(tokens.Sign(Facts(b, nonce, window, dispatch, generation), preparedAt), PrepareTokens.Iso(preparedAt)));
        }, ct);
    }

    public async Task<CostDispatchAnswer> Dispatch(CustomerBinding b, string nonce, CostWindow window, DispatchIdentity dispatch, string? generation, string token, CancellationToken ct)
    {
        if (memory.Seen(dispatch)) return new CostDispatchAnswer("duplicate-dispatch"); // before any shape refusal (slice 2 review R1)
        try { CheckBinding(b, nonce); CheckWindow(window); CheckDispatch(dispatch); }
        catch (AdapterException e) { return NotSent(e.Code); } // a request that cannot be served was definitely not sent
        if (memory.Claim(dispatch) is { } refused) return new CostDispatchAnswer(refused.Outcome, refused.Reason);
        var sent = false;
        try
        {
            if (tokens.Verify(token) is not { } prepared) return NotSent("prepare-invalid");
            if (tokens.Expired(prepared.PreparedAt)) return NotSent("prepare-expired");
            return await identity.WithCustomerCredentials(b, false, ControlPolicies.Billing(b), async (credentials, _) =>
            {
                if (!PrepareTokens.Matches(Facts(b, nonce, window, dispatch, generation), prepared.DigestHex)) return NotSent("facts-changed");
                if (tokens.Expired(prepared.PreparedAt)) return NotSent("prepare-expired");
                using var ce = clients.CostNoRetry(credentials);
                sent = true; // from here on, no failure may ever be reported as not-sent
                return await Send(ce, b.AccountId, nonce, window);
            }, ct);
        }
        catch (Exception) when (sent) { return Unknown(); }
        catch (AdapterException e) { return NotSent(e.Code); }
        catch (Exception) when (!ct.IsCancellationRequested) { return NotSent("adapter-error"); }
    }

    /// <summary>The one billed request. No retry, never cancelled once it may be on the wire; nothing but the reduction runs after it.</summary>
    private static async Task<CostDispatchAnswer> Send(ICostPort ce, string accountId, string nonce, CostWindow window)
    {
        GetCostAndUsageResponse? response;
        try { response = await ce.GetCostAndUsageAsync(Query(accountId, nonce, window), CancellationToken.None); }
        catch (AmazonServiceException e) when ((int)e.StatusCode is >= 400 and < 500 && Rejected.Contains(e.ErrorCode))
        {
            return new CostDispatchAnswer("rejected", "cost-forbidden");
        }
        catch (Exception) { return Unknown(); }
        return response is null ? Unknown() : new CostDispatchAnswer("accepted", Response: Reduce(response));
    }

    /// <summary>
    /// awsManagedCostQuery + the server-derived primary view: one account, both exact ownership tags, monthly unblended cost.
    /// Every value comes from the checked binding and window; the caller cannot add a page token, a grouping or another view.
    /// </summary>
    public static GetCostAndUsageRequest Query(string accountId, string nonce, CostWindow window) => new()
    {
        TimePeriod = new DateInterval { Start = window.Start, End = window.EndExclusive },
        Granularity = Granularity.MONTHLY,
        Metrics = ["UnblendedCost"],
        Filter = new Expression
        {
            And =
            [
                new Expression { Dimensions = new DimensionValues { Key = Dimension.LINKED_ACCOUNT, Values = [accountId] } },
                new Expression { Tags = new TagValues { Key = OwnershipNames.For(nonce)!.ManagedBy, Values = [OwnershipNames.For(nonce)!.ManagedValue], MatchOptions = ["EQUALS", "CASE_SENSITIVE"] } },
                new Expression { Tags = new TagValues { Key = OwnershipNames.For(nonce)!.Owner, Values = [nonce], MatchOptions = ["EQUALS", "CASE_SENSITIVE"] } },
            ],
        },
        BillingViewArn = $"arn:aws:billing::{accountId}:billingview/primary",
    };

    /// <summary>
    /// The members awsManagedCostSnapshot reads, with the SDK's names, so the API applies its unchanged rule: a page token or
    /// a grouping present (whatever its content), at most two result rows (it accepts exactly one), each row's period, the
    /// UnblendedCost total and the estimated flag. Oversized strings are replaced by a value the rule refuses.
    /// </summary>
    public static Dictionary<string, object?> Reduce(GetCostAndUsageResponse r)
    {
        var o = new Dictionary<string, object?>();
        if (r.ResultsByTime is { } rows) o["ResultsByTime"] = rows.Take(2).Select(Row).ToList();
        if (r.NextPageToken is not null) o["NextPageToken"] = "present";
        if (r.GroupDefinitions is { } groups) o["GroupDefinitions"] = groups.Take(2).Select(_ => new Dictionary<string, object?>()).ToList();
        return o;
    }

    private static Dictionary<string, object?> Row(ResultByTime? row)
    {
        var o = new Dictionary<string, object?>();
        if (row is null) return o;
        if (row.TimePeriod is { } p) o["TimePeriod"] = new Dictionary<string, object?> { ["Start"] = Bounded(p.Start, 32), ["End"] = Bounded(p.End, 32) };
        if (row.Total is { } total)
            o["Total"] = total.TryGetValue("UnblendedCost", out var m) && m is not null
                ? new Dictionary<string, object?> { ["UnblendedCost"] = new Dictionary<string, object?> { ["Amount"] = Bounded(m.Amount, 128), ["Unit"] = Bounded(m.Unit, 16) } }
                : new Dictionary<string, object?>();
        if (row.Groups is { } g) o["Groups"] = g.Take(2).Select(_ => new Dictionary<string, object?>()).ToList();
        if (row.Estimated is { } e) o["Estimated"] = e;
        return o;
    }

    private static string? Bounded(string? v, int max) => v is null ? null : v.Length <= max ? v : "invalid";

    // ─────────────────────────── checks ───────────────────────────

    /// <summary>The billing role of this connection only (aws-cost-sdk.ts controlled()): the billing prefix of the code's generation plus the connection id, a 64-hex ExternalId, the ownership nonce.</summary>
    private static void CheckBinding(CustomerBinding b, string nonce)
    {
        if (b is null || b.ConnectionId is null || b.AccountId is null || OwnershipNames.For(nonce) is not { } names
            || b.ExternalId is null || !ExternalId.IsMatch(b.ExternalId)
            || b.RoleArn != OwnershipNames.RoleArn(names.BillingRole, b))
            throw new AdapterException(403, "billing-trust-unverified", "A separate active AWS billing trust binding is required.");
    }

    /// <summary>windowValid + "only elapsed billing periods" (aws-cost-snapshot.ts, aws-cost-sdk.ts): real dates, start before end, one UTC month, end not after today.</summary>
    private void CheckWindow(CostWindow? w)
    {
        if (w is null || !Date(w.Start, out var start) || !Date(w.EndExclusive, out var end) || start >= end
            || start.ToString("yyyy-MM", CultureInfo.InvariantCulture) != end.AddDays(-1).ToString("yyyy-MM", CultureInfo.InvariantCulture)
            || end > DateOnly.FromDateTime(clock.GetUtcNow().UtcDateTime))
            throw new AdapterException(400, "bad-request", "Invalid cost window");
    }

    private static bool Date(string? v, out DateOnly d)
    {
        d = default;
        return v is not null && Day.IsMatch(v) && DateOnly.TryParseExact(v, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out d);
    }

    private static void CheckDispatch(DispatchIdentity? d)
    {
        if (d is null || d.OrgId is null || d.RecordId is null || !IdPart.IsMatch(d.OrgId) || !IdPart.IsMatch(d.RecordId) || d.Phase != "cost")
            throw new AdapterException(400, "bad-request", "Invalid dispatch identity");
    }

    /// <summary>
    /// What prepare and dispatch must agree on. Everything is request-derived (cost has no box to re-read): the binding, the
    /// identity-chain region, the window, the dispatch identity and the fixed query shape. The identity chain itself is
    /// re-run by dispatch, so a role or trust that changed since prepare refuses there.
    /// </summary>
    private static string Facts(CustomerBinding b, string nonce, CostWindow w, DispatchIdentity d, string? generation) =>
        JsonSerializer.Serialize(new object?[] { b.ConnectionId, generation, b.AccountId, b.RoleArn, PrepareTokens.Digest(b.ExternalId), b.Regions?.FirstOrDefault(),
            nonce, w.Start, w.EndExclusive, d.OrgId, d.RecordId, d.Phase, PrepareTokens.Digest("cost|MONTHLY|UnblendedCost|primary-billing-view") });

    private static CostDispatchAnswer NotSent(string reason) => new("not-sent", reason);
    private static CostDispatchAnswer Unknown() => new("outcome-unknown", "cost-query-outcome-unknown");
}
