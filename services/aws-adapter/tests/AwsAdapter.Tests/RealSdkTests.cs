using System.Net;
using System.Net.Sockets;
using System.Text;
using Amazon.CostExplorer;
using Amazon.EC2;
using Amazon.EC2.Model;
using Amazon.Runtime;
using AwsAdapter.Aws;
using Xunit;

namespace AwsAdapter.Tests;

/// <summary>
/// Facts about the real AWS SDK V4 EC2 client that the fakes cannot show (pre-review of slice 2): how it unmarshals an empty
/// tag value, and how many requests one write puts on the wire with the adapter's no-retry configuration. A real
/// AmazonEC2Client, configured by <see cref="SdkAwsClients.NoRetryEc2Config"/>, talks to a local HTTP stub; nothing leaves
/// this machine and no AWS account is involved.
/// </summary>
public class RealSdkTests
{
    private sealed class Stub : IDisposable
    {
        private readonly HttpListener listener = new();
        private readonly Func<HttpListenerContext, Task> answer;
        public int Requests;
        public readonly string Url;

        public Stub(Func<HttpListenerContext, Task> answer)
        {
            this.answer = answer;
            var probe = new TcpListener(IPAddress.Loopback, 0);
            probe.Start();
            var port = ((IPEndPoint)probe.LocalEndpoint).Port;
            probe.Stop();
            Url = $"http://127.0.0.1:{port}/";
            listener.Prefixes.Add(Url);
            listener.Start();
            _ = Task.Run(Loop);
        }

        private async Task Loop()
        {
            while (listener.IsListening)
            {
                HttpListenerContext ctx;
                try { ctx = await listener.GetContextAsync(); } catch { return; }
                Interlocked.Increment(ref Requests);
                try { await answer(ctx); } catch { /* an aborted answer is the point of some tests */ }
            }
        }

        public void Dispose() { listener.Stop(); listener.Close(); }
    }

    private static AmazonEC2Client Client(Stub stub)
    {
        var config = SdkAwsClients.NoRetryEc2Config("eu-west-1");
        config.ServiceURL = stub.Url;
        config.AuthenticationRegion = "eu-west-1";
        return new AmazonEC2Client(new BasicAWSCredentials("AKIDLOCALSTUB0000000", "local-stub-secret"), config);
    }

    private static Func<HttpListenerContext, Task> Xml(int status, string body) => async ctx =>
    {
        ctx.Response.StatusCode = status;
        ctx.Response.ContentType = "text/xml";
        var bytes = Encoding.UTF8.GetBytes(body);
        await ctx.Response.OutputStream.WriteAsync(bytes);
        ctx.Response.Close();
    };

    private static string Error(string code) =>
        $"<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response><Errors><Error><Code>{code}</Code><Message>stub</Message></Error></Errors><RequestID>r-1</RequestID></Response>";

    [Fact]
    public async Task An_empty_tag_value_unmarshals_as_an_empty_string_not_null()
    {
        // The product writes empty intent values (openUk = ""), and ReadOwned refuses a tag whose Value is null. If the SDK
        // produced null for <value/>, every box carrying such a tag would be refused live.
        using var stub = new Stub(Xml(200, """
            <?xml version="1.0" encoding="UTF-8"?>
            <DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/">
              <requestId>r-1</requestId>
              <reservationSet><item><reservationId>r-1</reservationId><ownerId>987654321098</ownerId>
                <instancesSet><item><instanceId>i-123abc</instanceId>
                  <tagSet>
                    <item><key>openUk</key><value/></item>
                    <item><key>closeUk</key><value></value></item>
                    <item><key>managedBy</key><value>spot-gatekeeper</value></item>
                  </tagSet>
                </item></instancesSet>
              </item></reservationSet>
            </DescribeInstancesResponse>
            """));
        using var ec2 = Client(stub);
        var r = await ec2.DescribeInstancesAsync(new DescribeInstancesRequest { InstanceIds = ["i-123abc"] });
        var tags = r.Reservations[0].Instances[0].Tags.ToDictionary(t => t.Key, t => t.Value);
        Assert.Equal("", tags["openUk"]);
        Assert.Equal("", tags["closeUk"]);
        Assert.Equal("spot-gatekeeper", tags["managedBy"]);
    }

    public static TheoryData<string, Func<HttpListenerContext, Task>> WriteFailures() => new()
    {
        { "500 InternalError", Xml(500, Error("InternalError")) },
        { "503 Unavailable", Xml(503, Error("Unavailable")) },
        { "400 RequestLimitExceeded (throttling)", Xml(400, Error("RequestLimitExceeded")) },
        { "connection dropped before an answer", ctx => { ctx.Response.Abort(); return Task.CompletedTask; } },
    };

    [Theory, MemberData(nameof(WriteFailures))]
    public async Task One_write_with_the_no_retry_configuration_is_one_request_on_the_wire(string label, Func<HttpListenerContext, Task> answer)
    {
        _ = label;
        using var stub = new Stub(answer);
        using var ec2 = Client(stub);
        await Assert.ThrowsAnyAsync<Exception>(() => ec2.StopInstancesAsync(new StopInstancesRequest { InstanceIds = ["i-123abc"] }));
        await Task.Delay(200); // a retry, if the SDK made one, would arrive well within this
        Assert.Equal(1, Volatile.Read(ref stub.Requests));
    }

    /// <summary>
    /// Clock skew: AWS refuses a request signed with a skewed clock before executing it. Measured here: how many requests the
    /// no-retry client sends when the answer is a skew refusal carrying a server Date one hour away. Either way at most one
    /// request could have executed (the refused one did not); this pins what the SDK does, so a change is noticed.
    /// </summary>
    [Theory]
    [InlineData("RequestExpired", 400)]
    [InlineData("RequestTimeTooSkewed", 403)]
    [InlineData("SignatureDoesNotMatch", 403)]
    public async Task A_skew_refusal_with_the_no_retry_configuration_is_one_request_on_the_wire(string code, int status)
    {
        using var stub = new Stub(async ctx =>
        {
            ctx.Response.Headers["Date"] = DateTime.UtcNow.AddHours(1).ToString("r", System.Globalization.CultureInfo.InvariantCulture);
            await Xml(status, Error(code))(ctx);
        });
        using var ec2 = Client(stub);
        await Assert.ThrowsAnyAsync<Exception>(() => ec2.StopInstancesAsync(new StopInstancesRequest { InstanceIds = ["i-123abc"] }));
        await Task.Delay(200);
        Assert.Equal(1, Volatile.Read(ref stub.Requests));
    }

    [Fact]
    public async Task The_same_stub_shows_the_ordinary_read_client_does_retry_so_the_count_above_is_meaningful()
    {
        using var stub = new Stub(Xml(500, Error("InternalError")));
        var config = new AmazonEC2Config { ServiceURL = stub.Url, AuthenticationRegion = "eu-west-1", MaxErrorRetry = 1 };
        using var ec2 = new AmazonEC2Client(new BasicAWSCredentials("AKIDLOCALSTUB0000000", "local-stub-secret"), config);
        await Assert.ThrowsAnyAsync<Exception>(() => ec2.DescribeInstancesAsync(new DescribeInstancesRequest()));
        Assert.Equal(2, Volatile.Read(ref stub.Requests));
    }

    // ───────────────────────── slice 3: the real Cost Explorer client (JSON protocol) ─────────────────────────

    private static AmazonCostExplorerClient Cost(Stub stub)
    {
        var config = SdkAwsClients.NoRetryCostConfig();
        config.ServiceURL = stub.Url;
        config.AuthenticationRegion = "us-east-1";
        return new AmazonCostExplorerClient(new BasicAWSCredentials("AKIDLOCALSTUB0000000", "local-stub-secret"), config);
    }

    private static Func<HttpListenerContext, Task> Json(int status, string body, Action<string>? seen = null) => async ctx =>
    {
        if (seen is not null) { using var r = new StreamReader(ctx.Request.InputStream, Encoding.UTF8); seen(await r.ReadToEndAsync()); }
        ctx.Response.StatusCode = status;
        ctx.Response.ContentType = "application/x-amz-json-1.1";
        var bytes = Encoding.UTF8.GetBytes(body);
        await ctx.Response.OutputStream.WriteAsync(bytes);
        ctx.Response.Close();
    };

    private static string JsonError(string type) => $$"""{"__type":"{{type}}","message":"local stub refusal"}""";

    private static System.Text.Json.Nodes.JsonNode? Canonical(System.Text.Json.Nodes.JsonNode? n) => n switch
    {
        System.Text.Json.Nodes.JsonObject o => new System.Text.Json.Nodes.JsonObject(o.OrderBy(p => p.Key, StringComparer.Ordinal).Select(p => KeyValuePair.Create(p.Key, Canonical(p.Value)))),
        System.Text.Json.Nodes.JsonArray a => new System.Text.Json.Nodes.JsonArray(a.Select(Canonical).ToArray()),
        _ => n?.DeepClone(),
    };

    [Fact]
    public async Task The_cost_query_on_the_wire_is_exactly_the_server_built_one()
    {
        string? body = null;
        string? target = null;
        using var stub = new Stub(async ctx =>
        {
            target = ctx.Request.Headers["X-Amz-Target"];
            await Json(200, """{"ResultsByTime":[{"TimePeriod":{"Start":"2026-11-01","End":"2026-11-26"},"Total":{"UnblendedCost":{"Amount":"1.5","Unit":"USD"}},"Groups":[],"Estimated":true}],"GroupDefinitions":[]}""", b => body = b)(ctx);
        });
        using var ce = Cost(stub);
        var r = await ce.GetCostAndUsageAsync(CostService.Query("987654321098", "n" + new string('a', 24), new CostWindow("2026-11-01", "2026-11-26")));
        Assert.Equal("AWSInsightsIndexService.GetCostAndUsage", target);
        var expected = """
            {"TimePeriod":{"Start":"2026-11-01","End":"2026-11-26"},"Granularity":"MONTHLY","Metrics":["UnblendedCost"],
             "Filter":{"And":[{"Dimensions":{"Key":"LINKED_ACCOUNT","Values":["987654321098"]}},
               {"Tags":{"Key":"managedBy","Values":["spot-gatekeeper"],"MatchOptions":["EQUALS","CASE_SENSITIVE"]}},
               {"Tags":{"Key":"spotOrg","Values":["naaaaaaaaaaaaaaaaaaaaaaaa"],"MatchOptions":["EQUALS","CASE_SENSITIVE"]}}]},
             "BillingViewArn":"arn:aws:billing::987654321098:billingview/primary"}
            """;
        Assert.Equal(Canonical(System.Text.Json.Nodes.JsonNode.Parse(expected))!.ToJsonString(), Canonical(System.Text.Json.Nodes.JsonNode.Parse(body!))!.ToJsonString());
        Assert.Equal("1.5", r.ResultsByTime[0].Total["UnblendedCost"].Amount);
        Assert.Equal(1, Volatile.Read(ref stub.Requests));
    }

    public static TheoryData<string, Func<HttpListenerContext, Task>> CostFailures() => new()
    {
        { "500 InternalServerError", Json(500, JsonError("InternalServerError")) },
        { "503 ServiceUnavailable", Json(503, JsonError("ServiceUnavailableException")) },
        { "400 LimitExceededException (throttling)", Json(400, JsonError("LimitExceededException")) },
        { "400 ThrottlingException", Json(400, JsonError("ThrottlingException")) },
        { "connection dropped before an answer", ctx => { ctx.Response.Abort(); return Task.CompletedTask; } },
    };

    [Theory, MemberData(nameof(CostFailures))]
    public async Task One_cost_query_with_the_no_retry_configuration_is_one_billed_request_on_the_wire(string label, Func<HttpListenerContext, Task> answer)
    {
        _ = label;
        using var stub = new Stub(answer);
        using var ce = Cost(stub);
        await Assert.ThrowsAnyAsync<Exception>(() => ce.GetCostAndUsageAsync(CostService.Query("987654321098", "n" + new string('a', 24), new CostWindow("2026-11-01", "2026-11-26"))));
        await Task.Delay(200);
        Assert.Equal(1, Volatile.Read(ref stub.Requests));
    }

    [Fact]
    public async Task A_cost_access_refusal_reaches_the_service_with_the_name_and_status_it_maps_to_rejected()
    {
        using var stub = new Stub(Json(400, JsonError("AccessDeniedException")));
        using var ce = Cost(stub);
        var e = await Assert.ThrowsAnyAsync<AmazonServiceException>(() => ce.GetCostAndUsageAsync(CostService.Query("987654321098", "n" + new string('a', 24), new CostWindow("2026-11-01", "2026-11-26"))));
        Assert.Equal(("AccessDeniedException", HttpStatusCode.BadRequest), (e.ErrorCode, e.StatusCode));
        Assert.Equal(1, Volatile.Read(ref stub.Requests));
    }
}
