using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Amazon.EC2.Model;
using AwsAdapter.Aws;
using AwsAdapter.Secrets;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace AwsAdapter.Tests;

/// <summary>The slice-1 read routes over HTTP: credential first, wire shape, stable error codes, size limit.</summary>
public class ReadRouteTests
{
    private static (WebApplicationFactory<Program>, FakeAws) App(bool vendorKey = true)
    {
        var aws = new FakeAws();
        var f = new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
        {
            b.UseSetting("VENDOR_ROLE_ARN", FakeAws.VendorArn);
            b.ConfigureTestServices(s =>
            {
                s.AddSingleton<ISecretSource>(new FakeSecretSource(Adapter.Fields(vendor: vendorKey)));
                s.AddSingleton<IAwsClients>(aws);
            });
        });
        return (f, aws);
    }

    private static object Binding(string account = FakeAws.Customer) => new
    {
        connectionId = "cc" + new string('1', 24), accountId = account, regions = new[] { "eu-west-1" },
        roleArn = $"arn:aws:iam::{account}:role/customer-inventory", externalId = "random-connection-external-id", vendorPrincipal = FakeAws.VendorArn,
    };

    private static HttpRequestMessage Post(string path, object body, string? credential = Adapter.Credential)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body) };
        if (credential is not null) req.Headers.TryAddWithoutValidation("x-adapter-credential", credential);
        return req;
    }

    [Theory]
    [InlineData("/v1/read/inventory")]
    [InlineData("/v1/read/vm")]
    public async Task A_read_without_the_credential_is_refused_before_any_aws_call(string path)
    {
        var (f, aws) = App();
        using (f)
        {
            var res = await f.CreateClient().SendAsync(Post(path, new { binding = Binding(), checkTrust = true, resourceId = "x" }, credential: null));
            Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
            Assert.Empty(aws.Calls);
        }
    }

    [Fact]
    public async Task Inventory_answers_the_camel_case_wire_shape()
    {
        var (f, aws) = App();
        using (f)
        {
            aws.Ec2Answer = _ => new DescribeInstancesResponse { Reservations = [new Reservation { OwnerId = FakeAws.Customer, Instances = [new Amazon.EC2.Model.Instance { InstanceId = "i-123abc", Tags = [new Amazon.EC2.Model.Tag("Name", "one")] }] }] };
            var res = await f.CreateClient().SendAsync(Post("/v1/read/inventory", new { binding = Binding(), checkTrust = false }));
            Assert.Equal(HttpStatusCode.OK, res.StatusCode);
            using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
            var r = doc.RootElement;
            Assert.True(r.GetProperty("complete").GetBoolean());
            Assert.Equal("one", r.GetProperty("resources")[0].GetProperty("name").GetString());
            Assert.Equal(0, r.GetProperty("errors").GetArrayLength());
            Assert.True(DateTime.TryParse(r.GetProperty("asOf").GetString(), out _));
        }
    }

    [Fact]
    public async Task Vm_answers_facts_for_the_api_to_build_details()
    {
        var (f, aws) = App();
        using (f)
        {
            aws.Ec2Answer = _ => new DescribeInstancesResponse { Reservations = [new Reservation { OwnerId = FakeAws.Customer, Instances = [new Amazon.EC2.Model.Instance { InstanceId = "i-123abc", RootDeviceType = Amazon.EC2.DeviceType.InstanceStore }] }] };
            var res = await f.CreateClient().SendAsync(Post("/v1/read/vm", new { binding = Binding(), resourceId = $"arn:aws:ec2:eu-west-1:{FakeAws.Customer}:instance/i-123abc" }));
            Assert.Equal(HttpStatusCode.OK, res.StatusCode);
            var body = await res.Content.ReadAsStringAsync();
            Assert.Contains("\"rootDeviceType\":\"instance-store\"", body);
            Assert.Contains("\"powerFacts\":null", body);
        }
    }

    [Theory]
    [InlineData("111111111111", 403, "identity-binding-invalid")]
    public async Task A_refusal_answers_its_status_and_stable_code(string account, int status, string code)
    {
        var (f, aws) = App();
        using (f)
        {
            var res = await f.CreateClient().SendAsync(Post("/v1/read/inventory", new { binding = new { connectionId = "cc" + new string('1', 24), accountId = account, regions = new[] { "eu-west-1" }, roleArn = $"arn:aws:iam::{FakeAws.Customer}:role/x", externalId = "e-x", vendorPrincipal = FakeAws.VendorArn }, checkTrust = false }));
            Assert.Equal(status, (int)res.StatusCode);
            Assert.Equal(code, await Adapter.Code(res));
            Assert.Empty(aws.Calls);
        }
    }

    [Fact]
    public async Task Without_the_vendor_key_a_read_answers_vendor_unconfigured()
    {
        var (f, aws) = App(vendorKey: false);
        using (f)
        {
            var res = await f.CreateClient().SendAsync(Post("/v1/read/inventory", new { binding = Binding(), checkTrust = false }));
            Assert.Equal(HttpStatusCode.ServiceUnavailable, res.StatusCode);
            Assert.Equal("vendor-unconfigured", await Adapter.Code(res));
            Assert.Empty(aws.Calls);
        }
    }

    [Fact]
    public async Task A_malformed_body_is_refused_without_detail_and_without_aws_calls()
    {
        var (f, aws) = App();
        using (f)
        {
            var req = new HttpRequestMessage(HttpMethod.Post, "/v1/read/inventory") { Content = new StringContent("{not json", Encoding.UTF8, "application/json") };
            req.Headers.TryAddWithoutValidation("x-adapter-credential", Adapter.Credential);
            var res = await f.CreateClient().SendAsync(req);
            Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
            Assert.DoesNotContain("not json", await res.Content.ReadAsStringAsync());
            Assert.Empty(aws.Calls);
        }
    }

    [Fact]
    public async Task A_body_over_64_kib_is_refused()
    {
        var (f, aws) = App();
        using (f)
        {
            var big = new { binding = Binding(), resourceId = new string('x', 70 * 1024) };
            var res = await f.CreateClient().SendAsync(Post("/v1/read/vm", big));
            Assert.True(res.StatusCode is HttpStatusCode.RequestEntityTooLarge or HttpStatusCode.BadRequest, $"status {(int)res.StatusCode}");
            Assert.Empty(aws.Calls);
        }
    }
}
