using System.Net;
using System.Text.Json;
using Amazon.EC2;
using Amazon.EC2.Model;
using Amazon.Runtime;
using Amazon.SecurityToken.Model;
using AwsAdapter.Aws;
using AwsAdapter.Secrets;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace AwsAdapter.Tests;

/// <summary>A recording fake of the AWS ports: every call, the credentials each client was built with, and disposals.</summary>
internal sealed class FakeAws : IAwsClients
{
    public readonly List<string> Calls = [];
    public readonly List<AssumeRoleRequest> AssumeRoles = [];
    public readonly List<AmazonWebServiceRequest> Ec2Requests = [];
    public readonly List<string> ClientCredentials = [];
    public int StsDisposed, Ec2Disposed, Identities;
    /// <summary>Run on every client disposal (slice 2: a disposal that throws after a write must never read as not-sent).</summary>
    public Action? OnStsDispose, OnEc2Dispose;
    public Func<AssumeRoleRequest, AssumeRoleResponse> AssumeRole;
    public Func<int, GetCallerIdentityResponse> Identity;
    public Func<AmazonWebServiceRequest, object> Ec2Answer;
    /// <summary>When set, answers by the access key the EC2 client was built with (isolation tests).</summary>
    public Func<string, AmazonWebServiceRequest, object>? Ec2ByKey;

    public const string VendorArn = "arn:aws:iam::123456789012:role/vendor-runtime";
    public const string Customer = "987654321098";
    public static Credentials Good() => new() { AccessKeyId = "ASIATEMPORARYKEY0001", SecretAccessKey = "test-secret", SessionToken = "test-session", Expiration = DateTime.UtcNow.AddMinutes(15) };

    public FakeAws()
    {
        AssumeRole = r => r.RoleArn == VendorArn || r.ExternalId == "random-connection-external-id"
            ? new AssumeRoleResponse { Credentials = Good() }
            : throw Denied("sensitive-provider-error");
        Identity = n => n == 1
            ? new GetCallerIdentityResponse { Account = "123456789012", Arn = "arn:aws:sts::123456789012:assumed-role/vendor-runtime/test" }
            : new GetCallerIdentityResponse { Account = Customer, Arn = $"arn:aws:sts::{Customer}:assumed-role/customer-inventory/test" };
        Ec2Answer = _ => new DescribeInstancesResponse { Reservations = [] };
    }

    public static AmazonServiceException Denied(string message, string code = "AccessDenied") =>
        new(message, ErrorType.Sender, code, "req-1", HttpStatusCode.Forbidden);

    public IStsPort Sts(AWSCredentials credentials, string region) { Record(credentials); return new S(this); }
    public IEc2Port Ec2(AWSCredentials credentials, string region) { Record(credentials); return new E(this, credentials.GetCredentials().AccessKey); }
    public readonly List<string> NoRetryClients = [];
    public IEc2Port Ec2NoRetry(AWSCredentials credentials, string region) { Record(credentials); lock (NoRetryClients) NoRetryClients.Add(region); return new E(this, credentials.GetCredentials().AccessKey); }
    private void Record(AWSCredentials c) { lock (ClientCredentials) ClientCredentials.Add(c.GetCredentials().AccessKey); }

    private sealed class S(FakeAws f) : IStsPort
    {
        public Task<GetCallerIdentityResponse> GetCallerIdentityAsync(CancellationToken ct) { lock (f.Calls) f.Calls.Add("sts:GetCallerIdentity"); return Task.FromResult(f.Identity(Interlocked.Increment(ref f.Identities))); }
        public Task<AssumeRoleResponse> AssumeRoleAsync(AssumeRoleRequest r, CancellationToken ct) { lock (f.Calls) { f.Calls.Add("sts:AssumeRole"); f.AssumeRoles.Add(r); } return Task.FromResult(f.AssumeRole(r)); }
        public void Dispose() { f.StsDisposed++; f.OnStsDispose?.Invoke(); }
    }

    private sealed class E(FakeAws f, string key) : IEc2Port
    {
        private Task<T> Do<T>(AmazonWebServiceRequest r)
        {
            lock (f.Ec2Requests) { f.Calls.Add("ec2:" + r.GetType().Name); f.Ec2Requests.Add(r); }
            var o = f.Ec2ByKey is { } byKey ? byKey(key, r) : f.Ec2Answer(r);
            return o is Exception e ? Task.FromException<T>(e) : Task.FromResult((T)o);
        }
        public Task<DescribeInstancesResponse> DescribeInstancesAsync(DescribeInstancesRequest r, CancellationToken ct) => Do<DescribeInstancesResponse>(r);
        public Task<DescribeInstanceTypesResponse> DescribeInstanceTypesAsync(DescribeInstanceTypesRequest r, CancellationToken ct) => Do<DescribeInstanceTypesResponse>(r);
        public Task<DescribeInstanceAttributeResponse> DescribeInstanceAttributeAsync(DescribeInstanceAttributeRequest r, CancellationToken ct) => Do<DescribeInstanceAttributeResponse>(r);
        public Task<DescribeSpotInstanceRequestsResponse> DescribeSpotInstanceRequestsAsync(DescribeSpotInstanceRequestsRequest r, CancellationToken ct) => Do<DescribeSpotInstanceRequestsResponse>(r);
        public Task<StartInstancesResponse> StartInstancesAsync(StartInstancesRequest r, CancellationToken ct) => Do<StartInstancesResponse>(r);
        public Task<StopInstancesResponse> StopInstancesAsync(StopInstancesRequest r, CancellationToken ct) => Do<StopInstancesResponse>(r);
        public Task<CreateTagsResponse> CreateTagsAsync(CreateTagsRequest r, CancellationToken ct) => Do<CreateTagsResponse>(r);
        public void Dispose() { f.Ec2Disposed++; f.OnEc2Dispose?.Invoke(); }
    }
}

/// <summary>Port of packages/api/src/providers/aws/aws-live-sdk.spec.ts (plan §5 slice 1), plus the Vault-key vendor hop.</summary>
public class ReadServiceTests
{
    private const string Customer = FakeAws.Customer;
    private static readonly string Resource = $"arn:aws:ec2:eu-west-1:{Customer}:instance/i-123abc";

    private static CustomerBinding Binding(string? account = null, string[]? regions = null, string? vendor = null, string? role = null) =>
        new("cc" + new string('1', 24), account ?? Customer, regions ?? ["eu-west-1"], role ?? $"arn:aws:iam::{Customer}:role/customer-inventory",
            "random-connection-external-id", vendor ?? FakeAws.VendorArn);

    private static (ReadService, FakeAws) Service(bool vendorKey = true, string? vendorArn = FakeAws.VendorArn)
    {
        var aws = new FakeAws();
        var secrets = AdapterSecrets.FromFields(vendorKey ? Adapter.Fields(vendor: true) : Adapter.Fields(vendor: false));
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["VENDOR_ROLE_ARN"] = vendorArn }).Build();
        return (new ReadService(new IdentityChain(aws, secrets, config), aws), aws);
    }

    private static async Task<AdapterException> Fails(Func<Task> act) => await Assert.ThrowsAsync<AdapterException>(act);

    private static DescribeInstancesResponse One(Amazon.EC2.Model.Instance vm, string? owner = Customer) => new() { Reservations = [new Reservation { OwnerId = owner, Instances = [vm] }] };

    // ---- identity chain ----

    [Fact]
    public async Task Checks_both_identities_proves_externalid_denial_and_counts_empty_inventory_complete()
    {
        var (svc, aws) = Service();
        var result = await svc.Inventory(Binding(), checkTrust: true, CancellationToken.None);
        Assert.True(result.Complete); Assert.Empty(result.Resources); Assert.Empty(result.Errors);
        // Vendor hop first (no ExternalId, the vendor role), then the customer's role with its ExternalId, missing and wrong.
        Assert.Equal(FakeAws.VendorArn, aws.AssumeRoles[0].RoleArn);
        Assert.Null(aws.AssumeRoles[0].ExternalId);
        Assert.Equal(["random-connection-external-id", null, "random-connection-external-id-invalid"], aws.AssumeRoles.Skip(1).Select(r => r.ExternalId));
        Assert.Equal($"arn:aws:iam::{Customer}:role/customer-inventory", aws.AssumeRoles[1].RoleArn);
        Assert.Equal("cc" + new string('1', 24), aws.AssumeRoles[1].RoleSessionName);
        Assert.Equal(900, aws.AssumeRoles[1].DurationSeconds);
        Assert.Null(aws.AssumeRoles[1].Policy);
        Assert.Equal(2, aws.Identities);
        Assert.Contains("ec2:DescribeInstancesRequest", aws.Calls);
        var json = JsonSerializer.Serialize(result);
        Assert.DoesNotContain("test-secret", json); Assert.DoesNotContain("test-session", json); Assert.DoesNotContain("external-id", json);
    }

    [Fact]
    public async Task The_first_hop_uses_the_vault_key_and_only_becomes_the_vendor_role()
    {
        var (svc, aws) = Service();
        await svc.Inventory(Binding(), false, CancellationToken.None);
        Assert.Equal(Adapter.KeyId, aws.ClientCredentials[0]);            // the user-key STS client
        Assert.Equal("spot-adapter-vendor", aws.AssumeRoles[0].RoleSessionName);
        Assert.All(aws.ClientCredentials.Skip(1), k => Assert.Equal("ASIATEMPORARYKEY0001", k)); // every later client: temporary credentials
    }

    [Theory]
    [InlineData(1, "vendor-identity-mismatch")]
    [InlineData(2, "customer-identity-mismatch")]
    public async Task Rejects_a_mismatched_identity_before_reading_any_ec2_data(int which, string code)
    {
        var (svc, aws) = Service();
        var original = aws.Identity;
        aws.Identity = n => n == which ? new GetCallerIdentityResponse { Account = original(n).Account, Arn = "arn:aws:sts::123456789012:assumed-role/unexpected/test" } : original(n);
        Assert.Equal(code, (await Fails(() => svc.Inventory(Binding(), false, CancellationToken.None))).Code);
        Assert.DoesNotContain(aws.Calls, c => c.StartsWith("ec2:"));
    }

    [Fact]
    public async Task Refuses_permissive_customer_trust_that_accepts_a_missing_externalid()
    {
        var (svc, aws) = Service();
        aws.AssumeRole = _ => new AssumeRoleResponse { Credentials = FakeAws.Good() };
        Assert.Equal("external-id-not-enforced", (await Fails(() => svc.Inventory(Binding(), true, CancellationToken.None))).Code);
        Assert.DoesNotContain(aws.Calls, c => c.StartsWith("ec2:"));
    }

    [Theory]
    [InlineData("account")]
    [InlineData("vendor")]
    [InlineData("region")]
    [InlineData("no-regions")]
    [InlineData("role")]
    public async Task Refuses_a_substituted_binding_before_calling_aws(string bad)
    {
        var (svc, aws) = Service();
        var b = bad switch
        {
            "account" => Binding(account: "111111111111"),
            "vendor" => Binding(vendor: "arn:aws:iam::123456789012:role/other"),
            "region" => Binding(regions: ["cn-north-1"]),
            "no-regions" => Binding(regions: []),
            _ => Binding(role: "arn:aws:iam::111111111111:role/customer-inventory"),
        };
        Assert.Equal("identity-binding-invalid", (await Fails(() => svc.Inventory(b, false, CancellationToken.None))).Code);
        Assert.Empty(aws.Calls);
    }

    [Theory]
    [InlineData(false, FakeAws.VendorArn)]
    [InlineData(true, null)]
    [InlineData(true, "not-an-arn")]
    public async Task Answers_vendor_unconfigured_without_any_aws_call(bool key, string? vendorArn)
    {
        var (svc, aws) = Service(vendorKey: key, vendorArn: vendorArn);
        var e = await Fails(() => svc.Inventory(Binding(), false, CancellationToken.None));
        Assert.Equal(503, e.Status); Assert.Equal("vendor-unconfigured", e.Code);
        Assert.Empty(aws.Calls);
    }

    public static TheoryData<string, Credentials?> BadCredentials => new()
    {
        { "null", null },
        { "expired", new Credentials { AccessKeyId = "ASIAEXPIREDKEY000001", SecretAccessKey = "b", SessionToken = "c", Expiration = DateTime.UtcNow.AddSeconds(-1) } },
        { "no-expiration", new Credentials { AccessKeyId = "ASIAEXPIREDKEY000001", SecretAccessKey = "b", SessionToken = "c" } },
        { "no-token", new Credentials { AccessKeyId = "ASIAEXPIREDKEY000001", SecretAccessKey = "b", Expiration = DateTime.UtcNow.AddMinutes(5) } },
    };

    [Theory]
    [MemberData(nameof(BadCredentials))]
    public async Task Rejects_incomplete_or_expired_customer_credentials_before_using_them(string label, Credentials? creds)
    {
        _ = label;
        var (svc, aws) = Service();
        aws.AssumeRole = r => r.RoleArn == FakeAws.VendorArn ? new AssumeRoleResponse { Credentials = FakeAws.Good() } : new AssumeRoleResponse { Credentials = creds };
        var e = await Fails(() => svc.Vm(Binding(), Resource, null, CancellationToken.None));
        Assert.Equal("provider-unavailable", e.Code);
        Assert.Contains("incomplete temporary credentials", e.Message);
        Assert.Equal(1, aws.Identities);
        Assert.DoesNotContain(aws.Calls, c => c.StartsWith("ec2:"));
    }

    [Fact]
    public async Task Rejects_incomplete_vendor_hop_credentials_before_any_identity_check()
    {
        var (svc, aws) = Service();
        aws.AssumeRole = _ => new AssumeRoleResponse { Credentials = null };
        Assert.Equal("provider-unavailable", (await Fails(() => svc.Inventory(Binding(), false, CancellationToken.None))).Code);
        Assert.Equal(0, aws.Identities);
    }

    [Theory]
    [InlineData("AccessDenied", 403, "permission-denied")]
    [InlineData("Throttling", 503, "provider-unavailable")]
    public async Task Maps_an_identity_step_failure_without_its_raw_message(string code, int status, string mapped)
    {
        var (svc, aws) = Service();
        aws.AssumeRole = _ => throw FakeAws.Denied("sensitive-sts-body", code);
        var e = await Fails(() => svc.Inventory(Binding(), false, CancellationToken.None));
        Assert.Equal(status, e.Status); Assert.Equal(mapped, e.Code);
        Assert.DoesNotContain("sensitive", e.Message);
    }

    // ---- inventory ----

    [Fact]
    public async Task Follows_pagination_and_reports_a_denied_region_without_claiming_complete_inventory()
    {
        var (svc, aws) = Service();
        var n = 0;
        aws.Ec2Answer = _ => ++n switch
        {
            1 => new DescribeInstancesResponse { Reservations = [new Reservation { OwnerId = Customer, Instances = [new Amazon.EC2.Model.Instance { InstanceId = "i-123abc", InstanceLifecycle = InstanceLifecycleType.Spot, State = new InstanceState { Name = InstanceStateName.Running }, Tags = [new Amazon.EC2.Model.Tag("Name", "one")] }] }], NextToken = "page2" },
            2 => new DescribeInstancesResponse { Reservations = [] },
            _ => FakeAws.Denied("secret provider body"),
        };
        var result = await svc.Inventory(Binding(regions: ["eu-west-1", "us-east-1"]), false, CancellationToken.None);
        Assert.Equal("page2", ((DescribeInstancesRequest)aws.Ec2Requests[1]).NextToken);
        Assert.False(result.Complete);
        var r = Assert.Single(result.Resources);
        Assert.Equal(($"arn:aws:ec2:eu-west-1:{Customer}:instance/i-123abc", "one", true, "running"), (r.Id, r.Name, r.Spot, r.State));
        Assert.Equal([new InventoryError("us-east-1", "permission-denied")], result.Errors);
        Assert.DoesNotContain("secret provider body", JsonSerializer.Serialize(result));
    }

    [Fact]
    public async Task Stops_a_repeated_pagination_token()
    {
        var (svc, aws) = Service();
        aws.Ec2Answer = _ => new DescribeInstancesResponse { Reservations = [], NextToken = "repeat" };
        var result = await svc.Inventory(Binding(), false, CancellationToken.None);
        Assert.False(result.Complete);
        Assert.Equal("inventory-unavailable", Assert.Single(result.Errors).Code);
        Assert.Equal(2, aws.Ec2Requests.Count);
    }

    [Fact]
    public async Task Refuses_a_foreign_reservation()
    {
        var (svc, aws) = Service();
        aws.Ec2Answer = _ => One(new Amazon.EC2.Model.Instance { InstanceId = "i-123abc" }, owner: "111111111111");
        var result = await svc.Inventory(Binding(), false, CancellationToken.None);
        Assert.False(result.Complete); Assert.Empty(result.Resources);
    }

    // ---- one VM ----

    [Fact]
    public async Task Reads_one_exact_vm_never_maxresults_and_returns_only_safe_facts()
    {
        var (svc, aws) = Service();
        aws.Ec2Answer = r => r is DescribeInstancesRequest
            ? One(new Amazon.EC2.Model.Instance { InstanceId = "i-123abc", InstanceType = InstanceType.FindValue("m7i.large"), InstanceLifecycle = InstanceLifecycleType.Spot, RootDeviceType = DeviceType.Ebs,
                State = new InstanceState { Name = InstanceStateName.Running }, PrivateIpAddress = "10.0.0.1", ClientToken = "sensitive-client-token",
                Tags = [new Amazon.EC2.Model.Tag("Name", "safe-name"), new Amazon.EC2.Model.Tag("password", "sensitive-tag")] })
            : FakeAws.Denied("optional", "UnauthorizedOperation");
        var result = await svc.Vm(Binding(), Resource, null, CancellationToken.None);
        var first = (DescribeInstancesRequest)aws.Ec2Requests[0];
        Assert.Equal(["i-123abc"], first.InstanceIds);
        Assert.Null(first.MaxResults);
        Assert.Equal(new VmInstanceFacts("i-123abc", "safe-name", "running", "m7i.large", "spot", "ebs"), result.Instance);
        Assert.Equal("eu-west-1", result.Region);
        Assert.Equal(2, aws.Identities);
        Assert.Equal(3, aws.StsDisposed); // user-key, vendor and customer STS clients
        Assert.Equal(1, aws.Ec2Disposed);
        var json = JsonSerializer.Serialize(result);
        foreach (var s in new[] { "10.0.0.1", "sensitive-", "test-secret", "test-session" }) Assert.DoesNotContain(s, json);
    }

    [Fact]
    public async Task Passes_the_api_built_session_policy_to_the_customer_hop_only()
    {
        var (svc, aws) = Service();
        aws.Ec2Answer = _ => One(new Amazon.EC2.Model.Instance { InstanceId = "i-123abc" });
        await svc.Vm(Binding(), Resource, """{"Version":"2012-10-17","Statement":[]}""", CancellationToken.None);
        Assert.Null(aws.AssumeRoles[0].Policy);
        Assert.Equal("""{"Version":"2012-10-17","Statement":[]}""", aws.AssumeRoles[1].Policy);
    }

    public static TheoryData<string, DescribeInstanceTypesResponse, string?> Storage => new()
    {
        { "absent", new() { InstanceTypes = [new InstanceTypeInfo { InstanceType = InstanceType.FindValue("m7i.large"), InstanceStorageSupported = false }] }, "absent" },
        { "present", new() { InstanceTypes = [new InstanceTypeInfo { InstanceType = InstanceType.FindValue("m7i.large"), InstanceStorageSupported = true }] }, "present" },
        { "unset", new() { InstanceTypes = [new InstanceTypeInfo { InstanceType = InstanceType.FindValue("m7i.large") }] }, null },
        { "info-present", new() { InstanceTypes = [new InstanceTypeInfo { InstanceType = InstanceType.FindValue("m7i.large"), InstanceStorageSupported = false, InstanceStorageInfo = new InstanceStorageInfo { TotalSizeInGB = 100 } }] }, null },
        { "more-pages", new() { InstanceTypes = [new InstanceTypeInfo { InstanceType = InstanceType.FindValue("m7i.large"), InstanceStorageSupported = false }], NextToken = "more" }, null },
        { "other-type", new() { InstanceTypes = [new InstanceTypeInfo { InstanceType = InstanceType.FindValue("other.large"), InstanceStorageSupported = false }] }, null },
        { "two", new() { InstanceTypes = [new InstanceTypeInfo { InstanceType = InstanceType.FindValue("m7i.large"), InstanceStorageSupported = false }, new InstanceTypeInfo { InstanceType = InstanceType.FindValue("m7i.large"), InstanceStorageSupported = false }] }, null },
        { "empty", new() { InstanceTypes = [] }, null },
        { "null-entry", new() { InstanceTypes = [null!] }, null },
        { "null-list", new() { InstanceTypes = null }, null },
    };

    [Theory]
    [MemberData(nameof(Storage))]
    public async Task Binds_optional_storage_evidence_to_exactly_the_observed_instance_type(string label, DescribeInstanceTypesResponse body, string? expected)
    {
        _ = label;
        var (svc, aws) = Service();
        aws.Ec2Answer = r => r is DescribeInstancesRequest ? One(new Amazon.EC2.Model.Instance { InstanceId = "i-123abc", InstanceType = InstanceType.FindValue("m7i.large"), RootDeviceType = DeviceType.Ebs }) : body;
        var result = await svc.Vm(Binding(), Resource, null, CancellationToken.None);
        Assert.Equal(expected, result.LocalStorage);
        Assert.Equal(2, aws.Ec2Requests.Count);
        Assert.Equal(["m7i.large"], ((DescribeInstanceTypesRequest)aws.Ec2Requests[1]).InstanceTypes);
    }

    [Theory]
    [InlineData("UnauthorizedOperation")]
    [InlineData("RequestTimeout")]
    public async Task Keeps_verified_vm_facts_when_optional_type_evidence_fails(string code)
    {
        var (svc, aws) = Service();
        aws.Ec2Answer = r => r is DescribeInstancesRequest ? One(new Amazon.EC2.Model.Instance { InstanceId = "i-123abc", InstanceType = InstanceType.FindValue("m7i.large"), RootDeviceType = DeviceType.Ebs }) : FakeAws.Denied("sensitive-type-response", code);
        var result = await svc.Vm(Binding(), Resource, null, CancellationToken.None);
        Assert.Equal("m7i.large", result.Instance.InstanceType);
        Assert.Null(result.LocalStorage);
        Assert.DoesNotContain("sensitive-type-response", JsonSerializer.Serialize(result));
    }

    [Theory]
    [InlineData("instance-store", "m7i.large")]
    [InlineData("ebs", null)]
    [InlineData("ebs", "invalid/type")]
    public async Task Makes_no_optional_type_read_without_usable_persistent_root_facts(string root, string? type)
    {
        var (svc, aws) = Service();
        aws.Ec2Answer = _ => One(new Amazon.EC2.Model.Instance { InstanceId = "i-123abc", RootDeviceType = DeviceType.FindValue(root), InstanceType = type is null ? null : InstanceType.FindValue(type) });
        await svc.Vm(Binding(), Resource, null, CancellationToken.None);
        Assert.Single(aws.Ec2Requests);
    }

    [Theory]
    [InlineData("arn:aws:ec2:eu-west-1:111111111111:instance/i-123abc")]
    [InlineData("arn:aws:ec2:us-east-1:987654321098:instance/i-123abc")]
    [InlineData("https://attacker.test/i-123abc")]
    public async Task Refuses_a_foreign_or_noncanonical_resource_before_aws_calls(string id)
    {
        var (svc, aws) = Service();
        var e = await Fails(() => svc.Vm(Binding(), id, null, CancellationToken.None));
        Assert.Equal(400, e.Status);
        Assert.Empty(aws.Calls);
    }

    public static TheoryData<string, DescribeInstancesResponse, int> Ambiguous => new()
    {
        { "none", new() { Reservations = [] }, 404 },
        { "foreign-owner", new() { Reservations = [new Reservation { OwnerId = "111111111111", Instances = [new Amazon.EC2.Model.Instance { InstanceId = "i-123abc" }] }] }, 503 },
        { "twice", new() { Reservations = [new Reservation { Instances = [new Amazon.EC2.Model.Instance { InstanceId = "i-123abc" }, new Amazon.EC2.Model.Instance { InstanceId = "i-123abc" }] }] }, 503 },
        { "other-first", new() { Reservations = [new Reservation { Instances = [new Amazon.EC2.Model.Instance { InstanceId = "i-other" }, new Amazon.EC2.Model.Instance { InstanceId = "i-123abc" }] }] }, 503 },
        { "next-token", new() { Reservations = [new Reservation { Instances = [new Amazon.EC2.Model.Instance { InstanceId = "i-123abc" }] }], NextToken = "x" }, 503 },
    };

    [Theory]
    [MemberData(nameof(Ambiguous))]
    public async Task Does_not_infer_identity_from_response_order_or_ambiguous_data(string label, DescribeInstancesResponse body, int status)
    {
        _ = label;
        var (svc, aws) = Service();
        aws.Ec2Answer = _ => body;
        Assert.Equal(status, (await Fails(() => svc.Vm(Binding(), Resource, null, CancellationToken.None))).Status);
    }

    [Theory]
    [InlineData("UnauthorizedOperation", 403)]
    [InlineData("InvalidInstanceID.NotFound", 404)]
    [InlineData("RequestTimeout", 503)]
    public async Task Sanitizes_a_detail_failure_and_always_disposes_its_client(string code, int status)
    {
        var (svc, aws) = Service();
        aws.Ec2Answer = _ => FakeAws.Denied("sensitive-provider-response", code);
        var e = await Fails(() => svc.Vm(Binding(), Resource, null, CancellationToken.None));
        Assert.Equal(status, e.Status);
        Assert.DoesNotContain("sensitive", e.Message);
        Assert.Equal(1, aws.Ec2Disposed);
    }

    // ---- optional Spot / protection observations ----

    private static Amazon.EC2.Model.Instance SpotVm => new() { InstanceId = "i-123abc", InstanceType = InstanceType.FindValue("m7i.large"), RootDeviceType = DeviceType.Ebs, InstanceLifecycle = InstanceLifecycleType.Spot, SpotInstanceRequestId = "sir-123abc" };
    private static SpotInstanceRequest Request(string? type = "persistent", string? state = "active", string id = "sir-123abc", string instance = "i-123abc") =>
        new() { SpotInstanceRequestId = id, InstanceId = instance, Type = type is null ? null : SpotInstanceType.FindValue(type), State = state is null ? null : SpotInstanceState.FindValue(state) };

    private static (ReadService, FakeAws) SpotService(Func<object> attribute, Func<object> spot)
    {
        var (svc, aws) = Service();
        aws.Ec2Answer = r => r switch
        {
            DescribeInstancesRequest => One(SpotVm),
            DescribeInstanceTypesRequest => new DescribeInstanceTypesResponse { InstanceTypes = [new InstanceTypeInfo { InstanceType = InstanceType.FindValue("m7i.large"), InstanceStorageSupported = false }] },
            DescribeInstanceAttributeRequest => attribute(),
            DescribeSpotInstanceRequestsRequest => spot(),
            _ => throw new InvalidOperationException("unexpected"),
        };
        return (svc, aws);
    }

    private static DescribeInstanceAttributeResponse Attr(string? id, bool? stop) => new() { InstanceAttribute = new InstanceAttribute { InstanceId = id, DisableApiStop = stop } };

    [Fact]
    public async Task Binds_observations_to_the_exact_vm_and_request()
    {
        var (svc, aws) = SpotService(() => Attr("i-123abc", false), () => new DescribeSpotInstanceRequestsResponse { SpotInstanceRequests = [Request()] });
        var r = await svc.Vm(Binding(), Resource, null, CancellationToken.None);
        Assert.Equal(new VmPowerFacts("persistent", "active", "disabled"), r.PowerFacts);
        Assert.Equal("absent", r.LocalStorage);
        var a = aws.Ec2Requests.OfType<DescribeInstanceAttributeRequest>().Single();
        Assert.Equal(("i-123abc", "disableApiStop"), (a.InstanceId, a.Attribute.Value));
        Assert.Equal(["sir-123abc"], aws.Ec2Requests.OfType<DescribeSpotInstanceRequestsRequest>().Single().SpotInstanceRequestIds);
        Assert.Equal(4, aws.Ec2Requests.Count);
    }

    public static TheoryData<string, DescribeInstanceAttributeResponse?> BadAttributes => new()
    {
        { "null", null }, { "empty", new() }, { "foreign", Attr("i-foreign", false) }, { "no-value", Attr("i-123abc", null) },
    };

    [Theory]
    [MemberData(nameof(BadAttributes))]
    public async Task Keeps_protection_unknown_for_a_missing_foreign_or_malformed_answer(string label, DescribeInstanceAttributeResponse? body)
    {
        _ = label;
        var (svc, _) = SpotService(() => body!, () => new DescribeSpotInstanceRequestsResponse { SpotInstanceRequests = [Request()] });
        Assert.Equal(new VmPowerFacts("persistent", "active", "unknown"), (await svc.Vm(Binding(), Resource, null, CancellationToken.None)).PowerFacts);
    }

    [Fact]
    public async Task Preserves_positive_stop_protection()
    {
        var (svc, _) = SpotService(() => Attr("i-123abc", true), () => new DescribeSpotInstanceRequestsResponse { SpotInstanceRequests = [Request()] });
        Assert.Equal("enabled", (await svc.Vm(Binding(), Resource, null, CancellationToken.None)).PowerFacts!.StopProtection);
    }

    public static TheoryData<string, DescribeSpotInstanceRequestsResponse?> BadRequests => new()
    {
        { "null", null }, { "empty-object", new() }, { "none", new() { SpotInstanceRequests = [] } },
        { "more-pages", new() { SpotInstanceRequests = [Request()], NextToken = "more" } },
        { "two", new() { SpotInstanceRequests = [Request(), Request()] } }, { "null-entry", new() { SpotInstanceRequests = [null!] } },
        { "foreign-instance", new() { SpotInstanceRequests = [Request(instance: "i-foreign")] } },
        { "foreign-request", new() { SpotInstanceRequests = [Request(id: "sir-foreign")] } },
    };

    [Theory]
    [MemberData(nameof(BadRequests))]
    public async Task Keeps_request_evidence_unknown_for_a_partial_ambiguous_or_foreign_answer(string label, DescribeSpotInstanceRequestsResponse? body)
    {
        _ = label;
        var (svc, _) = SpotService(() => Attr("i-123abc", false), () => body!);
        Assert.Equal(new VmPowerFacts("unknown", "unknown", "disabled"), (await svc.Vm(Binding(), Resource, null, CancellationToken.None)).PowerFacts);
    }

    [Theory]
    [InlineData("cancelled")]
    [InlineData("closed")]
    [InlineData("disabled")]
    [InlineData("failed")]
    [InlineData("open")]
    public async Task Preserves_request_state_without_claiming_eligibility(string state)
    {
        var (svc, _) = SpotService(() => Attr("i-123abc", false), () => new DescribeSpotInstanceRequestsResponse { SpotInstanceRequests = [Request("one-time", state)] });
        var f = (await svc.Vm(Binding(), Resource, null, CancellationToken.None)).PowerFacts!;
        Assert.Equal(("one-time", state), (f.SpotRequestType, f.SpotRequestState));
    }

    [Fact]
    public async Task Does_not_return_unrecognized_provider_enums()
    {
        var (svc, _) = SpotService(() => Attr("i-123abc", false), () => new DescribeSpotInstanceRequestsResponse { SpotInstanceRequests = [Request("sensitive-type", "sensitive-state")] });
        var r = await svc.Vm(Binding(), Resource, null, CancellationToken.None);
        Assert.Equal(("unknown", "unknown"), (r.PowerFacts!.SpotRequestType, r.PowerFacts.SpotRequestState));
        Assert.DoesNotContain("sensitive-", JsonSerializer.Serialize(r));
    }

    [Theory]
    [InlineData("UnauthorizedOperation")]
    [InlineData("RequestTimeout")]
    public async Task Retains_verified_vm_facts_when_optional_observations_fail(string code)
    {
        var (svc, _) = SpotService(() => FakeAws.Denied("sensitive-error", code), () => FakeAws.Denied("sensitive-error", code));
        var r = await svc.Vm(Binding(), Resource, null, CancellationToken.None);
        Assert.Equal("absent", r.LocalStorage);
        Assert.Equal(new VmPowerFacts("unknown", "unknown", "unknown"), r.PowerFacts);
        Assert.DoesNotContain("sensitive-error", JsonSerializer.Serialize(r));
    }

    [Fact]
    public async Task Makes_no_observation_for_a_box_that_is_not_spot_with_an_ebs_root()
    {
        var (svc, aws) = Service();
        aws.Ec2Answer = _ => One(new Amazon.EC2.Model.Instance { InstanceId = "i-123abc", RootDeviceType = DeviceType.Ebs, InstanceLifecycle = null });
        var r = await svc.Vm(Binding(), Resource, null, CancellationToken.None);
        Assert.Null(r.PowerFacts);
        Assert.DoesNotContain(aws.Ec2Requests, q => q is DescribeInstanceAttributeRequest or DescribeSpotInstanceRequestsRequest);
    }

    // ---- round-1 review: deadline on optional observations (F1) and concurrent tenant isolation (F4) ----

    [Fact]
    public async Task Keeps_verified_vm_facts_when_optional_observations_hit_the_deadline()
    {
        var (svc, _) = SpotService(() => new OperationCanceledException("deadline"), () => new TaskCanceledException("deadline"));
        var (svc2, aws2) = Service();
        aws2.Ec2Answer = r => r is DescribeInstancesRequest ? One(SpotVm) : new OperationCanceledException("deadline");
        var r = await svc.Vm(Binding(), Resource, null, CancellationToken.None);
        Assert.Equal(new VmPowerFacts("unknown", "unknown", "unknown"), r.PowerFacts);
        var r2 = await svc2.Vm(Binding(), Resource, null, CancellationToken.None);
        Assert.Null(r2.LocalStorage);
        Assert.Equal(new VmPowerFacts("unknown", "unknown", "unknown"), r2.PowerFacts);
        Assert.Equal("i-123abc", r2.Instance.InstanceId);
    }

    [Fact]
    public async Task A_caller_abort_is_not_turned_into_a_result()
    {
        var (svc, aws) = Service();
        using var cts = new CancellationTokenSource();
        aws.Ec2Answer = r => { if (r is DescribeInstanceTypesRequest) cts.Cancel(); return r is DescribeInstancesRequest ? One(SpotVm) : new OperationCanceledException(cts.Token); };
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => svc.Vm(Binding(), Resource, null, cts.Token));
    }

    [Fact]
    public async Task Two_customers_read_concurrently_each_reach_only_their_own_role_and_data()
    {
        var (_, aws) = Service();
        const string other = "222222222222";
        // Each customer role gets its own temporary key; each key sees only its own account's instance.
        aws.AssumeRole = r => r.RoleArn == FakeAws.VendorArn
            ? new AssumeRoleResponse { Credentials = FakeAws.Good() }
            : r.ExternalId == (r.RoleArn!.Contains(other) ? "external-b" : "random-connection-external-id")
                ? new AssumeRoleResponse { Credentials = new Credentials { AccessKeyId = r.RoleArn.Contains(other) ? "ASIACUSTOMERBBBBBBBB" : "ASIACUSTOMERAAAAAAAA", SecretAccessKey = "s", SessionToken = "t", Expiration = DateTime.UtcNow.AddMinutes(15) } }
                : throw FakeAws.Denied("wrong external id");
        var keyed = new KeyedIdentity(aws, other);
        aws.Ec2ByKey = (key, _) => key switch
        {
            "ASIACUSTOMERAAAAAAAA" => One(new Amazon.EC2.Model.Instance { InstanceId = "i-aaa" }, owner: Customer),
            "ASIACUSTOMERBBBBBBBB" => One(new Amazon.EC2.Model.Instance { InstanceId = "i-bbb" }, owner: other),
            _ => throw new InvalidOperationException("an EC2 client was built with a non-customer key: " + key),
        };
        var a = Binding();
        var b = new CustomerBinding("cc" + new string('2', 24), other, ["eu-west-1"], $"arn:aws:iam::{other}:role/customer-inventory", "external-b", FakeAws.VendorArn);
        var svcKeyed = new ReadService(new IdentityChain(keyed, AdapterSecrets.FromFields(Adapter.Fields(vendor: true)),
            new Microsoft.Extensions.Configuration.ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["VENDOR_ROLE_ARN"] = FakeAws.VendorArn }).Build()), keyed);
        var results = await Task.WhenAll(Enumerable.Range(0, 20).Select(i => svcKeyed.Inventory(i % 2 == 0 ? a : b, false, CancellationToken.None)));
        for (var i = 0; i < results.Length; i++)
        {
            var only = Assert.Single(results[i].Resources);
            Assert.Equal(i % 2 == 0 ? $"arn:aws:ec2:eu-west-1:{Customer}:instance/i-aaa" : $"arn:aws:ec2:eu-west-1:{other}:instance/i-bbb", only.Id);
        }
        Assert.True(KeyedIdentity.MaxInFlight > 1, $"reads did not overlap (max in flight {KeyedIdentity.MaxInFlight})");
        // Every customer AssumeRole carried the role's own ExternalId.
        Assert.All(aws.AssumeRoles.Where(r => r.RoleArn != FakeAws.VendorArn), r => Assert.Equal(r.RoleArn!.Contains(other) ? "external-b" : "random-connection-external-id", r.ExternalId));
    }

    /// <summary>Wraps FakeAws so GetCallerIdentity answers by the client's credentials (vendor, customer A or customer B).</summary>
    private sealed class KeyedIdentity(FakeAws inner, string other) : IAwsClients
    {
        public IStsPort Sts(AWSCredentials credentials, string region) => new S(inner.Sts(credentials, region), credentials.GetCredentials().AccessKey, other);
        public IEc2Port Ec2(AWSCredentials credentials, string region) => inner.Ec2(credentials, region);
        public IEc2Port Ec2NoRetry(AWSCredentials credentials, string region) => inner.Ec2NoRetry(credentials, region);
        public static int InFlight, MaxInFlight;
        private sealed class S(IStsPort sts, string key, string other) : IStsPort
        {
            // Forces real overlap: every identity check waits until another one is in flight too (review round 2, R2-1).
            public async Task<GetCallerIdentityResponse> GetCallerIdentityAsync(CancellationToken ct)
            {
                var now = Interlocked.Increment(ref InFlight);
                int seen; do { seen = Volatile.Read(ref MaxInFlight); } while (now > seen && Interlocked.CompareExchange(ref MaxInFlight, now, seen) != seen);
                try { await Task.Delay(20, ct); return Answer(); }
                finally { Interlocked.Decrement(ref InFlight); }
            }
            private GetCallerIdentityResponse Answer() => key switch
            {
                "ASIATEMPORARYKEY0001" => new GetCallerIdentityResponse { Account = "123456789012", Arn = "arn:aws:sts::123456789012:assumed-role/vendor-runtime/x" },
                "ASIACUSTOMERAAAAAAAA" => new GetCallerIdentityResponse { Account = Customer, Arn = $"arn:aws:sts::{Customer}:assumed-role/customer-inventory/x" },
                "ASIACUSTOMERBBBBBBBB" => new GetCallerIdentityResponse { Account = other, Arn = $"arn:aws:sts::{other}:assumed-role/customer-inventory/x" },
                _ => throw new InvalidOperationException("unexpected identity"),
            };
            public Task<AssumeRoleResponse> AssumeRoleAsync(AssumeRoleRequest request, CancellationToken ct) => sts.AssumeRoleAsync(request, ct);
            public void Dispose() => sts.Dispose();
        }
    }
}
