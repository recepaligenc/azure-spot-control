using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Amazon.EC2.Model;
using AwsAdapter.Aws;
using AwsAdapter.Secrets;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Xunit;

namespace AwsAdapter.Tests;

/// <summary>The slice-2 control routes over HTTP: credential first, wire shape, dispatch always 200 with an outcome, no secret in logs.</summary>
public class ControlRouteTests
{
    private static readonly string[] Paths =
    [
        "/v1/control/power/verify", "/v1/control/power/prepare", "/v1/control/power/dispatch",
        "/v1/control/schedule/verify", "/v1/control/schedule/observe", "/v1/control/schedule/prepare", "/v1/control/schedule/dispatch",
    ];

    private static (WebApplicationFactory<Program>, FakeAws, ControlServiceTests.World) App(string role = "control", CaptureProvider? capture = null)
    {
        var aws = new FakeAws();
        var w = ControlServiceTests.Wire(aws, role);
        var f = new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
        {
            b.UseSetting("VENDOR_ROLE_ARN", FakeAws.VendorArn);
            if (capture is not null) b.ConfigureLogging(l => { l.SetMinimumLevel(LogLevel.Trace); l.AddProvider(capture); });
            b.ConfigureTestServices(s =>
            {
                s.AddSingleton<ISecretSource>(new FakeSecretSource(Adapter.Fields(vendor: true)));
                s.AddSingleton<IAwsClients>(aws);
            });
        });
        return (f, aws, w);
    }

    private static object Binding(string role) => new
    {
        connectionId = ControlServiceTests.TestId, accountId = FakeAws.Customer, regions = new[] { "eu-west-1" },
        roleArn = $"arn:aws:iam::{FakeAws.Customer}:role/spot-{role}-{ControlServiceTests.TestId}", externalId = ControlServiceTests.TestExt, vendorPrincipal = FakeAws.VendorArn,
    };

    private static object Power(string? token = null, string recordId = "rec1") => new
    {
        binding = Binding("control"), nonce = ControlServiceTests.TestNonce, resourceId = ControlServiceTests.TestResource, action = "stop", intentGuard = false,
        dispatch = new { orgId = "o1", recordId, phase = "power" }, generation = "2", token,
    };

    private static object Intent(string? token = null) => new
    {
        binding = Binding("schedule"), nonce = ControlServiceTests.TestNonce, resourceId = ControlServiceTests.TestResource,
        patch = new Dictionary<string, string> { ["manualOverride"] = "run" }, dispatch = new { orgId = "o1", recordId = "rec1", phase = "intent" }, generation = "2", token,
    };

    private static HttpRequestMessage Post(string path, object body, string? credential = Adapter.Credential)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body) };
        if (credential is not null) req.Headers.TryAddWithoutValidation("x-adapter-credential", credential);
        return req;
    }

    public static TheoryData<string> AllPaths() => new(Paths);

    [Theory, MemberData(nameof(AllPaths))]
    public async Task A_control_call_without_the_credential_is_refused_before_any_aws_call(string path)
    {
        var (f, aws, _) = App();
        using (f)
        {
            var res = await f.CreateClient().SendAsync(Post(path, Power("x"), credential: null));
            Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
            Assert.Empty(aws.Calls);
        }
    }

    [Fact]
    public async Task Power_prepare_then_dispatch_over_http_sends_once_and_a_replay_is_a_duplicate()
    {
        var (f, aws, _) = App();
        using (f)
        {
            var client = f.CreateClient();
            var prepared = await client.SendAsync(Post("/v1/control/power/prepare", Power()));
            Assert.Equal(HttpStatusCode.OK, prepared.StatusCode);
            using var doc = JsonDocument.Parse(await prepared.Content.ReadAsStringAsync());
            var token = doc.RootElement.GetProperty("token").GetString()!;
            Assert.False(doc.RootElement.GetProperty("alreadyDesired").GetBoolean());
            Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("intentTags").ValueKind);

            var sent = await client.SendAsync(Post("/v1/control/power/dispatch", Power(token)));
            Assert.Equal(HttpStatusCode.OK, sent.StatusCode);
            Assert.Equal("{\"outcome\":\"accepted\",\"state\":\"stopping\",\"reason\":null}", await sent.Content.ReadAsStringAsync());
            var replay = await client.SendAsync(Post("/v1/control/power/dispatch", Power(token)));
            Assert.Equal("{\"outcome\":\"duplicate-dispatch\",\"state\":null,\"reason\":null}", await replay.Content.ReadAsStringAsync());
            Assert.Single(aws.Ec2Requests, r => r is StopInstancesRequest { DryRun: not true });
        }
    }

    [Fact]
    public async Task A_dispatch_whose_token_is_not_valid_answers_200_not_sent()
    {
        var (f, aws, _) = App();
        using (f)
        {
            var res = await f.CreateClient().SendAsync(Post("/v1/control/power/dispatch", Power("forged.token.value")));
            Assert.Equal(HttpStatusCode.OK, res.StatusCode);
            Assert.Equal("{\"outcome\":\"not-sent\",\"state\":null,\"reason\":\"prepare-invalid\"}", await res.Content.ReadAsStringAsync());
            Assert.Empty(aws.Calls);
        }
    }

    [Fact]
    public async Task A_prepare_refusal_answers_409_with_the_typescript_code()
    {
        var (f, aws, w) = App();
        using (f)
        {
            w.Request.State = "cancelled";
            var res = await f.CreateClient().SendAsync(Post("/v1/control/power/prepare", Power()));
            Assert.Equal(HttpStatusCode.Conflict, res.StatusCode);
            Assert.Equal("standalone-persistent-request-required", await Adapter.Code(res));
            Assert.DoesNotContain(aws.Ec2Requests, r => r is StopInstancesRequest);
        }
    }

    [Fact]
    public async Task Schedule_observe_prepare_and_dispatch_over_http()
    {
        var (f, aws, _) = App("schedule");
        using (f)
        {
            var client = f.CreateClient();
            var observed = await client.SendAsync(Post("/v1/control/schedule/observe", Intent()));
            Assert.Equal(HttpStatusCode.OK, observed.StatusCode);
            var prepared = await client.SendAsync(Post("/v1/control/schedule/prepare", Intent()));
            using var doc = JsonDocument.Parse(await prepared.Content.ReadAsStringAsync());
            var sent = await client.SendAsync(Post("/v1/control/schedule/dispatch", Intent(doc.RootElement.GetProperty("token").GetString())));
            Assert.Equal("{\"outcome\":\"accepted\",\"state\":null,\"reason\":null}", await sent.Content.ReadAsStringAsync());
            var write = Assert.Single(aws.Ec2Requests.OfType<CreateTagsRequest>(), r => r.DryRun != true);
            Assert.Equal(("manualOverride", "run"), (write.Tags[0].Key, write.Tags[0].Value));
        }
    }

    [Fact]
    public async Task A_missing_dispatch_identity_is_a_bad_request_without_aws_calls()
    {
        var (f, aws, _) = App();
        using (f)
        {
            var res = await f.CreateClient().SendAsync(Post("/v1/control/power/prepare", new { binding = Binding("control"), nonce = ControlServiceTests.TestNonce,
                resourceId = ControlServiceTests.TestResource, action = "stop", intentGuard = false }));
            Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
            // Dispatch answers 200 for every body it can read: a missing identity was definitely not sent (pre-review P-8).
            var sent = await f.CreateClient().SendAsync(Post("/v1/control/power/dispatch", new { binding = Binding("control"), nonce = ControlServiceTests.TestNonce,
                resourceId = ControlServiceTests.TestResource, action = "stop", intentGuard = false, token = "t" }));
            Assert.Equal(HttpStatusCode.OK, sent.StatusCode);
            Assert.Equal("{\"outcome\":\"not-sent\",\"state\":null,\"reason\":\"bad-request\"}", await sent.Content.ReadAsStringAsync());
            Assert.Empty(aws.Calls);
        }
    }

    /// <summary>Plan §5 A8 for the control routes: no service credential, vendor key, ExternalId, temporary credential or token in any log line.</summary>
    [Fact]
    public async Task No_secret_value_reaches_any_log_line_across_the_control_routes()
    {
        var capture = new CaptureProvider();
        var (f, aws, w) = App("control", capture);
        string? token;
        using (f)
        {
            var client = f.CreateClient();
            var prepared = await client.SendAsync(Post("/v1/control/power/prepare", Power()));
            using (var doc = JsonDocument.Parse(await prepared.Content.ReadAsStringAsync())) token = doc.RootElement.GetProperty("token").GetString();
            w.PowerWrite = new HttpRequestException("sensitive-network");
            await client.SendAsync(Post("/v1/control/power/dispatch", Power(token)));
            w.Request.State = "cancelled";
            foreach (var path in Paths) await client.SendAsync(Post(path, path.Contains("schedule") ? Intent(token) : Power(token, "rec2")));
        }
        Assert.NotEmpty(capture.Lines);
        Assert.Contains(aws.Calls, c => c.StartsWith("ec2:"));
        foreach (var line in capture.Lines)
            foreach (var marker in new[] { Adapter.Credential, Adapter.KeyId, Adapter.KeySecret, ControlServiceTests.TestExt, "ASIATEMPORARYKEY0001", "test-secret", "test-session", token!, "sensitive-" })
                Assert.DoesNotContain(marker, line);
    }
}
