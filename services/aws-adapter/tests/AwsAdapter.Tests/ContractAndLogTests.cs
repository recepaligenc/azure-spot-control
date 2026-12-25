using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using AwsAdapter.Secrets;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Logging;
using Xunit;

namespace AwsAdapter.Tests;

/// <summary>
/// Plan §5 A4: the shared sample files in packages/contracts/fixtures/aws-adapter are what the C# routes actually answer,
/// byte for byte (the TypeScript side is packages/api/src/contracts/aws-adapter.contract.spec.ts).
/// </summary>
public class ContractTests
{
    private static string FixtureDir()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "packages", "contracts", "fixtures", "aws-adapter"))) dir = dir.Parent;
        Assert.NotNull(dir);
        return Path.Combine(dir!.FullName, "packages", "contracts", "fixtures", "aws-adapter");
    }

    private static string Fixture(string name) => File.ReadAllText(Path.Combine(FixtureDir(), name)).TrimEnd('\n');

    public static TheoryData<string, string?, bool, string?, HttpStatusCode> Cases => new()
    {
        // fixture, stored credential, vendor key present, presented credential, expected status
        { "health-ok.json", Adapter.Credential, false, null, HttpStatusCode.OK },
        { "health-degraded.json", null, false, null, HttpStatusCode.ServiceUnavailable },
        { "vendor-configured.json", Adapter.Credential, true, Adapter.Credential, HttpStatusCode.OK },
        { "names-tables.json", Adapter.Credential, false, Adapter.Credential, HttpStatusCode.OK },
        { "error-vendor-unconfigured.json", Adapter.Credential, false, Adapter.Credential, HttpStatusCode.ServiceUnavailable },
        { "error-unauthenticated.json", Adapter.Credential, true, "wrong", HttpStatusCode.Unauthorized },
        { "error-adapter-unconfigured.json", null, false, Adapter.Credential, HttpStatusCode.ServiceUnavailable },
    };

    [Theory]
    [MemberData(nameof(Cases))]
    public async Task The_route_answers_exactly_the_shared_fixture(string fixture, string? stored, bool vendor, string? presented, HttpStatusCode status)
    {
        Dictionary<string, string>? fields = stored is null ? null : Adapter.Fields(vendor);
        using var f = Adapter.With(fields);
        var path = fixture.StartsWith("health") ? "/health" : fixture.StartsWith("names") ? "/v1/names" : "/v1/vendor";
        var res = await f.CreateClient().SendAsync(presented is null ? Adapter.Get(path) : Adapter.Get(path, presented));
        Assert.Equal(status, res.StatusCode);
        Assert.Equal(Fixture(fixture), await res.Content.ReadAsStringAsync());
    }

    [Fact]
    public void Every_fixture_parses_and_round_trips()
    {
        var files = Directory.GetFiles(FixtureDir(), "*.json");
        Assert.Equal(21, files.Length);
        foreach (var file in files)
        {
            var raw = File.ReadAllText(file).TrimEnd('\n');
            var node = JsonNode.Parse(raw)!;
            Assert.Equal(raw, node.ToJsonString(new JsonSerializerOptions { WriteIndented = false }));
        }
    }

    /// <summary>The read answers are serialized exactly as the minimal-API routes serialize them (web defaults).</summary>
    [Fact]
    public void The_read_answers_serialize_to_the_shared_fixtures()
    {
        var web = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var inventory = new AwsAdapter.Aws.InventoryResult(
            [new AwsAdapter.Aws.InventoryResource($"arn:aws:ec2:eu-west-1:987654321098:instance/i-123abc", "one", "eu-west-1", "running", true)],
            false, [new AwsAdapter.Aws.InventoryError("us-east-1", "permission-denied")], "2026-11-26T12:00:00.000Z");
        Assert.Equal(Fixture("read-inventory.json"), JsonSerializer.Serialize(inventory, web));
        var vm = new AwsAdapter.Aws.VmReadResult("eu-west-1", new AwsAdapter.Aws.VmInstanceFacts("i-123abc", "safe-name", "running", "m7i.large", "spot", "ebs"),
            "absent", new AwsAdapter.Aws.VmPowerFacts("persistent", "active", "disabled"));
        Assert.Equal(Fixture("read-vm.json"), JsonSerializer.Serialize(vm, web));
    }

    /// <summary>The slice-2 control answers, serialized as the routes serialize them (the token is opaque to the API).</summary>
    [Fact]
    public void The_control_answers_serialize_to_the_shared_fixtures()
    {
        var web = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        const string token = "MTc2NDE1MTIwMDAwMA.c2FtcGxlLWRpZ2VzdA.c2FtcGxlLW1hYw";
        Assert.Equal(Fixture("control-power-prepared.json"), JsonSerializer.Serialize(new AwsAdapter.Aws.PowerPrepared(token, "2026-11-26T10:00:00.000Z", false, "running", [new("manualOverride", "none")]), web));
        Assert.Equal(Fixture("control-intent-prepared.json"), JsonSerializer.Serialize(new AwsAdapter.Aws.IntentPrepared(token, "2026-11-26T10:00:00.000Z", [new("scheduleEnabled", "true")]), web));
        Assert.Equal(Fixture("control-intent-observed.json"), JsonSerializer.Serialize(new AwsAdapter.Aws.IntentObserved([new("days", "1,2")], "running", "2026-11-26T10:00:00.000Z"), web));
        Assert.Equal(Fixture("control-dispatch-accepted.json"), JsonSerializer.Serialize(new AwsAdapter.Aws.DispatchAnswer("accepted", "stopping"), web));
        Assert.Equal(Fixture("control-dispatch-not-sent.json"), JsonSerializer.Serialize(new AwsAdapter.Aws.DispatchAnswer("not-sent", Reason: "facts-changed"), web));
        Assert.Equal(Fixture("control-dispatch-duplicate.json"), JsonSerializer.Serialize(new AwsAdapter.Aws.DispatchAnswer("duplicate-dispatch"), web));
    }

    /// <summary>The slice-3 cost answers, serialized as the routes serialize them (dictionary keys keep the SDK's PascalCase names).</summary>
    [Fact]
    public void The_cost_answers_serialize_to_the_shared_fixtures()
    {
        var web = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        const string token = "MTc2NDE1MTIwMDAwMA.c2FtcGxlLWRpZ2VzdA.c2FtcGxlLW1hYw";
        Assert.Equal(Fixture("cost-prepared.json"), JsonSerializer.Serialize(new AwsAdapter.Aws.CostPrepared(token, "2026-11-26T10:00:00.000Z"), web));
        Assert.Equal(Fixture("cost-dispatch-accepted.json"), JsonSerializer.Serialize(new AwsAdapter.Aws.CostDispatchAnswer("accepted", Response: AwsAdapter.Aws.CostService.Reduce(CostServiceTests.Sample())), web));
        Assert.Equal(Fixture("cost-dispatch-not-sent.json"), JsonSerializer.Serialize(new AwsAdapter.Aws.CostDispatchAnswer("not-sent", "facts-changed"), web));
        Assert.Equal(Fixture("cost-trust-verified.json"), JsonSerializer.Serialize<object>(new { verified = true }, web));
    }

    [Fact]
    public async Task A_billing_trust_refusal_answers_exactly_the_shared_error_fixture()
    {
        using var f = new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
        {
            b.UseSetting("VENDOR_ROLE_ARN", FakeAws.VendorArn);
            b.ConfigureTestServices(s => { s.AddSingleton<ISecretSource>(new FakeSecretSource(Adapter.Fields(vendor: true))); s.AddSingleton<AwsAdapter.Aws.IAwsClients>(new FakeAws()); });
        });
        var req = new HttpRequestMessage(HttpMethod.Post, "/v1/cost/trust/verify")
        {
            Content = System.Net.Http.Json.JsonContent.Create(new { binding = new { connectionId = "cc" + new string('1', 24), accountId = "987654321098", regions = new[] { "eu-west-1" },
                roleArn = "arn:aws:iam::987654321098:role/spot-control-cc" + new string('1', 24), externalId = new string('a', 64), vendorPrincipal = FakeAws.VendorArn }, nonce = "n" + new string('a', 24) }),
        };
        req.Headers.TryAddWithoutValidation("x-adapter-credential", Adapter.Credential);
        var res = await f.CreateClient().SendAsync(req);
        Assert.Equal(HttpStatusCode.Forbidden, res.StatusCode);
        Assert.Equal(Fixture("error-billing-trust-unverified.json"), await res.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task A_read_refusal_answers_exactly_the_shared_error_fixture()
    {
        using var f = new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
        {
            b.UseSetting("VENDOR_ROLE_ARN", FakeAws.VendorArn);
            b.ConfigureTestServices(s => { s.AddSingleton<ISecretSource>(new FakeSecretSource(Adapter.Fields(vendor: true))); s.AddSingleton<AwsAdapter.Aws.IAwsClients>(new FakeAws()); });
        });
        var req = new HttpRequestMessage(HttpMethod.Post, "/v1/read/inventory")
        {
            Content = System.Net.Http.Json.JsonContent.Create(new { binding = new { connectionId = "cc" + new string('1', 24), accountId = "111111111111", regions = new[] { "eu-west-1" },
                roleArn = "arn:aws:iam::987654321098:role/x", externalId = "e-x", vendorPrincipal = FakeAws.VendorArn }, checkTrust = false }),
        };
        req.Headers.TryAddWithoutValidation("x-adapter-credential", Adapter.Credential);
        var res = await f.CreateClient().SendAsync(req);
        Assert.Equal(HttpStatusCode.Forbidden, res.StatusCode);
        Assert.Equal(Fixture("error-identity-binding-invalid.json"), await res.Content.ReadAsStringAsync());
    }

    [Fact]
    public void Every_fixture_is_covered_by_a_route_case()
    {
        var covered = Cases.Select(c => (string)c[0]).Concat(["read-inventory.json", "read-vm.json", "error-identity-binding-invalid.json",
            "control-power-prepared.json", "control-intent-prepared.json", "control-intent-observed.json", "control-dispatch-accepted.json", "control-dispatch-not-sent.json", "control-dispatch-duplicate.json",
            "cost-prepared.json", "cost-dispatch-accepted.json", "cost-dispatch-not-sent.json", "cost-trust-verified.json", "error-billing-trust-unverified.json"]).ToHashSet();
        foreach (var file in Directory.GetFiles(FixtureDir(), "*.json"))
            Assert.Contains(Path.GetFileName(file), covered);
    }
}

internal sealed class CaptureProvider : ILoggerProvider
{
    public readonly List<string> Lines = [];
    public ILogger CreateLogger(string categoryName) => new Capture(this, categoryName);
    public void Dispose() { }
    private sealed class Capture(CaptureProvider owner, string category) : ILogger
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            lock (owner.Lines) owner.Lines.Add($"{category} {formatter(state, exception)} {exception}");
        }
    }
}

/// <summary>
/// Plan §5 A8: everything the adapter writes to its logs, at every level, across every route and outcome, contains no
/// service credential, vendor key id or vendor secret (including a wrong credential a caller presented).
/// </summary>
public class LogTests
{
    [Fact]
    public async Task No_secret_value_reaches_any_log_line_across_all_routes_and_outcomes()
    {
        var capture = new CaptureProvider();
        const string presentedWrong = "presented-wrong-credential-0123456789abcdef";
        foreach (var fields in new Dictionary<string, string>?[] { Adapter.Fields(vendor: true), Adapter.Fields(vendor: false), null,
                     new() { ["SERVICE_CREDENTIAL"] = Adapter.Credential, ["VENDOR_ACCESS_KEY_ID"] = Adapter.KeyId } })
        {
            using var f = new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
            {
                b.ConfigureLogging(l => { l.SetMinimumLevel(LogLevel.Trace); l.AddProvider(capture); });
                b.ConfigureTestServices(s => s.AddSingleton<ISecretSource>(new FakeSecretSource(fields)));
            });
            var client = f.CreateClient();
            foreach (var path in new[] { "/health", "/v1/vendor", "/v1/names", "/v1/unknown" })
            foreach (var cred in new string?[] { null, Adapter.Credential, presentedWrong })
                await client.SendAsync(cred is null ? Adapter.Get(path) : Adapter.Get(path, cred));
        }
        Assert.NotEmpty(capture.Lines); // the capture really saw the adapter's logging
        foreach (var line in capture.Lines)
        {
            Assert.DoesNotContain(Adapter.Credential, line);
            Assert.DoesNotContain(presentedWrong, line);
            Assert.DoesNotContain(Adapter.KeyId, line);
            Assert.DoesNotContain(Adapter.KeySecret, line);
        }
    }

    /// <summary>
    /// Round-1 review F3: the read routes too — success, identity refusal, AWS denial and a malformed body — with distinct
    /// markers for every secret that crosses them: the service credential, the vendor key, the customer ExternalId and the
    /// temporary credentials AWS returns. None may appear in any log line at Trace level.
    /// </summary>
    [Fact]
    public async Task No_secret_reaches_a_log_line_across_the_read_routes()
    {
        var capture = new CaptureProvider();
        const string externalId = "external-id-marker-7b1e";
        var aws = new FakeAws();
        aws.AssumeRole = r => r.RoleArn == FakeAws.VendorArn || r.ExternalId == externalId
            ? new Amazon.SecurityToken.Model.AssumeRoleResponse { Credentials = new Amazon.SecurityToken.Model.Credentials { AccessKeyId = "ASIATEMPKEYMARKER001", SecretAccessKey = "temp-secret-marker-55", SessionToken = "temp-session-marker-66", Expiration = DateTime.UtcNow.AddMinutes(15) } }
            : throw FakeAws.Denied("denied");
        aws.Identity = n => n % 2 == 1
            ? new Amazon.SecurityToken.Model.GetCallerIdentityResponse { Account = "123456789012", Arn = "arn:aws:sts::123456789012:assumed-role/vendor-runtime/x" }
            : new Amazon.SecurityToken.Model.GetCallerIdentityResponse { Account = FakeAws.Customer, Arn = $"arn:aws:sts::{FakeAws.Customer}:assumed-role/customer-inventory/x" };
        var turn = 0;
        aws.Ec2Answer = _ => Interlocked.Increment(ref turn) % 2 == 0 ? FakeAws.Denied("ec2 denied", "UnauthorizedOperation")
            : new Amazon.EC2.Model.DescribeInstancesResponse { Reservations = [new Amazon.EC2.Model.Reservation { OwnerId = FakeAws.Customer, Instances = [new Amazon.EC2.Model.Instance { InstanceId = "i-123abc" }] }] };
        using var f = new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
        {
            b.UseSetting("VENDOR_ROLE_ARN", FakeAws.VendorArn);
            b.ConfigureLogging(l => { l.SetMinimumLevel(LogLevel.Trace); l.AddProvider(capture); });
            b.ConfigureTestServices(s => { s.AddSingleton<ISecretSource>(new FakeSecretSource(Adapter.Fields(vendor: true))); s.AddSingleton<AwsAdapter.Aws.IAwsClients>(aws); });
        });
        var client = f.CreateClient();
        object Binding(string account) => new { connectionId = "cc" + new string('1', 24), accountId = account, regions = new[] { "eu-west-1" },
            roleArn = $"arn:aws:iam::{account}:role/customer-inventory", externalId, vendorPrincipal = FakeAws.VendorArn };
        var bodies = new object[]
        {
            new { binding = Binding(FakeAws.Customer), checkTrust = true },
            new { binding = Binding(FakeAws.Customer), checkTrust = false },
            new { binding = Binding("111111111111"), checkTrust = false },
        };
        foreach (var path in new[] { "/v1/read/inventory", "/v1/read/vm" })
        foreach (var body in bodies)
        {
            var req = new HttpRequestMessage(HttpMethod.Post, path) { Content = System.Net.Http.Json.JsonContent.Create(path.EndsWith("vm")
                ? new { binding = ((dynamic)body).binding, resourceId = $"arn:aws:ec2:eu-west-1:{FakeAws.Customer}:instance/i-123abc", sessionPolicy = (string?)null } : body) };
            req.Headers.TryAddWithoutValidation("x-adapter-credential", Adapter.Credential);
            await client.SendAsync(req);
        }
        var bad = new HttpRequestMessage(HttpMethod.Post, "/v1/read/vm") { Content = new StringContent("{\"binding\":" + externalId, System.Text.Encoding.UTF8, "application/json") };
        bad.Headers.TryAddWithoutValidation("x-adapter-credential", Adapter.Credential);
        await client.SendAsync(bad);
        Assert.NotEmpty(capture.Lines);
        Assert.Contains(aws.Calls, c => c.StartsWith("ec2:")); // the reads really ran
        foreach (var line in capture.Lines)
            foreach (var marker in new[] { Adapter.Credential, Adapter.KeyId, Adapter.KeySecret, externalId, "ASIATEMPKEYMARKER001", "temp-secret-marker-55", "temp-session-marker-66" })
                Assert.DoesNotContain(marker, line);
    }
}
