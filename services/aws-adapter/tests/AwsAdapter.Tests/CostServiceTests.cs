using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Amazon.CostExplorer;
using Amazon.CostExplorer.Model;
using Amazon.Runtime;
using Amazon.SecurityToken.Model;
using AwsAdapter.Aws;
using AwsAdapter.Secrets;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Xunit;

namespace AwsAdapter.Tests;

/// <summary>A Cost Explorer that records every request, the key of the client that sent it, and answers as the test says.</summary>
internal sealed class FakeCost : ICostClients
{
    public readonly List<(string key, GetCostAndUsageRequest request)> Requests = [];
    public int Clients, Disposed;
    public Action? OnDispose;
    /// <summary>Returns a response, null, or an exception to throw.</summary>
    public Func<string, GetCostAndUsageRequest, object?> Answer = (_, _) => CostServiceTests.Sample();

    public ICostPort CostNoRetry(AWSCredentials credentials)
    {
        Interlocked.Increment(ref Clients);
        return new P(this, credentials.GetCredentials().AccessKey);
    }

    private sealed class P(FakeCost f, string key) : ICostPort
    {
        public Task<GetCostAndUsageResponse> GetCostAndUsageAsync(GetCostAndUsageRequest request, CancellationToken ct)
        {
            lock (f.Requests) f.Requests.Add((key, request));
            var o = f.Answer(key, request);
            return o is Exception e ? Task.FromException<GetCostAndUsageResponse>(e) : Task.FromResult((GetCostAndUsageResponse)o!);
        }
        public void Dispose() { Interlocked.Increment(ref f.Disposed); f.OnDispose?.Invoke(); }
    }
}

/// <summary>
/// Slice 3 (plan §5 "Cost"): port of aws-cost-sdk.spec.ts onto prepare → dispatch. Trust verification and prepare never call
/// Cost Explorer; dispatch sends the server-built query at most once per dispatch identity; a changed fact, an expired or
/// foreign token, a changed trust or a malformed request is definitely not sent; anything that fails after the send is
/// outcome-unknown, never not-sent.
/// </summary>
public class CostServiceTests
{
    private const string Customer = FakeAws.Customer, Other = "222222222222";
    private static readonly string Id = ControlServiceTests.TestId, Nonce = ControlServiceTests.TestNonce, Ext = ControlServiceTests.TestExt;
    private static readonly string IdB = "cc" + new string('d', 24), NonceB = "n" + new string('b', 24), ExtB = new string('e', 64);
    private static readonly string AltExt = new string('c', 64), AltNonce = "n" + new string('c', 24);
    private static readonly CostWindow Window = new("2026-11-01", "2026-11-26"); // FixedClock: 2026-11-26T10:00Z, so the end is today
    private static readonly DispatchIdentity CostId = new("o1", "q1", "cost");

    private static CustomerBinding Bind(string role = "billing", string? ext = null, string? account = null, string? id = null, string[]? regions = null) =>
        new(id ?? Id, account ?? Customer, regions ?? ["eu-west-1"], $"arn:aws:iam::{account ?? Customer}:role/spot-{role}-{id ?? Id}", ext ?? Ext, FakeAws.VendorArn);

    internal static GetCostAndUsageResponse Sample(string amount = "12.34", string start = "2026-11-01", string end = "2026-11-26") => new()
    {
        ResultsByTime =
        [
            new ResultByTime
            {
                TimePeriod = new DateInterval { Start = start, End = end },
                Total = new Dictionary<string, MetricValue> { ["UnblendedCost"] = new MetricValue { Amount = amount, Unit = "USD" } },
                Groups = [], Estimated = true,
            },
        ],
        GroupDefinitions = [],
    };

    private static (CostService, FakeAws, ControlServiceTests.World, FakeCost, FixedClock) Service(DispatchMemory? memory = null)
    {
        var aws = new FakeAws();
        var w = ControlServiceTests.Wire(aws, "billing");
        w.Exts.Add(AltExt);
        var cost = new FakeCost();
        var clock = new FixedClock();
        return (Build(aws, cost, clock, memory ?? new DispatchMemory()), aws, w, cost, clock);
    }

    /// <summary>A CostService over a given fake and clock: a second one over the same world is an adapter restart.</summary>
    private static CostService Build(IAwsClients aws, ICostClients cost, TimeProvider clock, DispatchMemory memory, byte[]? macKey = null)
    {
        var fields = Adapter.Fields(vendor: true);
        var secrets = macKey is null ? AdapterSecrets.FromFields(fields)
            : AdapterSecrets.FromFields(new Dictionary<string, string>(fields) { ["SERVICE_CREDENTIAL"] = System.Text.Encoding.ASCII.GetString(macKey) });
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["VENDOR_ROLE_ARN"] = FakeAws.VendorArn }).Build();
        return new CostService(new IdentityChain(aws, secrets, config), cost, secrets, clock, memory);
    }

    private static List<AssumeRoleRequest> CustomerAssumes(FakeAws aws) => aws.AssumeRoles.Where(r => r.RoleArn != FakeAws.VendorArn).ToList();

    internal static string Json(object? o) => JsonSerializer.Serialize(o, new JsonSerializerOptions(JsonSerializerDefaults.Web));

    // ───────────────────────────── trust and the one billed request ─────────────────────────────

    [Fact]
    public async Task Trust_verification_proves_the_billing_role_and_its_enforced_external_id_and_never_calls_cost_explorer()
    {
        var (svc, aws, _, cost, _) = Service();
        Assert.Equal("""{"verified":true}""", Json(await svc.VerifyTrust(Bind(), Nonce, default)));
        var customer = CustomerAssumes(aws);
        Assert.Equal(new string?[] { Ext, null, Ext + "-invalid" }, customer.Select(r => r.ExternalId));
        Assert.All(customer, r => Assert.Equal($"arn:aws:iam::{Customer}:role/spot-billing-{Id}", r.RoleArn));
        Assert.Equal(ControlPolicies.Billing(Bind()), customer[0].Policy);
        Assert.Equal(0, cost.Clients);
    }

    [Fact]
    public async Task Prepare_makes_no_billed_call_and_dispatch_sends_the_exact_server_built_query_once()
    {
        var (svc, aws, _, cost, _) = Service();
        var p = await svc.Prepare(Bind(), Nonce, Window, CostId, "2", default);
        Assert.Equal("2026-11-26T10:00:00.000Z", p.PreparedAt);
        Assert.Equal(0, cost.Clients); // prepare never builds a Cost Explorer client

        var a = await svc.Dispatch(Bind(), Nonce, Window, CostId, "2", p.Token, default);
        Assert.Equal("accepted", a.Outcome);
        Assert.Null(a.Reason);
        var q = Assert.Single(cost.Requests).request;
        Assert.Equal(("2026-11-01", "2026-11-26"), (q.TimePeriod.Start, q.TimePeriod.End));
        Assert.Equal(Granularity.MONTHLY, q.Granularity);
        Assert.Equal(new[] { "UnblendedCost" }, q.Metrics);
        Assert.Equal($"arn:aws:billing::{Customer}:billingview/primary", q.BillingViewArn);
        Assert.Null(q.NextPageToken);
        Assert.True(q.GroupBy is null or { Count: 0 });
        Assert.Equal(3, q.Filter.And.Count);
        Assert.Equal(Dimension.LINKED_ACCOUNT, q.Filter.And[0].Dimensions.Key);
        Assert.Equal(new[] { Customer }, q.Filter.And[0].Dimensions.Values);
        Assert.Equal(("managedBy", "spot-gatekeeper"), (q.Filter.And[1].Tags.Key, Assert.Single(q.Filter.And[1].Tags.Values)));
        Assert.Equal(("spotOrg", Nonce), (q.Filter.And[2].Tags.Key, Assert.Single(q.Filter.And[2].Tags.Values)));
        Assert.All(q.Filter.And.Skip(1), e => Assert.Equal(new[] { "EQUALS", "CASE_SENSITIVE" }, e.Tags.MatchOptions));
        Assert.Equal((1, 1), (cost.Clients, cost.Disposed)); // one no-retry client, disposed
        Assert.All(CustomerAssumes(aws), r => Assert.Equal(ControlPolicies.Billing(Bind()), r.Policy));
        Assert.Equal(
            """{"ResultsByTime":[{"TimePeriod":{"Start":"2026-11-01","End":"2026-11-26"},"Total":{"UnblendedCost":{"Amount":"12.34","Unit":"USD"}},"Groups":[],"Estimated":true}],"GroupDefinitions":[]}""",
            Json(a.Response));
    }

    [Fact]
    public async Task A_second_generation_connection_is_billed_under_its_own_role_and_tag_names()
    {
        var (svc, _, w, cost, _) = Service();
        var nonce = "i" + new string('a', 24);
        w.CustomerRole = $"idlezero-billing-{Id}";
        var bind = Bind() with { RoleArn = $"arn:aws:iam::{Customer}:role/idlezero-billing-{Id}" };
        var p = await svc.Prepare(bind, nonce, Window, CostId, "2", default);
        Assert.Equal("accepted", (await svc.Dispatch(bind, nonce, Window, CostId, "2", p.Token, default)).Outcome);
        var q = Assert.Single(cost.Requests).request;
        Assert.Equal(("managedBy", "idlezero"), (q.Filter.And[1].Tags.Key, Assert.Single(q.Filter.And[1].Tags.Values)));
        Assert.Equal(("idlezeroOrg", nonce), (q.Filter.And[2].Tags.Key, Assert.Single(q.Filter.And[2].Tags.Values)));
    }

    // ───────────────────────────── every fact changed alone ─────────────────────────────

    public sealed record Call(CustomerBinding B, string Nonce, CostWindow Window, DispatchIdentity Id, string? Generation);

    public static TheoryData<string, Func<Call, Call>> FactFields() => new()
    {
        { "generation", c => c with { Generation = "3" } },
        { "generation dropped", c => c with { Generation = null } },
        { "window start", c => c with { Window = new CostWindow("2026-11-02", "2026-11-26") } },
        { "window end", c => c with { Window = new CostWindow("2026-11-01", "2026-11-25") } },
        { "another month", c => c with { Window = new CostWindow("2026-10-01", "2026-11-01") } },
        { "ownership nonce", c => c with { Nonce = AltNonce } },
        { "record id", c => c with { Id = c.Id with { RecordId = "q2" } } },
        { "organisation", c => c with { Id = c.Id with { OrgId = "o2" } } },
        { "external id", c => c with { B = c.B with { ExternalId = AltExt } } },
        { "region", c => c with { B = c.B with { Regions = ["us-east-1"] } } },
    };

    [Theory, MemberData(nameof(FactFields))]
    public async Task A_dispatch_whose_facts_differ_from_prepare_in_one_field_is_not_sent(string field, Func<Call, Call> change)
    {
        _ = field;
        var (svc, _, _, cost, _) = Service();
        var c = new Call(Bind(), Nonce, Window, CostId, "2");
        var p = await svc.Prepare(c.B, c.Nonce, c.Window, c.Id, c.Generation, default);
        var d = change(c);
        Assert.Equal(new CostDispatchAnswer("not-sent", "facts-changed"), await svc.Dispatch(d.B, d.Nonce, d.Window, d.Id, d.Generation, p.Token, default));
        Assert.Equal(0, cost.Clients);
    }

    // ───────────────────────────── tokens and time ─────────────────────────────

    [Fact]
    public async Task A_token_older_than_sixty_seconds_is_not_sent()
    {
        var (svc, _, _, cost, clock) = Service();
        var p = await svc.Prepare(Bind(), Nonce, Window, CostId, "2", default);
        clock.Now += TimeSpan.FromSeconds(61);
        Assert.Equal(new CostDispatchAnswer("not-sent", "prepare-expired"), await svc.Dispatch(Bind(), Nonce, Window, CostId, "2", p.Token, default));
        Assert.Equal(0, cost.Clients);
    }

    [Fact]
    public async Task A_token_claiming_a_future_prepare_time_is_not_sent()
    {
        var (svc, _, _, cost, clock) = Service();
        var p = await svc.Prepare(Bind(), Nonce, Window, CostId, "2", default);
        clock.Now -= TimeSpan.FromSeconds(1);
        Assert.Equal(new CostDispatchAnswer("not-sent", "prepare-expired"), await svc.Dispatch(Bind(), Nonce, Window, CostId, "2", p.Token, default));
        Assert.Equal(0, cost.Clients);
    }

    [Fact]
    public async Task A_token_that_expires_while_the_identity_chain_runs_is_refused_by_the_second_check()
    {
        var (svc, aws, _, cost, clock) = Service();
        var p = await svc.Prepare(Bind(), Nonce, Window, CostId, "2", default);
        var inner = aws.Identity;
        aws.Identity = n => { if (n == 4) clock.Now += TimeSpan.FromSeconds(61); return inner(n); }; // dispatch's customer identity call
        Assert.Equal(new CostDispatchAnswer("not-sent", "prepare-expired"), await svc.Dispatch(Bind(), Nonce, Window, CostId, "2", p.Token, default));
        Assert.Equal(0, cost.Clients);
    }

    [Theory]
    [InlineData("")]
    [InlineData("a.b.c")]
    [InlineData("not-a-token")]
    public async Task A_malformed_token_is_not_sent(string token)
    {
        var (svc, _, _, cost, _) = Service();
        Assert.Equal(new CostDispatchAnswer("not-sent", "prepare-invalid"), await svc.Dispatch(Bind(), Nonce, Window, CostId, "2", token, default));
        Assert.Equal(0, cost.Clients);
    }

    [Fact]
    public async Task A_restarted_adapter_with_the_same_credential_decides_the_dispatch_and_with_another_refuses_it()
    {
        var (before, aws, _, cost, clock) = Service();
        var p = await before.Prepare(Bind(), Nonce, Window, CostId, "2", default);
        Assert.Equal("accepted", (await Build(aws, cost, clock, new DispatchMemory()).Dispatch(Bind(), Nonce, Window, CostId, "2", p.Token, default)).Outcome);
        Assert.Single(cost.Requests);

        var id2 = CostId with { RecordId = "q2" };
        var p2 = await before.Prepare(Bind(), Nonce, Window, id2, "2", default);
        var other = Build(aws, cost, clock, new DispatchMemory(), System.Text.Encoding.ASCII.GetBytes("another-service-credential-0123456789"));
        Assert.Equal(new CostDispatchAnswer("not-sent", "prepare-invalid"), await other.Dispatch(Bind(), Nonce, Window, id2, "2", p2.Token, default));
        Assert.Single(cost.Requests);
    }

    // ───────────────────────────── at most once ─────────────────────────────

    [Fact]
    public async Task A_second_dispatch_of_the_same_identity_is_a_duplicate_even_when_malformed()
    {
        var (svc, _, _, cost, _) = Service();
        var p = await svc.Prepare(Bind(), Nonce, Window, CostId, "2", default);
        Assert.Equal("accepted", (await svc.Dispatch(Bind(), Nonce, Window, CostId, "2", p.Token, default)).Outcome);
        Assert.Equal(new CostDispatchAnswer("duplicate-dispatch"), await svc.Dispatch(Bind(), Nonce, Window, CostId, "2", p.Token, default));
        Assert.Equal(new CostDispatchAnswer("duplicate-dispatch"), await svc.Dispatch(Bind("control"), Nonce, new CostWindow("x", "y"), CostId, "2", "junk", default));
        Assert.Single(cost.Requests);
    }

    [Fact]
    public async Task Concurrent_dispatches_of_one_identity_send_exactly_one_request()
    {
        var (svc, _, _, cost, _) = Service();
        var p = await svc.Prepare(Bind(), Nonce, Window, CostId, "2", default);
        var answers = await Task.WhenAll(Enumerable.Range(0, 16).Select(_ => Task.Run(() => svc.Dispatch(Bind(), Nonce, Window, CostId, "2", p.Token, default))));
        Assert.Single(answers, a => a.Outcome == "accepted");
        Assert.Equal(15, answers.Count(a => a.Outcome == "duplicate-dispatch"));
        Assert.Single(cost.Requests);
    }

    [Fact]
    public async Task A_full_dispatch_memory_refuses_new_identities_as_not_sent()
    {
        var (svc, _, _, cost, _) = Service(new DispatchMemory(capacity: 1));
        var p = await svc.Prepare(Bind(), Nonce, Window, CostId, "2", default);
        Assert.Equal("accepted", (await svc.Dispatch(Bind(), Nonce, Window, CostId, "2", p.Token, default)).Outcome);
        var id2 = CostId with { RecordId = "q2" };
        var p2 = await svc.Prepare(Bind(), Nonce, Window, id2, "2", default);
        Assert.Equal(new CostDispatchAnswer("not-sent", "dispatch-memory-full"), await svc.Dispatch(Bind(), Nonce, Window, id2, "2", p2.Token, default));
        Assert.Single(cost.Requests);
    }

    // ───────────────────────────── what the one request answered ─────────────────────────────

    private static AmazonCostExplorerException Ce(string code, HttpStatusCode status) =>
        new("message from aws", (int)status >= 500 ? ErrorType.Receiver : ErrorType.Sender, code, "request-id", status);

    public static TheoryData<string, object?, CostDispatchAnswer> SendAnswers() => new()
    {
        { "AccessDeniedException 400", Ce("AccessDeniedException", HttpStatusCode.BadRequest), new("rejected", "cost-forbidden") },
        { "AccessDenied 403", Ce("AccessDenied", HttpStatusCode.Forbidden), new("rejected", "cost-forbidden") },
        { "UnauthorizedException 401", Ce("UnauthorizedException", HttpStatusCode.Unauthorized), new("rejected", "cost-forbidden") },
        { "AccessDeniedException with a 500", Ce("AccessDeniedException", HttpStatusCode.InternalServerError), new("outcome-unknown", "cost-query-outcome-unknown") },
        { "ValidationException 400", Ce("ValidationException", HttpStatusCode.BadRequest), new("outcome-unknown", "cost-query-outcome-unknown") },
        { "LimitExceededException 400", Ce("LimitExceededException", HttpStatusCode.BadRequest), new("outcome-unknown", "cost-query-outcome-unknown") },
        { "InternalServerError 500", Ce("InternalServerError", HttpStatusCode.InternalServerError), new("outcome-unknown", "cost-query-outcome-unknown") },
        { "connection lost", new HttpRequestException("connection reset"), new("outcome-unknown", "cost-query-outcome-unknown") },
        { "cancelled on the wire", new TaskCanceledException("timeout"), new("outcome-unknown", "cost-query-outcome-unknown") },
        { "no response", null, new("outcome-unknown", "cost-query-outcome-unknown") },
    };

    [Theory, MemberData(nameof(SendAnswers))]
    public async Task What_the_one_request_answered_maps_to_rejected_only_for_a_definite_refusal(string label, object? answer, CostDispatchAnswer expected)
    {
        _ = label;
        var (svc, _, _, cost, _) = Service();
        cost.Answer = (_, _) => answer;
        var p = await svc.Prepare(Bind(), Nonce, Window, CostId, "2", default);
        Assert.Equal(expected, await svc.Dispatch(Bind(), Nonce, Window, CostId, "2", p.Token, default));
        Assert.Single(cost.Requests);
    }

    [Fact]
    public async Task A_failure_after_the_send_is_outcome_unknown_never_not_sent()
    {
        var (svc, _, _, cost, _) = Service();
        cost.OnDispose = () => throw new InvalidOperationException("dispose failed after the send");
        var p = await svc.Prepare(Bind(), Nonce, Window, CostId, "2", default);
        Assert.Equal(new CostDispatchAnswer("outcome-unknown", "cost-query-outcome-unknown"), await svc.Dispatch(Bind(), Nonce, Window, CostId, "2", p.Token, default));
        Assert.Single(cost.Requests);
    }

    [Fact]
    public async Task The_caller_cancelling_after_the_send_still_gets_the_answer()
    {
        var (svc, _, _, cost, _) = Service();
        using var cts = new CancellationTokenSource();
        cost.Answer = (_, _) => { cts.Cancel(); return Sample(); };
        var p = await svc.Prepare(Bind(), Nonce, Window, CostId, "2", default);
        Assert.Equal("accepted", (await svc.Dispatch(Bind(), Nonce, Window, CostId, "2", p.Token, cts.Token)).Outcome);
        Assert.Single(cost.Requests);
    }

    // ───────────────────────────── refusals before anything is sent ─────────────────────────────

    public static TheoryData<string, Func<Call, Call>, int, string> BadRequests() => new()
    {
        { "the control role, not the billing role", c => c with { B = Bind("control") }, 403, "billing-trust-unverified" },
        { "another connection's billing role", c => c with { B = c.B with { RoleArn = $"arn:aws:iam::{Customer}:role/spot-billing-cc{new string('9', 24)}" } }, 403, "billing-trust-unverified" },
        { "a short ExternalId", c => c with { B = c.B with { ExternalId = "abc" } }, 403, "billing-trust-unverified" },
        { "an upper-case ExternalId", c => c with { B = c.B with { ExternalId = new string('F', 64) } }, 403, "billing-trust-unverified" },
        { "a billing role of the other generation", c => c with { B = c.B with { RoleArn = $"arn:aws:iam::{Customer}:role/idlezero-billing-{Id}" } }, 403, "billing-trust-unverified" },
        { "a nonce of the other generation", c => c with { Nonce = "i" + new string('a', 24) }, 403, "billing-trust-unverified" },
        { "a malformed nonce", c => c with { Nonce = "nXYZ" }, 403, "billing-trust-unverified" },
        { "a window not yet elapsed", c => c with { Window = new CostWindow("2026-11-01", "2026-11-27") }, 400, "bad-request" },
        { "a window across two months", c => c with { Window = new CostWindow("2026-10-15", "2026-11-02") }, 400, "bad-request" },
        { "an empty window", c => c with { Window = new CostWindow("2026-11-05", "2026-11-05") }, 400, "bad-request" },
        { "an impossible date", c => c with { Window = new CostWindow("2026-02-01", "2026-02-30") }, 400, "bad-request" },
        { "a date with a time", c => c with { Window = new CostWindow("2026-11-01T00:00", "2026-11-26") }, 400, "bad-request" },
        { "no window", c => c with { Window = null! }, 400, "bad-request" },
        { "the power phase", c => c with { Id = c.Id with { Phase = "power" } }, 400, "bad-request" },
        { "a record id with a slash", c => c with { Id = c.Id with { RecordId = "q/1" } }, 400, "bad-request" },
    };

    [Theory, MemberData(nameof(BadRequests))]
    public async Task A_request_that_cannot_be_served_is_refused_at_prepare_and_not_sent_at_dispatch_before_any_aws_call(string label, Func<Call, Call> change, int status, string code)
    {
        _ = label;
        var (svc, aws, _, cost, _) = Service();
        var c = change(new Call(Bind(), Nonce, Window, CostId, "2"));
        var e = await Assert.ThrowsAsync<AdapterException>(() => svc.Prepare(c.B, c.Nonce, c.Window, c.Id, c.Generation, default));
        Assert.Equal((status, code), (e.Status, e.Code));
        Assert.Equal(new CostDispatchAnswer("not-sent", code), await svc.Dispatch(c.B, c.Nonce, c.Window, c.Id, c.Generation, "token", default));
        Assert.Empty(aws.Calls);
        Assert.Equal(0, cost.Clients);
    }

    [Fact]
    public async Task A_trust_that_changed_since_prepare_is_not_sent()
    {
        var (svc, _, w, cost, _) = Service();
        var p = await svc.Prepare(Bind(), Nonce, Window, CostId, "2", default);
        w.Exts.Clear(); // the role no longer accepts the ExternalId
        Assert.Equal("not-sent", (await svc.Dispatch(Bind(), Nonce, Window, CostId, "2", p.Token, default)).Outcome);

        Assert.Equal(0, cost.Clients);

        // A fresh world: the fake answers GetCallerIdentity by call parity, and the refused dispatch above stopped mid-chain.
        var (svc2, _, w2, cost2, _) = Service();
        var p2 = await svc2.Prepare(Bind(), Nonce, Window, CostId, "2", default);
        w2.CustomerRole = $"spot-control-{Id}"; // the session is no longer the billing role
        Assert.Equal(new CostDispatchAnswer("not-sent", "customer-identity-mismatch"), await svc2.Dispatch(Bind(), Nonce, Window, CostId, "2", p2.Token, default));
        Assert.Equal(0, cost2.Clients);
    }

    // ───────────────────────────── A7: two customers at once ─────────────────────────────

    [Fact]
    public async Task A7_two_customers_query_concurrently_and_each_query_names_only_its_own_account_and_nonce()
    {
        var aws = new FakeAws();
        static Credentials Key(string id) => new() { AccessKeyId = id, SecretAccessKey = "s", SessionToken = "t", Expiration = DateTime.UtcNow.AddMinutes(15) };
        var bindingB = Bind(account: Other, id: IdB, ext: ExtB);
        aws.AssumeRole = r => r.RoleArn == FakeAws.VendorArn ? new AssumeRoleResponse { Credentials = FakeAws.Good() }
            : r.RoleArn == Bind().RoleArn && r.ExternalId == Ext ? new AssumeRoleResponse { Credentials = Key("ASIACUSTOMERAAAAAAAA") }
            : r.RoleArn == bindingB.RoleArn && r.ExternalId == ExtB ? new AssumeRoleResponse { Credentials = Key("ASIACUSTOMERBBBBBBBB") }
            : throw FakeAws.Denied("wrong role or external id");
        var keyed = new ControlServiceTests.KeyedControlIdentity(aws, new()
        {
            ["ASIACUSTOMERAAAAAAAA"] = (Customer, $"spot-billing-{Id}"),
            ["ASIACUSTOMERBBBBBBBB"] = (Other, $"spot-billing-{IdB}"),
        });
        var cost = new FakeCost
        {
            Answer = (key, _) => key switch
            {
                "ASIACUSTOMERAAAAAAAA" => Sample("1.00"),
                "ASIACUSTOMERBBBBBBBB" => Sample("2.00"),
                _ => throw new InvalidOperationException("a Cost Explorer client was built with a non-customer key"),
            },
        };
        var svc = Build(keyed, cost, new FixedClock(), new DispatchMemory());
        var answers = await Task.WhenAll(Enumerable.Range(0, 20).Select(async i =>
        {
            var isA = i % 2 == 0;
            var (b, nonce, id) = isA ? (Bind(), Nonce, new DispatchIdentity("orgA", $"r{i}", "cost")) : (bindingB, NonceB, new DispatchIdentity("orgB", $"r{i}", "cost"));
            var p = await svc.Prepare(b, nonce, Window, id, "2", default);
            return (isA, answer: await svc.Dispatch(b, nonce, Window, id, "2", p.Token, default));
        }));
        Assert.All(answers, a => Assert.Contains(a.isA ? "\"Amount\":\"1.00\"" : "\"Amount\":\"2.00\"", Json(a.answer.Response)));
        Assert.True(ControlServiceTests.KeyedControlIdentity.MaxInFlight > 1, "calls did not overlap");
        Assert.Equal(20, cost.Requests.Count);
        foreach (var (key, q) in cost.Requests)
        {
            var (account, nonce) = key == "ASIACUSTOMERAAAAAAAA" ? (Customer, Nonce) : (Other, NonceB);
            Assert.Equal(new[] { account }, q.Filter.And[0].Dimensions.Values);
            Assert.Equal(new[] { nonce }, q.Filter.And[2].Tags.Values);
            Assert.Equal($"arn:aws:billing::{account}:billingview/primary", q.BillingViewArn);
        }
        Assert.All(CustomerAssumes(aws), r => Assert.Equal(r.RoleArn!.Contains(Other) ? ExtB : Ext, r.ExternalId));
    }

    // ───────────────────────────── the reduced response ─────────────────────────────

    [Fact]
    public void The_reduction_keeps_what_the_snapshot_rule_reads_and_marks_what_it_must_refuse()
    {
        var r = Sample();
        r.NextPageToken = "secret-page-token-value";
        r.GroupDefinitions = [new GroupDefinition { Key = "SERVICE", Type = GroupDefinitionType.DIMENSION }];
        r.ResultsByTime.Add(new ResultByTime());
        r.ResultsByTime.Add(new ResultByTime());
        r.ResultsByTime[0].Groups = [new Group { Keys = ["x"] }, new Group(), new Group()];
        var json = Json(CostService.Reduce(r));
        Assert.Equal(
            """{"ResultsByTime":[{"TimePeriod":{"Start":"2026-11-01","End":"2026-11-26"},"Total":{"UnblendedCost":{"Amount":"12.34","Unit":"USD"}},"Groups":[{},{}],"Estimated":true},{}],"NextPageToken":"present","GroupDefinitions":[{}]}""",
            json);
        Assert.DoesNotContain("secret-page-token-value", json);
        Assert.DoesNotContain("SERVICE", json);
    }

    [Fact]
    public void Oversized_or_missing_values_are_replaced_by_values_the_snapshot_rule_refuses()
    {
        var r = Sample(amount: new string('9', 129));
        r.ResultsByTime[0].TimePeriod.Start = new string('2', 33);
        r.ResultsByTime[0].Total["UnblendedCost"].Unit = "USDOLLARSXXXXXXXX";
        Assert.Equal(
            """{"ResultsByTime":[{"TimePeriod":{"Start":"invalid","End":"2026-11-26"},"Total":{"UnblendedCost":{"Amount":"invalid","Unit":"invalid"}},"Groups":[],"Estimated":true}],"GroupDefinitions":[]}""",
            Json(CostService.Reduce(r)));
        var noTotal = new GetCostAndUsageResponse { ResultsByTime = [new ResultByTime { Total = new Dictionary<string, MetricValue> { ["BlendedCost"] = new() { Amount = "1", Unit = "USD" } } }] };
        Assert.Equal("""{"ResultsByTime":[{"Total":{}}]}""", Json(CostService.Reduce(noTotal)));
        Assert.Equal("{}", Json(CostService.Reduce(new GetCostAndUsageResponse())));
    }

    // ───────────────────────────── policies shared with the API ─────────────────────────────

    private static string Root() => Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "../../../../../../.."));

    [Fact]
    public void The_billing_session_policy_is_byte_for_byte_the_one_the_api_builds()
    {
        // packages/api/src/providers/aws/aws-billing-policy.spec.ts pins JSON.stringify(awsBillingPolicy(...)) to the same file.
        var expected = File.ReadAllText(Path.Combine(Root(), "packages/contracts/fixtures/aws-adapter-policies/billing-987654321098.json")).TrimEnd('\n');
        Assert.Equal(expected, ControlPolicies.Billing(Bind()));
        var e = Assert.Throws<AdapterException>(() => ControlPolicies.Billing(Bind() with { AccountId = "12345" }));
        Assert.Equal((400, "bad-request"), (e.Status, e.Code));
    }

    [Fact]
    public void The_csharp_billing_baseline_equals_the_generated_typescript_inventory()
    {
        var text = File.ReadAllText(Path.Combine(Root(), "packages/api/src/providers/aws/aws-billing-actions.generated.ts"));
        using var doc = JsonDocument.Parse(text[text.IndexOf('[')..(text.LastIndexOf(']') + 1)]);
        var rows = doc.RootElement.EnumerateArray().Select(r => (r.GetProperty("actions").EnumerateArray().Select(a => a.GetString()!).ToArray(), r.GetProperty("unscoped").GetBoolean())).ToList();
        Assert.Equal(rows.Count, ControlPolicies.BillingBaseline.Length);
        for (var i = 0; i < rows.Count; i++)
        {
            Assert.Equal(rows[i].Item1, ControlPolicies.BillingBaseline[i].Actions);
            Assert.Equal(rows[i].Item2, ControlPolicies.BillingBaseline[i].Unscoped);
        }
    }
}

/// <summary>The slice-3 cost routes over HTTP: credential first, dispatch always 200 with an outcome, no secret in logs.</summary>
public class CostRouteTests
{
    public static TheoryData<string> AllPaths() => new() { "/v1/cost/trust/verify", "/v1/cost/query/prepare", "/v1/cost/query/dispatch" };

    private static (WebApplicationFactory<Program>, FakeAws, FakeCost) App(CaptureProvider? capture = null)
    {
        var aws = new FakeAws();
        ControlServiceTests.Wire(aws, "billing");
        var cost = new FakeCost();
        var f = new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
        {
            b.UseSetting("VENDOR_ROLE_ARN", FakeAws.VendorArn);
            if (capture is not null) b.ConfigureLogging(l => { l.SetMinimumLevel(LogLevel.Trace); l.AddProvider(capture); });
            b.ConfigureTestServices(s =>
            {
                s.AddSingleton<ISecretSource>(new FakeSecretSource(Adapter.Fields(vendor: true)));
                s.AddSingleton<IAwsClients>(aws);
                s.AddSingleton<ICostClients>(cost);
            });
        });
        return (f, aws, cost);
    }

    private static object Binding(string role = "billing") => new
    {
        connectionId = ControlServiceTests.TestId, accountId = FakeAws.Customer, regions = new[] { "eu-west-1" },
        roleArn = $"arn:aws:iam::{FakeAws.Customer}:role/spot-{role}-{ControlServiceTests.TestId}", externalId = ControlServiceTests.TestExt, vendorPrincipal = FakeAws.VendorArn,
    };

    /// <summary>A window that has elapsed whenever the test runs: the current UTC month up to today, or the whole previous month on the 1st.</summary>
    private static object Query(string? token = null, string role = "billing", string recordId = "q1")
    {
        var today = DateTime.UtcNow.Date;
        var start = new DateTime(today.Year, today.Month, 1, 0, 0, 0, DateTimeKind.Utc);
        if (start == today) start = start.AddMonths(-1);
        var end = start.Month == today.Month ? today : start.AddMonths(1);
        return new
        {
            binding = Binding(role), nonce = ControlServiceTests.TestNonce,
            window = new { start = start.ToString("yyyy-MM-dd"), endExclusive = end.ToString("yyyy-MM-dd") },
            dispatch = new { orgId = "o1", recordId, phase = "cost" }, generation = "2", token,
        };
    }

    private static HttpRequestMessage Post(string path, object body, string? credential = Adapter.Credential)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body) };
        if (credential is not null) req.Headers.TryAddWithoutValidation("x-adapter-credential", credential);
        return req;
    }

    [Theory, MemberData(nameof(AllPaths))]
    public async Task A_cost_call_without_the_credential_is_refused_before_any_aws_call(string path)
    {
        var (f, aws, cost) = App();
        using (f)
        {
            var res = await f.CreateClient().SendAsync(Post(path, Query("x"), credential: null));
            Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
            Assert.Empty(aws.Calls);
            Assert.Equal(0, cost.Clients);
        }
    }

    [Fact]
    public async Task Prepare_then_dispatch_over_http_sends_once_and_answers_the_reduced_response()
    {
        var (f, _, cost) = App();
        using (f)
        {
            var client = f.CreateClient();
            var trust = await client.SendAsync(Post("/v1/cost/trust/verify", new { binding = Binding(), nonce = ControlServiceTests.TestNonce }));
            Assert.Equal(HttpStatusCode.OK, trust.StatusCode);
            Assert.Equal("""{"verified":true}""", await trust.Content.ReadAsStringAsync());
            var prep = await client.SendAsync(Post("/v1/cost/query/prepare", Query()));
            Assert.Equal(HttpStatusCode.OK, prep.StatusCode);
            var token = (await prep.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("token").GetString();
            cost.Answer = (_, q) => CostServiceTests.Sample(start: q.TimePeriod.Start, end: q.TimePeriod.End);
            var res = await client.SendAsync(Post("/v1/cost/query/dispatch", Query(token)));
            Assert.Equal(HttpStatusCode.OK, res.StatusCode);
            var body = JsonNode.Parse(await res.Content.ReadAsStringAsync())!;
            Assert.Equal("accepted", body["outcome"]!.GetValue<string>());
            Assert.Null(body["reason"]);
            Assert.Equal("12.34", body["response"]!["ResultsByTime"]![0]!["Total"]!["UnblendedCost"]!["Amount"]!.GetValue<string>());
            Assert.Single(cost.Requests);
        }
    }

    [Fact]
    public async Task Dispatch_answers_200_not_sent_for_a_request_it_cannot_serve_and_prepare_answers_the_refusal_code()
    {
        var (f, aws, cost) = App();
        using (f)
        {
            var client = f.CreateClient();
            var prep = await client.SendAsync(Post("/v1/cost/query/prepare", Query(role: "control")));
            Assert.Equal(HttpStatusCode.Forbidden, prep.StatusCode);
            Assert.Equal("billing-trust-unverified", (await prep.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString());
            var res = await client.SendAsync(Post("/v1/cost/query/dispatch", Query("x", role: "control")));
            Assert.Equal(HttpStatusCode.OK, res.StatusCode);
            Assert.Equal("""{"outcome":"not-sent","reason":"billing-trust-unverified","response":null}""", await res.Content.ReadAsStringAsync());
            Assert.Empty(aws.Calls);
            Assert.Equal(0, cost.Clients);
        }
    }

    [Fact]
    public async Task No_secret_reaches_a_log_line_across_the_cost_routes()
    {
        var capture = new CaptureProvider();
        var (f, aws, cost) = App(capture);
        using (f)
        {
            var client = f.CreateClient();
            await client.SendAsync(Post("/v1/cost/trust/verify", new { binding = Binding(), nonce = ControlServiceTests.TestNonce }));
            var prep = await client.SendAsync(Post("/v1/cost/query/prepare", Query()));
            var token = (await prep.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("token").GetString()!;
            cost.Answer = (_, _) => new AmazonCostExplorerException("denied with a body", ErrorType.Sender, "AccessDeniedException", "r", HttpStatusCode.BadRequest);
            await client.SendAsync(Post("/v1/cost/query/dispatch", Query(token)));
            await client.SendAsync(Post("/v1/cost/query/dispatch", Query("x", role: "control", recordId: "q2")));
            await client.SendAsync(Post("/v1/cost/query/prepare", Query(), credential: "presented-wrong-credential-0123456789abcdef"));
            Assert.NotEmpty(capture.Lines);
            Assert.Contains(aws.Calls, c => c.StartsWith("sts:"));
            foreach (var line in capture.Lines)
                foreach (var marker in new[] { Adapter.Credential, Adapter.KeyId, Adapter.KeySecret, ControlServiceTests.TestExt, "presented-wrong-credential-0123456789abcdef", token })
                    Assert.DoesNotContain(marker, line);
        }
    }
}
