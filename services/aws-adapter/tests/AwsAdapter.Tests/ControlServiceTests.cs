using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;
using Amazon.EC2.Model;
using Amazon.Runtime;
using Amazon.SecurityToken.Model;
using Tag = Amazon.EC2.Model.Tag;
using AwsAdapter.Aws;
using AwsAdapter.Secrets;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace AwsAdapter.Tests;

internal sealed class FixedClock : TimeProvider
{
    public DateTimeOffset Now = DateTimeOffset.Parse("2026-11-26T10:00:00Z", global::System.Globalization.CultureInfo.InvariantCulture);
    public override DateTimeOffset GetUtcNow() => Now;
}

/// <summary>
/// Slice 2 (plan §5): port of aws-control-sdk.spec.ts and aws-schedule-sdk.spec.ts onto prepare → dispatch, plus the plan's
/// counter-examples (a)–(i) and a negative dispatch test for every §3.2 step-1 check.
/// </summary>
public class ControlServiceTests
{
    private const string Customer = FakeAws.Customer;
    private static readonly string Id = "cc" + new string('b', 24), Nonce = "n" + new string('a', 24), Ext = new string('f', 64);
    private static readonly string Resource = $"arn:aws:ec2:eu-west-1:{Customer}:instance/i-123abc";
    private static readonly DispatchIdentity PowerId = new("o1", "rec1", "power"), IntentId = new("o1", "rec1", "intent");

    private const string Other = "222222222222";
    private static readonly string IdB = "cc" + new string('d', 24), NonceB = "n" + new string('b', 24), ExtB = new string('e', 64);

    private static CustomerBinding Bind(string role = "control", string? ext = null, string? account = null, string? id = null) =>
        new(id ?? Id, account ?? Customer, ["eu-west-1"], $"arn:aws:iam::{account ?? Customer}:role/spot-{role}-{id ?? Id}", ext ?? Ext, FakeAws.VendorArn);

    /// <summary>The AWS world one test sees; tests mutate it between prepare and dispatch.</summary>
    public sealed class World
    {
        public Instance Vm = new()
        {
            InstanceId = "i-123abc", InstanceType = "m7i.large", InstanceLifecycle = "spot", RootDeviceType = "ebs", State = new InstanceState { Name = "running" },
            SpotInstanceRequestId = "sir-123abc", Tags = [new Tag("managedBy", "spot-gatekeeper"), new Tag("spotOrg", Nonce)],
        };
        public SpotInstanceRequest Request = new() { SpotInstanceRequestId = "sir-123abc", InstanceId = "i-123abc", Type = "persistent", State = "active", Status = new SpotInstanceStatus { Code = "fulfilled" } };
        public InstanceTypeInfo Type = new() { InstanceType = "m7i.large", InstanceStorageSupported = false };
        public object Protection = new DescribeInstanceAttributeResponse { InstanceAttribute = new InstanceAttribute { InstanceId = "i-123abc", DisableApiStop = false } };
        public object PowerWrite = new StopInstancesResponse { StoppingInstances = [new InstanceStateChange { InstanceId = "i-123abc", CurrentState = new InstanceState { Name = "stopping" } }] };
        public object TagWrite = new CreateTagsResponse();
        public bool DryRunSucceedsPlainly;
        public Action<AmazonWebServiceRequest>? OnRead;
        /// <summary>The customer side of the identity chain: the account that owns the box, the role GetCallerIdentity reports,
        /// and the ExternalIds the role's trust accepts.</summary>
        public string Owner = Customer, CustomerRole = "";
        public readonly HashSet<string> Exts = [Ext];

        /// <summary>Points the world at another instance id, consistently (instance, its request, the attribute and the receipt).</summary>
        public void Retarget(string instance)
        {
            Vm.InstanceId = instance; Request.InstanceId = instance;
            Protection = new DescribeInstanceAttributeResponse { InstanceAttribute = new InstanceAttribute { InstanceId = instance, DisableApiStop = false } };
            PowerWrite = new StopInstancesResponse { StoppingInstances = [new InstanceStateChange { InstanceId = instance, CurrentState = new InstanceState { Name = "stopping" } }] };
        }

        public void Own(string nonce) => Vm.Tags = [new Tag("managedBy", "spot-gatekeeper"), new Tag("spotOrg", nonce)];
    }

    private static readonly AmazonServiceException DryRun = new("Request would have succeeded", ErrorType.Sender, "DryRunOperation", "req-dry", HttpStatusCode.PreconditionFailed);

    /// <summary>Wires a FakeAws to a fresh World: the vendor hop, the spot-{role}-{Id} customer identity, and the EC2 answers.</summary>
    internal static World Wire(FakeAws aws, string role = "control")
    {
        var w = new World { CustomerRole = $"spot-{role}-{Id}" };
        aws.Identity = n => n % 2 == 1
            ? new GetCallerIdentityResponse { Account = "123456789012", Arn = "arn:aws:sts::123456789012:assumed-role/vendor-runtime/test" }
            : new GetCallerIdentityResponse { Account = w.Owner, Arn = $"arn:aws:sts::{w.Owner}:assumed-role/{w.CustomerRole}/test" };
        aws.AssumeRole = r => r.RoleArn == FakeAws.VendorArn || (r.ExternalId is { } e && w.Exts.Contains(e)) ? new AssumeRoleResponse { Credentials = FakeAws.Good() } : throw FakeAws.Denied("sensitive-denial");
        aws.Ec2Answer = r => Answer(w, r);
        return w;
    }

    private static object Answer(World w, AmazonWebServiceRequest r)
    {
        {
            w.OnRead?.Invoke(r);
            return r switch
            {
                DescribeInstancesRequest => new DescribeInstancesResponse { Reservations = [new Reservation { OwnerId = w.Owner, Instances = [w.Vm] }] },
                DescribeInstanceTypesRequest => new DescribeInstanceTypesResponse { InstanceTypes = [w.Type] },
                DescribeSpotInstanceRequestsRequest => new DescribeSpotInstanceRequestsResponse { SpotInstanceRequests = [w.Request] },
                DescribeInstanceAttributeRequest => w.Protection,
                StartInstancesRequest { DryRun: true } or StopInstancesRequest { DryRun: true } or CreateTagsRequest { DryRun: true } =>
                    w.DryRunSucceedsPlainly ? (r is CreateTagsRequest ? new CreateTagsResponse() : r is StartInstancesRequest ? new StartInstancesResponse() : new StopInstancesResponse()) : DryRun,
                StartInstancesRequest or StopInstancesRequest => w.PowerWrite,
                CreateTagsRequest => w.TagWrite,
                _ => throw new InvalidOperationException("unexpected EC2 call"),
            };
        }
    }

    internal static readonly string TestId = Id, TestNonce = Nonce, TestExt = Ext, TestResource = Resource;

    private static (ControlService, FakeAws, World, FixedClock, DispatchMemory) Service(string role = "control", byte[]? macKey = null, DispatchMemory? memory = null)
    {
        var aws = new FakeAws();
        var w = Wire(aws, role);
        var clock = new FixedClock();
        memory ??= new DispatchMemory();
        return (Build(aws, clock, memory, macKey), aws, w, clock, memory);
    }

    /// <summary>A ControlService over a given fake and clock: a second one over the same AWS world is an adapter restart.</summary>
    private static ControlService Build(IAwsClients aws, TimeProvider clock, DispatchMemory memory, byte[]? macKey = null)
    {
        var fields = Adapter.Fields(vendor: true);
        var secrets = macKey is null ? AdapterSecrets.FromFields(fields)
            : AdapterSecrets.FromFields(new Dictionary<string, string>(fields) { ["SERVICE_CREDENTIAL"] = System.Text.Encoding.ASCII.GetString(macKey) });
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["VENDOR_ROLE_ARN"] = FakeAws.VendorArn }).Build();
        return new ControlService(new IdentityChain(aws, secrets, config), aws, secrets, clock, memory);
    }

    private static List<AmazonWebServiceRequest> Writes(FakeAws aws) => aws.Ec2Requests.Where(r =>
        r is StartInstancesRequest { DryRun: not true } or StopInstancesRequest { DryRun: not true } or CreateTagsRequest { DryRun: not true }).ToList();

    private static void UserStopped(World w)
    {
        w.Vm.State = new InstanceState { Name = "stopped" };
        w.Request.State = "disabled"; w.Request.Status = new SpotInstanceStatus { Code = "instance-stopped-by-user" };
        w.PowerWrite = new StartInstancesResponse { StartingInstances = [new InstanceStateChange { InstanceId = "i-123abc", CurrentState = new InstanceState { Name = "pending" } }] };
    }

    private static string? Policy(FakeAws aws) => aws.AssumeRoles.Last(r => r.RoleArn != FakeAws.VendorArn).Policy;

    // ───────────────────────────── power ─────────────────────────────

    [Fact]
    public async Task Stop_prepares_then_sends_once_on_dispatch_with_a_one_vm_tag_bound_session_and_no_retry_client()
    {
        var (svc, aws, _, _, _) = Service();
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        Assert.False(p.AlreadyDesired); Assert.Equal("running", p.State); Assert.Null(p.IntentTags);
        Assert.Empty(Writes(aws)); // prepare never writes

        var a = await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default);
        Assert.Equal(new DispatchAnswer("accepted", "stopping"), a);
        var write = Assert.Single(Writes(aws));
        Assert.Equal(["i-123abc"], Assert.IsType<StopInstancesRequest>(write).InstanceIds);
        Assert.NotEqual(true, ((StopInstancesRequest)write).Force); // graceful stop only
        Assert.Equal((2, 2), (aws.NoRetryClients.Count, aws.Ec2Disposed)); // every EC2 client (prepare, dispatch) is the no-retry one, and disposed

        var policy = Policy(aws)!;
        Assert.True(policy.Length < 2048);
        Assert.Equal($"arn:aws:iam::{Customer}:role/spot-control-{Id}", aws.AssumeRoles.Last(r => r.RoleArn != FakeAws.VendorArn).RoleArn);
        using var doc = JsonDocument.Parse(policy);
        var bounded = doc.RootElement.GetProperty("Statement").EnumerateArray().Where(s => s.GetProperty("Resource")[0].GetString() != "*").ToList();
        var only = Assert.Single(bounded);
        Assert.Equal(Resource, only.GetProperty("Resource")[0].GetString());
        Assert.Equal("spot-gatekeeper", only.GetProperty("Condition").GetProperty("StringEquals").GetProperty("aws:ResourceTag/managedBy").GetString());
        Assert.Equal(Nonce, only.GetProperty("Condition").GetProperty("StringEquals").GetProperty("aws:ResourceTag/spotOrg").GetString());
        Assert.DoesNotMatch(new Regex("Terminate|CreateTags|DeleteTags|iam:|sts:"), policy);
    }

    /// <summary>OSS-P2-005 wave 4a, W4a-6: a second-generation connection uses only its own names, and its rule demands that the older owner is absent.</summary>
    [Fact]
    public async Task A_second_generation_box_is_stopped_under_its_own_role_names_and_condition()
    {
        var (svc, aws, w, _, _) = Service();
        var nonce = "i" + new string('a', 24);
        w.Vm.Tags = [new Tag("managedBy", "idlezero"), new Tag("idlezeroOrg", nonce)];
        w.CustomerRole = $"idlezero-control-{Id}";
        var bind = Bind() with { RoleArn = $"arn:aws:iam::{Customer}:role/idlezero-control-{Id}" };
        var p = await svc.PreparePower(bind, nonce, Resource, "stop", false, PowerId, "2", default);
        Assert.Equal(new DispatchAnswer("accepted", "stopping"), await svc.DispatchPower(bind, nonce, Resource, "stop", false, PowerId, "2", p.Token, default));
        Assert.Single(Writes(aws));

        using var doc = JsonDocument.Parse(Policy(aws)!);
        var only = Assert.Single(doc.RootElement.GetProperty("Statement").EnumerateArray(), s => s.GetProperty("Resource")[0].GetString() != "*");
        var condition = only.GetProperty("Condition");
        Assert.Equal("idlezero", condition.GetProperty("StringEquals").GetProperty("aws:ResourceTag/managedBy").GetString());
        Assert.Equal(nonce, condition.GetProperty("StringEquals").GetProperty("aws:ResourceTag/idlezeroOrg").GetString());
        Assert.Equal("true", condition.GetProperty("Null").GetProperty("aws:ResourceTag/spotOrg").GetString());
    }

    [Theory, InlineData("n", "idlezero"), InlineData("i", "spot"), InlineData("x", "spot"), InlineData("x", "idlezero")]
    public async Task A_role_of_the_other_generation_or_a_malformed_code_is_refused_before_any_aws_call(string code, string role)
    {
        var (svc, aws, _, _, _) = Service();
        var bind = Bind() with { RoleArn = $"arn:aws:iam::{Customer}:role/{role}-control-{Id}" };
        var e = await Assert.ThrowsAsync<AdapterException>(() => svc.PreparePower(bind, code + new string('a', 24), Resource, "stop", false, PowerId, "2", default));
        Assert.Equal((403, "control-not-verified"), (e.Status, e.Code));
        Assert.Empty(aws.Calls);
    }

    [Fact]
    public async Task Starts_only_a_positively_user_stopped_persistent_request()
    {
        var (svc, aws, w, _, _) = Service();
        UserStopped(w);
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "start", false, PowerId, "2", default);
        Assert.Equal(new DispatchAnswer("accepted", "pending"), await svc.DispatchPower(Bind(), Nonce, Resource, "start", false, PowerId, "2", p.Token, default));
        Assert.IsType<StartInstancesRequest>(Assert.Single(Writes(aws)));
        Assert.DoesNotContain(aws.Ec2Requests, r => r is DescribeInstanceAttributeRequest); // protection is a stop-only check
    }

    [Fact]
    public async Task An_already_desired_state_is_reported_by_prepare_and_dispatch_observes_without_a_write()
    {
        var (svc, aws, w, _, _) = Service();
        w.Vm.State = new InstanceState { Name = "stopped" }; w.Request.State = "disabled";
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        Assert.True(p.AlreadyDesired);
        Assert.Equal(new DispatchAnswer("observed", "stopped"), await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default));
        Assert.Empty(Writes(aws));
    }

    /// <summary>Every check of §3.2 step 1 (readOwnedAwsInstance + withPower). Each is refused at prepare with its code.</summary>
    public static TheoryData<string, string, Action<World>> PowerChecks() => new()
    {
        { "unmanaged", "ownership-unverified", w => w.Vm.Tags = [] },
        { "foreign owner", "ownership-unverified", w => w.Vm.Tags = [new Tag("managedBy", "spot-gatekeeper"), new Tag("spotOrg", "n" + new string('c', 24))] },
        { "duplicate ownership", "ownership-unverified", w => w.Vm.Tags.Add(new Tag("SpotOrg", Nonce)) },
        { "marks of both generations", "ownership-unverified", w => w.Vm.Tags.Add(new Tag("idlezeroOrg", Nonce)) },
        { "new managed value, old owner key", "ownership-unverified", w => w.Vm.Tags = [new Tag("managedBy", "idlezero"), new Tag("spotOrg", Nonce)] },
        { "creator of the other generation", "ownership-unverified", w => w.Vm.Tags.Add(new Tag("idlezeroCreatedBy", Nonce)) },
        { "creation id of the other generation", "ownership-unverified", w => w.Vm.Tags.Add(new Tag("idlezeroCreateId", "r1")) },
        { "fleet", "controller-managed", w => w.Vm.Tags.Add(new Tag("aws:ec2spot:fleet-request-id", "sfr-1")) },
        { "autoscaling", "controller-managed", w => w.Vm.Tags.Add(new Tag("aws:autoscaling:groupName", "g")) },
        { "on-demand", "persistent-spot-required", w => w.Vm.InstanceLifecycle = null },
        { "ephemeral root", "persistent-spot-required", w => w.Vm.RootDeviceType = "instance-store" },
        { "missing type", "instance-type-unverified", w => w.Vm.InstanceType = null },
        { "malformed type", "instance-type-unverified", w => w.Vm.InstanceType = "M7I LARGE" },
        { "foreign VM", "instance-identity-unverified", w => w.Vm.InstanceId = "i-foreign" },
        { "local storage", "local-storage-unverified", w => w.Type.InstanceStorageSupported = true },
        { "storage unknown", "local-storage-unverified", w => w.Type.InstanceStorageSupported = null },
        { "storage info", "local-storage-unverified", w => w.Type.InstanceStorageInfo = new InstanceStorageInfo() },
        { "type mismatch", "local-storage-unverified", w => w.Type.InstanceType = "other.large" },
        { "no request id", "spot-request-unverified", w => w.Vm.SpotInstanceRequestId = null },
        { "one-time", "standalone-persistent-request-required", w => w.Request.Type = "one-time" },
        { "cancelled", "standalone-persistent-request-required", w => w.Request.State = "cancelled" },
        { "foreign request", "standalone-persistent-request-required", w => w.Request.SpotInstanceRequestId = "sir-foreign" },
        { "request for another VM", "standalone-persistent-request-required", w => w.Request.InstanceId = "i-foreign" },
        { "launch group", "standalone-persistent-request-required", w => w.Request.LaunchGroup = "group" },
        { "zone group", "standalone-persistent-request-required", w => w.Request.AvailabilityZoneGroup = "group" },
        { "request not fulfilled", "running-request-required", w => w.Request.Status = new SpotInstanceStatus { Code = "pending-fulfillment" } },
        { "protection unknown", "stop-protection-unverified", w => w.Protection = new DescribeInstanceAttributeResponse() },
        { "protection foreign", "stop-protection-unverified", w => w.Protection = new DescribeInstanceAttributeResponse { InstanceAttribute = new InstanceAttribute { InstanceId = "i-foreign", DisableApiStop = false } } },
        { "protection enabled", "stop-protection-unverified", w => w.Protection = new DescribeInstanceAttributeResponse { InstanceAttribute = new InstanceAttribute { InstanceId = "i-123abc", DisableApiStop = true } } },
    };

    [Theory, MemberData(nameof(PowerChecks))]
    public async Task Prepare_refuses_each_unsafe_fact_with_its_code_and_writes_nothing(string label, string code, Action<World> change)
    {
        _ = label;
        var (svc, aws, w, _, _) = Service();
        change(w);
        var e = await Assert.ThrowsAsync<AdapterException>(() => svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default));
        Assert.Equal((409, code), (e.Status, e.Code));
        Assert.Empty(Writes(aws));
    }

    [Theory, MemberData(nameof(PowerChecks))]
    public async Task Dispatch_reruns_each_check_on_a_fresh_read_and_answers_not_sent(string label, string code, Action<World> change)
    {
        _ = label;
        var (svc, aws, w, _, _) = Service();
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        change(w);
        Assert.Equal(new DispatchAnswer("not-sent", Reason: code), await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default));
        Assert.Empty(Writes(aws));
    }

    /// <summary>The step-1 checks that apply to a start (no running-request or protection check) plus start's own state checks.</summary>
    public static TheoryData<string, string, Action<World>> StartChecks()
    {
        var d = new TheoryData<string, string, Action<World>>();
        foreach (var row in PowerChecks())
            if (row[1] is not ("running-request-required" or "stop-protection-unverified")) d.Add((string)row[0], (string)row[1], (Action<World>)row[2]);
        d.Add("provider-interrupted", "manual-stop-required", w => w.Request.Status = new SpotInstanceStatus { Code = "instance-stopped-no-capacity" });
        d.Add("request active again", "manual-stop-required", w => w.Request.State = "active");
        d.Add("stopping, not stopped", "manual-stop-required", w => w.Vm.State = new InstanceState { Name = "stopping" });
        return d;
    }

    [Theory, MemberData(nameof(StartChecks))]
    public async Task A_start_dispatch_reruns_each_check_on_a_fresh_read_and_answers_not_sent(string label, string code, Action<World> change)
    {
        _ = label;
        var (svc, aws, w, _, _) = Service();
        UserStopped(w);
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "start", false, PowerId, "2", default);
        change(w);
        Assert.Equal(new DispatchAnswer("not-sent", Reason: code), await svc.DispatchPower(Bind(), Nonce, Resource, "start", false, PowerId, "2", p.Token, default));
        Assert.Empty(Writes(aws));
    }

    [Fact]
    public async Task Refuses_restarting_a_provider_interrupted_instance()
    {
        var (svc, aws, w, _, _) = Service();
        UserStopped(w); w.Request.Status = new SpotInstanceStatus { Code = "instance-stopped-no-capacity" };
        var e = await Assert.ThrowsAsync<AdapterException>(() => svc.PreparePower(Bind(), Nonce, Resource, "start", false, PowerId, "2", default));
        Assert.Equal("manual-stop-required", e.Code);
        Assert.Empty(Writes(aws));
    }

    public sealed record PowerCall(CustomerBinding B, string Nonce, string Resource, string Action, bool Guard, DispatchIdentity Id, string Generation);
    private static PowerCall Same() => new(Bind(), Nonce, Resource, "stop", false, PowerId, "2");

    /// <summary>
    /// Counter-example (a): each fingerprint field of §3.2 step 2 changed alone between prepare and dispatch, with the world
    /// changed to match so that every step-1 check still passes — only the comparison can refuse. The role ARN is not a row of
    /// its own: the adapter only accepts spot-control-{connection id} in the binding's account, so it cannot change unless the
    /// account or the connection id does (both rows below). The phase is not a row either: each dispatch route accepts only its
    /// own phase (a power token spent on the intent route is A_power_token_cannot_be_spent_on_an_intent_write).
    /// </summary>
    public static TheoryData<string, Func<World, PowerCall>> FingerprintFields() => new()
    {
        { "spot request id", w => { w.Vm.SpotInstanceRequestId = "sir-456def"; w.Request.SpotInstanceRequestId = "sir-456def"; return Same(); } },
        { "spot request state", w => { w.Vm.State = new InstanceState { Name = "stopped" }; w.Request.State = "disabled"; return Same(); } },
        { "generation", _ => Same() with { Generation = "3" } },
        { "record id", _ => Same() with { Id = PowerId with { RecordId = "rec2" } } },
        { "organisation", _ => Same() with { Id = PowerId with { OrgId = "o2" } } },
        { "payload (intent guard)", _ => Same() with { Guard = true } },
        { "ExternalId", w => { w.Exts.Add(ExtB); return Same() with { B = Bind(ext: ExtB) }; } },
        { "region", _ => Same() with { B = Bind() with { Regions = ["eu-west-1", "eu-central-1"] }, Resource = $"arn:aws:ec2:eu-central-1:{Customer}:instance/i-123abc" } },
        { "instance id", w => { w.Retarget("i-456def"); return Same() with { Resource = $"arn:aws:ec2:eu-west-1:{Customer}:instance/i-456def" }; } },
        { "nonce", w => { w.Own(NonceB); return Same() with { Nonce = NonceB }; } },
        { "account", w => { w.Owner = Other; return Same() with { B = Bind(account: Other), Resource = $"arn:aws:ec2:eu-west-1:{Other}:instance/i-123abc" }; } },
        { "connection id (and so the role)", w => { w.CustomerRole = $"spot-control-{IdB}"; return Same() with { B = Bind(id: IdB) }; } },
    };

    [Theory, MemberData(nameof(FingerprintFields))]
    public async Task Dispatch_refuses_when_one_fingerprint_field_changed_since_prepare(string label, Func<World, PowerCall> change)
    {
        _ = label;
        var (svc, aws, w, _, _) = Service();
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        var c = change(w);
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "facts-changed"), await svc.DispatchPower(c.B, c.Nonce, c.Resource, c.Action, c.Guard, c.Id, c.Generation, p.Token, default));
        Assert.Empty(Writes(aws));
    }

    /// <summary>
    /// The request's state and status vary alone only where no step-1 check reads them: a stop of a box that is already
    /// stopped (alreadyDesired skips the state rules and the protection read). Each row changes exactly one value (review R3).
    /// </summary>
    public static TheoryData<string, Action<World>> AlreadyStoppedRequestFields() => new()
    {
        { "spot request state alone", w => w.Request.State = "active" },
        { "spot request status code alone", w => w.Request.Status = new SpotInstanceStatus { Code = "marked-for-stop" } },
    };

    [Theory, MemberData(nameof(AlreadyStoppedRequestFields))]
    public async Task Dispatch_refuses_when_the_request_state_or_status_alone_changed(string label, Action<World> change)
    {
        _ = label;
        var (svc, aws, w, _, _) = Service();
        UserStopped(w);
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        Assert.True(p.AlreadyDesired);
        change(w);
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "facts-changed"), await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default));
        // control: the same changed world prepared and dispatched is observed, so only the comparison refused it above
        var p2 = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId with { RecordId = "rec2" }, "2", default);
        Assert.Equal("observed", (await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId with { RecordId = "rec2" }, "2", p2.Token, default)).Outcome);
        Assert.Empty(Writes(aws));
    }

    [Theory, MemberData(nameof(FingerprintFields))]
    public async Task Each_changed_fingerprint_row_is_itself_dispatchable_so_only_the_comparison_refused_it(string label, Func<World, PowerCall> change)
    {
        // The control for the theory above: prepared AND dispatched with the changed values, the same row is sent. Without this,
        // a row could pass above because some step-1 check refused it, not the fingerprint comparison.
        _ = label;
        var (svc, aws, w, _, _) = Service();
        var c = change(w);
        var p = await svc.PreparePower(c.B, c.Nonce, c.Resource, c.Action, c.Guard, c.Id, c.Generation, default);
        Assert.Contains((await svc.DispatchPower(c.B, c.Nonce, c.Resource, c.Action, c.Guard, c.Id, c.Generation, p.Token, default)).Outcome, new[] { "accepted", "observed" });
        Assert.True(Writes(aws).Count <= 1);
    }

    [Fact]
    public async Task A_stop_token_cannot_start_and_a_box_that_changed_state_is_not_sent()
    {
        var (svc, aws, w, _, _) = Service();
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        UserStopped(w);
        // State changed AND the token was for another action: never sent, whichever check speaks first.
        Assert.Equal("not-sent", (await svc.DispatchPower(Bind(), Nonce, Resource, "start", false, PowerId, "2", p.Token, default)).Outcome);
        Assert.Empty(Writes(aws));
    }

    [Fact]
    public async Task An_intent_guarded_prepare_returns_every_intent_alias_and_dispatch_refuses_when_one_changed()
    {
        var (svc, aws, w, _, _) = Service();
        w.Vm.Tags.AddRange([new Tag("scheduleEnabled", "true"), new Tag("manualOverride", "none"), new Tag("Name", "box"), new Tag("ManualOverride", "x")]);
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", true, PowerId, "2", default);
        Assert.Equal([new TagValue("ManualOverride", "x"), new TagValue("manualOverride", "none"), new TagValue("scheduleEnabled", "true")], p.IntentTags);
        w.Vm.Tags.Single(t => t.Key == "manualOverride").Value = "stop";
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "facts-changed"), await svc.DispatchPower(Bind(), Nonce, Resource, "stop", true, PowerId, "2", p.Token, default));
        Assert.Empty(Writes(aws));
    }

    [Fact]
    public async Task Counter_example_h_a_dispatch_more_than_60_s_after_prepare_is_not_sent_and_makes_no_aws_call()
    {
        var (svc, aws, _, clock, _) = Service();
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        var calls = aws.Calls.Count;
        clock.Now = clock.Now.AddSeconds(61);
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "prepare-expired"), await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default));
        Assert.Equal(calls, aws.Calls.Count);
    }

    [Fact]
    public async Task The_60_s_limit_is_checked_again_after_the_fresh_read_just_before_the_send()
    {
        var (svc, aws, w, clock, _) = Service();
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        clock.Now = clock.Now.AddSeconds(59);
        w.OnRead = r => { if (r is DescribeInstanceAttributeRequest) clock.Now = clock.Now.AddSeconds(2); }; // the slow fresh read crosses 60 s
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "prepare-expired"), await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default));
        Assert.Empty(Writes(aws));
    }

    [Fact]
    public async Task A_token_claiming_a_future_prepare_time_is_not_sent()
    {
        var (svc, aws, _, clock, _) = Service();
        clock.Now = clock.Now.AddMinutes(5);
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        clock.Now = clock.Now.AddMinutes(-5);
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "prepare-expired"), await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default));
        Assert.Empty(Writes(aws));
    }

    [Theory]
    [InlineData("tampered")]
    [InlineData("other-key")]
    [InlineData("garbage")]
    [InlineData("empty")]
    public async Task A_token_not_signed_by_this_adapter_for_these_facts_is_not_sent(string kind)
    {
        var (svc, aws, _, _, _) = Service();
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        var parts = p.Token.Split('.');
        var token = kind switch
        {
            "tampered" => $"{parts[0]}.{(parts[1][0] == 'A' ? 'B' : 'A')}{parts[1][1..]}.{parts[2]}",
            "other-key" => (await Service(macKey: System.Text.Encoding.ASCII.GetBytes("another-service-credential-0123456789")).Item1
                .PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default)).Token,
            "garbage" => "a.b.c!",
            _ => "",
        };
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "prepare-invalid"), await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", token, default));
        Assert.Empty(Writes(aws));
    }

    [Fact]
    public async Task A_second_dispatch_of_one_identity_is_a_duplicate_with_no_aws_call_even_with_another_payload()
    {
        var (svc, aws, w, _, _) = Service();
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        w.PowerWrite = new Exception("sensitive-network"); // the first answer is lost
        Assert.Equal("outcome-unknown", (await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default)).Outcome);
        var calls = aws.Calls.Count;
        Assert.Equal(new DispatchAnswer("duplicate-dispatch"), await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default));
        Assert.Equal(new DispatchAnswer("duplicate-dispatch"), await svc.DispatchPower(Bind(), Nonce, Resource, "start", true, PowerId, "2", p.Token, default));
        Assert.Equal(calls, aws.Calls.Count);
        Assert.Single(Writes(aws));
    }

    [Fact]
    public async Task A_refused_dispatch_still_consumes_its_identity()
    {
        var (svc, aws, _, _, _) = Service();
        Assert.Equal("not-sent", (await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", "x.y.z", default)).Outcome);
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        Assert.Equal("duplicate-dispatch", (await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default)).Outcome);
        Assert.Empty(Writes(aws));
    }

    [Fact]
    public async Task A_full_dispatch_memory_fails_closed_instead_of_forgetting_an_identity()
    {
        var (svc, aws, _, _, _) = Service(memory: new DispatchMemory(capacity: 1));
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        Assert.Equal("accepted", (await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default)).Outcome);
        var next = PowerId with { RecordId = "rec2" };
        var p2 = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, next, "2", default);
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "dispatch-memory-full"), await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, next, "2", p2.Token, default));
        Assert.Single(Writes(aws));
    }

    [Fact]
    public async Task Concurrent_dispatches_of_one_identity_send_at_most_once()
    {
        var (svc, aws, _, _, _) = Service();
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        var answers = await Task.WhenAll(Enumerable.Range(0, 16).Select(_ => Task.Run(() => svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default))));
        Assert.Single(answers, a => a.Outcome == "accepted");
        Assert.Equal(15, answers.Count(a => a.Outcome == "duplicate-dispatch"));
        Assert.Single(Writes(aws));
    }

    [Fact]
    public async Task An_identity_refusal_at_dispatch_is_not_sent()
    {
        var (svc, aws, _, _, _) = Service();
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        aws.AssumeRole = r => r.RoleArn == FakeAws.VendorArn ? new AssumeRoleResponse { Credentials = FakeAws.Good() } : throw FakeAws.Denied("sensitive-denial");
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "permission-denied"), await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default));
        Assert.Empty(Writes(aws));
    }

    [Fact]
    public async Task A_fresh_read_failure_at_dispatch_is_not_sent()
    {
        var (svc, aws, w, _, _) = Service();
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        w.OnRead = r => { if (r is DescribeSpotInstanceRequestsRequest) throw new HttpRequestException("sensitive-network"); };
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "provider-unavailable"), await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default));
        Assert.Empty(Writes(aws));
    }

    public static TheoryData<string, object, string> PowerReceipts() => new()
    {
        { "lost response", new HttpRequestException("sensitive-network"), "outcome-unknown" },
        { "definite rejection", new AmazonServiceException("sensitive-denial", ErrorType.Sender, "UnauthorizedOperation", "r", HttpStatusCode.Forbidden), "rejected" },
        { "incorrect state", new AmazonServiceException("x", ErrorType.Sender, "IncorrectInstanceState", "r", HttpStatusCode.BadRequest), "rejected" },
        { "server error with a rejection code", new AmazonServiceException("x", ErrorType.Receiver, "UnauthorizedOperation", "r", HttpStatusCode.InternalServerError), "outcome-unknown" },
        { "unknown 4xx code", new AmazonServiceException("x", ErrorType.Sender, "Throttling", "r", HttpStatusCode.BadRequest), "outcome-unknown" },
        { "receipt for another VM", new StopInstancesResponse { StoppingInstances = [new InstanceStateChange { InstanceId = "i-foreign", CurrentState = new InstanceState { Name = "stopping" } }] }, "outcome-unknown" },
        { "receipt with a wrong state", new StopInstancesResponse { StoppingInstances = [new InstanceStateChange { InstanceId = "i-123abc", CurrentState = new InstanceState { Name = "pending" } }] }, "outcome-unknown" },
        { "empty receipt", new StopInstancesResponse(), "outcome-unknown" },
    };

    [Theory, MemberData(nameof(PowerReceipts))]
    public async Task The_write_answer_keeps_a_definite_rejection_apart_from_an_unknown_outcome_and_is_never_retried(string label, object write, string outcome)
    {
        _ = label;
        var (svc, aws, w, _, _) = Service();
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        w.PowerWrite = write;
        var a = await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default);
        Assert.Equal(outcome, a.Outcome);
        Assert.DoesNotContain("sensitive", JsonSerializer.Serialize(a));
        Assert.Single(Writes(aws));
    }

    [Fact]
    public async Task Verify_uses_only_dry_runs_and_proves_both_wrong_and_missing_externalid_denials()
    {
        var (svc, aws, _, _, _) = Service();
        await svc.VerifyPower(Bind(), Nonce, Resource, default);
        Assert.Empty(Writes(aws));
        Assert.Equal(2, aws.Ec2Requests.Count(r => r is StartInstancesRequest { DryRun: true } or StopInstancesRequest { DryRun: true }));
        Assert.Equal(3, aws.AssumeRoles.Count(r => r.RoleArn != FakeAws.VendorArn)); // grant + missing + wrong ExternalId
    }

    [Fact]
    public async Task Verify_does_not_mistake_an_ordinary_success_for_dry_run_proof()
    {
        var (svc, _, w, _, _) = Service();
        w.DryRunSucceedsPlainly = true;
        var e = await Assert.ThrowsAsync<AdapterException>(() => svc.VerifyPower(Bind(), Nonce, Resource, default));
        Assert.Equal((403, "control-permission-unverified"), (e.Status, e.Code));
    }

    public static TheoryData<string, CustomerBinding, string, string, int, string> BadScopes() => new()
    {
        { "schedule role used for power", Bind("schedule"), Nonce, Resource, 403, "control-not-verified" },
        { "inventory role", Bind() with { RoleArn = $"arn:aws:iam::{Customer}:role/inventory" }, Nonce, Resource, 403, "control-not-verified" },
        { "another connection's role", Bind() with { RoleArn = $"arn:aws:iam::{Customer}:role/spot-control-cc{new string('c', 24)}" }, Nonce, Resource, 403, "control-not-verified" },
        { "short ExternalId", Bind(ext: "abc"), Nonce, Resource, 403, "control-not-verified" },
        { "bad nonce", Bind(), "foreign", Resource, 403, "control-not-verified" },
        { "foreign account VM", Bind(), Nonce, "arn:aws:ec2:eu-west-1:111111111111:instance/i-123abc", 400, "vm-out-of-scope" },
        { "region outside scope", Bind(), Nonce, $"arn:aws:ec2:us-east-1:{Customer}:instance/i-123abc", 400, "vm-out-of-scope" },
    };

    [Theory, MemberData(nameof(BadScopes))]
    public async Task A_binding_or_target_outside_scope_is_refused_before_any_aws_call(string label, CustomerBinding b, string nonce, string resource, int status, string code)
    {
        _ = label;
        var (svc, aws, _, _, _) = Service();
        foreach (var call in new Func<Task>[]
        {
            () => svc.PreparePower(b, nonce, resource, "stop", false, PowerId, "2", default),
            () => svc.VerifyPower(b, nonce, resource, default),
        })
        {
            var e = await Assert.ThrowsAsync<AdapterException>(call);
            Assert.Equal((status, code), (e.Status, e.Code));
        }
        // Dispatch answers every request it can read with 200 and an outcome (P-8): a request it cannot serve was definitely not sent.
        Assert.Equal(new DispatchAnswer("not-sent", Reason: code), await svc.DispatchPower(b, nonce, resource, "stop", false, PowerId, "2", "t", default));
        Assert.Empty(aws.Calls);
    }

    [Fact]
    public async Task A_dispatch_refused_for_its_shape_does_not_consume_the_identity()
    {
        // Shape refusals run before the identity is remembered: the identity was never dispatched, so it is not burned.
        var (svc, aws, _, _, _) = Service();
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "control-not-verified"), await svc.DispatchPower(Bind("schedule"), Nonce, Resource, "stop", false, PowerId, "2", "t", default));
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        Assert.Equal("accepted", (await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default)).Outcome);
        Assert.Single(Writes(aws));
    }

    [Theory]
    [InlineData("reboot", "power")]
    [InlineData("stop", "intent")]
    [InlineData("stop", "cost")]
    public async Task An_unknown_action_or_a_wrong_phase_is_a_bad_request(string action, string phase)
    {
        var (svc, aws, _, _, _) = Service();
        var e = await Assert.ThrowsAsync<AdapterException>(() => svc.PreparePower(Bind(), Nonce, Resource, action, false, PowerId with { Phase = phase }, "2", default));
        Assert.Equal((400, "bad-request"), (e.Status, e.Code));
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "bad-request"), await svc.DispatchPower(Bind(), Nonce, Resource, action, false, PowerId with { Phase = phase }, "2", "t", default));
        Assert.Empty(aws.Calls);
    }

    // ──────────────────────────── schedule ────────────────────────────

    private static readonly Dictionary<string, string> Schedule = new() { ["scheduleEnabled"] = "true", ["openUk"] = "08:00", ["closeUk"] = "18:00", ["days"] = "1,2,3,4,5", ["scheduleTz"] = "Europe/London" };

    [Fact]
    public async Task Writes_only_the_patch_keys_after_prepare_with_the_separate_schedule_role_and_tag_key_bound_session()
    {
        var (svc, aws, w, _, _) = Service("schedule");
        w.Vm.Tags.Add(new Tag("Name", "keep"));
        var p = await svc.PrepareIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", default);
        Assert.Empty(p.IntentTags);
        Assert.Equal(new DispatchAnswer("accepted"), await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", p.Token, default));
        var write = Assert.IsType<CreateTagsRequest>(Assert.Single(Writes(aws)));
        Assert.Equal(["i-123abc"], write.Resources);
        Assert.Equal(Schedule.OrderBy(k => k.Key, StringComparer.Ordinal).Select(k => (k.Key, k.Value)), write.Tags.Select(t => (t.Key, t.Value)));

        using var doc = JsonDocument.Parse(Policy(aws)!);
        Assert.Equal($"arn:aws:iam::{Customer}:role/spot-schedule-{Id}", aws.AssumeRoles.Last(r => r.RoleArn != FakeAws.VendorArn).RoleArn);
        var tagging = doc.RootElement.GetProperty("Statement").EnumerateArray().Single(s => s.GetProperty("Action")[0].GetString() == "ec2:CreateTags");
        Assert.Equal(Resource, tagging.GetProperty("Resource")[0].GetString());
        Assert.Equal(ControlPolicies.IntentKeys, tagging.GetProperty("Condition").GetProperty("ForAllValues:StringEquals").GetProperty("aws:TagKeys").EnumerateArray().Select(e => e.GetString()));
        Assert.DoesNotMatch(new Regex("Start|Stop|Terminate|DeleteTags"), Policy(aws)!);
    }

    [Fact]
    public async Task Intent_writes_do_not_get_the_power_checks()
    {
        var (svc, aws, w, _, _) = Service("schedule");
        w.Request.Status = new SpotInstanceStatus { Code = "pending-fulfillment" }; // would refuse a stop
        var p = await svc.PrepareIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", default);
        Assert.Equal("accepted", (await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", p.Token, default)).Outcome);
        Assert.DoesNotContain(aws.Ec2Requests, r => r is DescribeInstanceAttributeRequest);
    }

    [Fact]
    public async Task An_already_applied_patch_is_observed_without_a_write()
    {
        var (svc, aws, w, _, _) = Service("schedule");
        w.Vm.Tags.AddRange(Schedule.Select(k => new Tag(k.Key, k.Value)));
        var p = await svc.PrepareIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", default);
        Assert.Equal(new DispatchAnswer("observed"), await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", p.Token, default));
        Assert.Empty(Writes(aws));
    }

    [Fact]
    public async Task Dispatch_refuses_when_any_intent_tag_changed_since_prepare()
    {
        var (svc, aws, w, _, _) = Service("schedule");
        var p = await svc.PrepareIntent(Bind("schedule"), Nonce, Resource, new() { ["manualOverride"] = "run" }, IntentId, "2", default);
        w.Vm.Tags.Add(new Tag("manualOverrideUntil", "2026-11-27T00:00:00Z"));
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "facts-changed"), await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, new() { ["manualOverride"] = "run" }, IntentId, "2", p.Token, default));
        Assert.Empty(Writes(aws));
    }

    [Fact]
    public async Task A_power_token_cannot_be_spent_on_an_intent_write()
    {
        var (svc, aws, _, _, _) = Service("schedule");
        var (power, _, _, _, _) = Service();
        var p = await power.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "facts-changed"), await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", p.Token, default));
        Assert.Empty(Writes(aws));
    }

    /// <summary>The ownership and storage checks (every power-check row except the power-only ones) also guard intent writes.</summary>
    public static TheoryData<string, string, Action<World>> IntentOwnershipChecks()
    {
        var d = new TheoryData<string, string, Action<World>>();
        foreach (var row in PowerChecks())
            if (row[1] is not ("running-request-required" or "stop-protection-unverified")) d.Add((string)row[0], (string)row[1], (Action<World>)row[2]);
        return d;
    }

    [Theory, MemberData(nameof(IntentOwnershipChecks))]
    public async Task Intent_prepare_refuses_and_intent_dispatch_reruns_each_ownership_check(string label, string code, Action<World> change)
    {
        _ = label;
        var (svc, aws, w, _, _) = Service("schedule");
        var p = await svc.PrepareIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", default);
        change(w);
        Assert.Equal(new DispatchAnswer("not-sent", Reason: code), await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", p.Token, default));
        var e = await Assert.ThrowsAsync<AdapterException>(() => svc.PrepareIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId with { RecordId = "rec2" }, "2", default));
        Assert.Equal((409, code), (e.Status, e.Code));
        Assert.Empty(Writes(aws));
    }

    public static TheoryData<string, Func<World, (CustomerBinding b, string nonce, string resource, Dictionary<string, string> patch, DispatchIdentity id, string generation)>> IntentFingerprintFields() => new()
    {
        { "patch value", _ => (Bind("schedule"), Nonce, Resource, new() { ["manualOverride"] = "stop" }, IntentId, "2") },
        { "patch key added", _ => (Bind("schedule"), Nonce, Resource, new() { ["manualOverride"] = "run", ["manualOverrideUntil"] = "2026-11-27T00:00:00Z" }, IntentId, "2") },
        { "generation", _ => (Bind("schedule"), Nonce, Resource, new() { ["manualOverride"] = "run" }, IntentId, "3") },
        { "record id", _ => (Bind("schedule"), Nonce, Resource, new() { ["manualOverride"] = "run" }, IntentId with { RecordId = "rec2" }, "2") },
        { "an intent tag's value", w => { w.Vm.Tags.Add(new Tag("scheduleEnabled", "false")); return (Bind("schedule"), Nonce, Resource, new() { ["manualOverride"] = "run" }, IntentId, "2"); } },
        { "ExternalId", w => { w.Exts.Add(ExtB); return (Bind("schedule", ext: ExtB), Nonce, Resource, new() { ["manualOverride"] = "run" }, IntentId, "2"); } },
        { "instance id", w => { w.Retarget("i-456def"); return (Bind("schedule"), Nonce, $"arn:aws:ec2:eu-west-1:{Customer}:instance/i-456def", new() { ["manualOverride"] = "run" }, IntentId, "2"); } },
        { "nonce", w => { w.Own(NonceB); return (Bind("schedule"), NonceB, Resource, new() { ["manualOverride"] = "run" }, IntentId, "2"); } },
        { "organisation", _ => (Bind("schedule"), Nonce, Resource, new() { ["manualOverride"] = "run" }, IntentId with { OrgId = "o2" }, "2") },
        { "region", _ => (Bind("schedule") with { Regions = ["eu-west-1", "eu-central-1"] }, Nonce, $"arn:aws:ec2:eu-central-1:{Customer}:instance/i-123abc", new() { ["manualOverride"] = "run" }, IntentId, "2") },
        { "account", w => { w.Owner = Other; return (Bind("schedule", account: Other), Nonce, $"arn:aws:ec2:eu-west-1:{Other}:instance/i-123abc", new() { ["manualOverride"] = "run" }, IntentId, "2"); } },
        { "connection id (and so the role)", w => { w.CustomerRole = $"spot-schedule-{IdB}"; return (Bind("schedule", id: IdB), Nonce, Resource, new() { ["manualOverride"] = "run" }, IntentId, "2"); } },
    };

    [Theory, MemberData(nameof(IntentFingerprintFields))]
    public async Task Intent_dispatch_refuses_when_one_fingerprint_field_changed_since_prepare(string label, Func<World, (CustomerBinding b, string nonce, string resource, Dictionary<string, string> patch, DispatchIdentity id, string generation)> change)
    {
        _ = label;
        var (svc, aws, w, _, _) = Service("schedule");
        var p = await svc.PrepareIntent(Bind("schedule"), Nonce, Resource, new() { ["manualOverride"] = "run" }, IntentId, "2", default);
        var c = change(w);
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "facts-changed"), await svc.DispatchIntent(c.b, c.nonce, c.resource, c.patch, c.id, c.generation, p.Token, default));
        Assert.Empty(Writes(aws));
    }

    [Fact]
    public async Task The_tag_limit_refuses_at_prepare_and_at_dispatch()
    {
        var (svc, aws, w, _, _) = Service("schedule");
        w.Vm.Tags.AddRange(Enumerable.Range(0, 43).Select(i => new Tag($"k{i}", "v")).Append(new Tag("aws:cloudformation:stack-name", "not counted")));
        // 2 ownership + 43 + 5 patch keys = 50: allowed; aws: tags do not count.
        var p = await svc.PrepareIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", default);
        w.Vm.Tags.Add(new Tag("k-late", "v")); // 51 after the patch
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "intent-tag-limit"), await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", p.Token, default));
        var e = await Assert.ThrowsAsync<AdapterException>(() => svc.PrepareIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId with { RecordId = "rec2" }, "2", default));
        Assert.Equal((409, "intent-tag-limit"), (e.Status, e.Code));
        Assert.Empty(Writes(aws));
    }

    public static TheoryData<string, Dictionary<string, string>> BadPatches() => new()
    {
        { "empty", new() },
        { "foreign key", new() { ["managedBy"] = "x" } },
        { "aliased key", new() { ["ManualOverride"] = "run" } },
        { "long value", new() { ["manualOverrideMeta"] = new string('x', 257) } },
    };

    [Theory, MemberData(nameof(BadPatches))]
    public async Task A_patch_outside_the_intent_keys_is_refused_before_any_aws_call(string label, Dictionary<string, string> patch)
    {
        _ = label;
        var (svc, aws, _, _, _) = Service("schedule");
        var e = await Assert.ThrowsAsync<AdapterException>(() => svc.PrepareIntent(Bind("schedule"), Nonce, Resource, patch, IntentId, "2", default));
        Assert.Equal((400, "bad-request"), (e.Status, e.Code));
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "bad-request"), await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, patch, IntentId, "2", "t", default));
        Assert.Empty(aws.Calls);
    }

    public static TheoryData<string, object, string> TagReceipts() => new()
    {
        { "lost response", new HttpRequestException("sensitive-network"), "outcome-unknown" },
        { "definite rejection", new AmazonServiceException("sensitive", ErrorType.Sender, "TagLimitExceeded", "r", HttpStatusCode.BadRequest), "rejected" },
        { "server error", new AmazonServiceException("sensitive", ErrorType.Receiver, "InternalError", "r", HttpStatusCode.InternalServerError), "outcome-unknown" },
    };

    [Theory, MemberData(nameof(TagReceipts))]
    public async Task The_tag_write_keeps_a_definite_rejection_apart_from_an_unknown_outcome(string label, object write, string outcome)
    {
        _ = label;
        var (svc, aws, w, _, _) = Service("schedule");
        var p = await svc.PrepareIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", default);
        w.TagWrite = write;
        var a = await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", p.Token, default);
        Assert.Equal(outcome, a.Outcome);
        Assert.DoesNotContain("sensitive", JsonSerializer.Serialize(a));
        Assert.Single(Writes(aws));
    }

    [Fact]
    public async Task Verify_schedule_dry_runs_every_intent_key_and_never_applies_a_tag()
    {
        var (svc, aws, _, _, _) = Service("schedule");
        await svc.VerifySchedule(Bind("schedule"), Nonce, Resource, default);
        Assert.Empty(Writes(aws));
        var dry = Assert.Single(aws.Ec2Requests.OfType<CreateTagsRequest>());
        Assert.Equal(ControlPolicies.IntentKeys, dry.Tags.Select(t => t.Key));
        Assert.Equal(3, aws.AssumeRoles.Count(r => r.RoleArn != FakeAws.VendorArn));
    }

    [Fact]
    public async Task Verify_schedule_does_not_mistake_an_ordinary_success_for_dry_run_proof()
    {
        var (svc, _, w, _, _) = Service("schedule");
        w.DryRunSucceedsPlainly = true;
        var e = await Assert.ThrowsAsync<AdapterException>(() => svc.VerifySchedule(Bind("schedule"), Nonce, Resource, default));
        Assert.Equal((403, "intent-permission-unverified"), (e.Status, e.Code));
    }

    [Fact]
    public async Task Observe_returns_the_intent_tags_and_state_and_refuses_a_box_that_is_not_owned()
    {
        var (svc, aws, w, _, _) = Service("schedule");
        w.Vm.Tags.AddRange([new Tag("days", "1,2"), new Tag("Name", "not returned")]);
        var o = await svc.ObserveSchedule(Bind("schedule"), Nonce, Resource, default);
        Assert.Equal([new TagValue("days", "1,2")], o.IntentTags);
        Assert.Equal(("running", "2026-11-26T10:00:00.000Z"), (o.State, o.ObservedAt));
        w.Vm.Tags.RemoveAll(t => t.Key == "spotOrg");
        Assert.Equal("ownership-unverified", (await Assert.ThrowsAsync<AdapterException>(() => svc.ObserveSchedule(Bind("schedule"), Nonce, Resource, default))).Code);
        Assert.Empty(Writes(aws));
    }

    // ─────────────── review R1: a malformed repeat of a dispatched identity is a duplicate ───────────────

    [Fact]
    public async Task A_malformed_repeat_of_a_power_identity_whose_receipt_was_lost_is_a_duplicate_not_not_sent()
    {
        var (svc, aws, w, _, _) = Service();
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        w.PowerWrite = new HttpRequestException("receipt lost");
        Assert.Equal("outcome-unknown", (await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default)).Outcome);
        foreach (var malformed in new Func<Task<DispatchAnswer>>[]
        {
            () => svc.DispatchPower(Bind(), Nonce, Resource, "reboot", false, PowerId, "2", p.Token, default),
            () => svc.DispatchPower(Bind("schedule"), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default),
            () => svc.DispatchPower(Bind(), Nonce, "arn:aws:ec2:eu-west-1:111111111111:instance/i-123abc", "stop", false, PowerId, "2", p.Token, default),
        })
            Assert.Equal(new DispatchAnswer("duplicate-dispatch"), await malformed());
        Assert.Single(Writes(aws));
    }

    [Fact]
    public async Task A_malformed_repeat_of_an_intent_identity_whose_receipt_was_lost_is_a_duplicate_not_not_sent()
    {
        var (svc, aws, w, _, _) = Service("schedule");
        var p = await svc.PrepareIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", default);
        w.TagWrite = new HttpRequestException("receipt lost");
        Assert.Equal("outcome-unknown", (await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", p.Token, default)).Outcome);
        Assert.Equal(new DispatchAnswer("duplicate-dispatch"), await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, new() { ["managedBy"] = "x" }, IntentId, "2", p.Token, default));
        Assert.Equal(new DispatchAnswer("duplicate-dispatch"), await svc.DispatchIntent(Bind(), Nonce, Resource, Schedule, IntentId, "2", p.Token, default));
        Assert.Single(Writes(aws));
    }

    // ─────────────── review R2: intent's own expiry and duplicate paths ───────────────

    [Fact]
    public async Task Intent_counter_example_h_more_than_60_s_after_prepare_is_not_sent_without_an_aws_call()
    {
        var (svc, aws, _, clock, _) = Service("schedule");
        var p = await svc.PrepareIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", default);
        var calls = aws.Calls.Count;
        clock.Now = clock.Now.AddSeconds(61);
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "prepare-expired"), await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", p.Token, default));
        Assert.Equal(calls, aws.Calls.Count);
    }

    [Fact]
    public async Task Intent_checks_the_60_s_limit_again_after_the_fresh_read_just_before_the_write()
    {
        var (svc, aws, w, clock, _) = Service("schedule");
        var p = await svc.PrepareIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", default);
        clock.Now = clock.Now.AddSeconds(59);
        w.OnRead = r => { if (r is DescribeSpotInstanceRequestsRequest) clock.Now = clock.Now.AddSeconds(2); };
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "prepare-expired"), await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", p.Token, default));
        Assert.Empty(Writes(aws));
    }

    [Fact]
    public async Task A_second_intent_dispatch_of_one_identity_is_a_duplicate_even_with_another_payload()
    {
        var (svc, aws, _, _, _) = Service("schedule");
        var p = await svc.PrepareIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", default);
        Assert.Equal("accepted", (await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", p.Token, default)).Outcome);
        var calls = aws.Calls.Count;
        Assert.Equal(new DispatchAnswer("duplicate-dispatch"), await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", p.Token, default));
        Assert.Equal(new DispatchAnswer("duplicate-dispatch"), await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, new() { ["manualOverride"] = "stop" }, IntentId, "2", p.Token, default));
        Assert.Equal(calls, aws.Calls.Count);
        Assert.Single(Writes(aws));
    }

    [Fact]
    public async Task Concurrent_intent_dispatches_of_one_identity_write_at_most_once()
    {
        var (svc, aws, _, _, _) = Service("schedule");
        var p = await svc.PrepareIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", default);
        var answers = await Task.WhenAll(Enumerable.Range(0, 16).Select(_ => Task.Run(() => svc.DispatchIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", p.Token, default))));
        Assert.Single(answers, a => a.Outcome == "accepted");
        Assert.Equal(15, answers.Count(a => a.Outcome == "duplicate-dispatch"));
        Assert.Single(Writes(aws));
    }

    // ─────────────── after the write: never not-sent (pre-review P-7) ───────────────

    [Theory]
    [InlineData("power", "ec2")]
    [InlineData("power", "sts")]
    [InlineData("intent", "ec2")]
    [InlineData("intent", "sts")]
    public async Task A_failure_after_the_write_is_outcome_unknown_never_not_sent(string phase, string client)
    {
        var (svc, aws, _, _, _) = Service(phase == "power" ? "control" : "schedule");
        Action blowUp = () => { if (Writes(aws).Count > 0) throw new InvalidOperationException("dispose failed after the write"); };
        DispatchAnswer a;
        if (phase == "power")
        {
            var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
            if (client == "ec2") aws.OnEc2Dispose = blowUp; else aws.OnStsDispose = blowUp;
            a = await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default);
        }
        else
        {
            var p = await svc.PrepareIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", default);
            if (client == "ec2") aws.OnEc2Dispose = blowUp; else aws.OnStsDispose = blowUp;
            a = await svc.DispatchIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", p.Token, default);
        }
        Assert.Equal(new DispatchAnswer("outcome-unknown", Reason: phase == "power" ? "power-outcome-unknown" : "intent-outcome-unknown"), a);
        Assert.Single(Writes(aws));
    }

    [Fact]
    public async Task A_failure_before_the_write_in_the_same_disposal_path_stays_not_sent()
    {
        // The contrast: the same throwing disposal with no write made is still definitely not sent.
        var (svc, aws, w, _, _) = Service();
        var p = await svc.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        w.Vm.Tags = [];
        aws.OnEc2Dispose = () => throw new InvalidOperationException("dispose failed");
        Assert.Equal("not-sent", (await svc.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default)).Outcome);
        Assert.Empty(Writes(aws));
    }

    // ─────────────── counter-example (c): adapter restart between prepare and dispatch ───────────────

    [Fact]
    public async Task Counter_example_c_a_restarted_adapter_with_the_same_credential_still_decides_the_dispatch()
    {
        var (before, aws, w, clock, _) = Service();
        var p = await before.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        var after = Build(aws, clock, new DispatchMemory()); // new process: same secrets, empty identity memory
        Assert.Equal(new DispatchAnswer("accepted", "stopping"), await after.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default));
        Assert.Single(Writes(aws));
        // ...and it still refuses what it must: a changed fact, after the restart.
        var p2 = await before.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId with { RecordId = "rec2" }, "2", default);
        w.Request.Status = new SpotInstanceStatus { Code = "pending-fulfillment" };
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "running-request-required"), await Build(aws, clock, new DispatchMemory()).DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId with { RecordId = "rec2" }, "2", p2.Token, default));
        Assert.Single(Writes(aws));
    }

    [Fact]
    public async Task Counter_example_c_a_restarted_adapter_with_another_credential_refuses_the_old_token()
    {
        var (before, aws, _, clock, _) = Service();
        var p = await before.PreparePower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", default);
        var after = Build(aws, clock, new DispatchMemory(), System.Text.Encoding.ASCII.GetBytes("another-service-credential-0123456789"));
        Assert.Equal(new DispatchAnswer("not-sent", Reason: "prepare-invalid"), await after.DispatchPower(Bind(), Nonce, Resource, "stop", false, PowerId, "2", p.Token, default));
        Assert.Empty(Writes(aws));
    }

    [Fact]
    public async Task Counter_example_c_holds_for_intent_writes_too()
    {
        var (before, aws, _, clock, _) = Service("schedule");
        var p = await before.PrepareIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", default);
        Assert.Equal(new DispatchAnswer("accepted"), await Build(aws, clock, new DispatchMemory()).DispatchIntent(Bind("schedule"), Nonce, Resource, Schedule, IntentId, "2", p.Token, default));
        Assert.Single(Writes(aws));
    }

    // ─────────────── A7: two customers, concurrently, through the control routes ───────────────

    [Fact]
    public async Task A7_two_customers_prepare_and_dispatch_concurrently_and_each_reaches_only_its_own_role_and_box()
    {
        var aws = new FakeAws();
        var worldA = new World { CustomerRole = $"spot-control-{Id}" };
        var worldB = new World { Owner = Other, CustomerRole = $"spot-control-{IdB}" };
        worldB.Retarget("i-bbb"); worldB.Own(NonceB); worldB.Exts.Clear(); worldB.Exts.Add(ExtB);
        aws.AssumeRole = r => r.RoleArn == FakeAws.VendorArn ? new AssumeRoleResponse { Credentials = FakeAws.Good() }
            : r.RoleArn == Bind().RoleArn && r.ExternalId == Ext ? new AssumeRoleResponse { Credentials = Key("ASIACUSTOMERAAAAAAAA") }
            : r.RoleArn == Bind(account: Other, id: IdB).RoleArn && r.ExternalId == ExtB ? new AssumeRoleResponse { Credentials = Key("ASIACUSTOMERBBBBBBBB") }
            : throw FakeAws.Denied("wrong role or external id");
        var seen = new System.Collections.Concurrent.ConcurrentBag<(string key, AmazonWebServiceRequest request)>();
        aws.Ec2ByKey = (key, r) =>
        {
            seen.Add((key, r));
            return key switch
            {
                "ASIACUSTOMERAAAAAAAA" => Answer(worldA, r),
                "ASIACUSTOMERBBBBBBBB" => Answer(worldB, r),
                _ => throw new InvalidOperationException("an EC2 client was built with a non-customer key"),
            };
        };
        var keyed = new KeyedControlIdentity(aws, new()
        {
            ["ASIACUSTOMERAAAAAAAA"] = (Customer, $"spot-control-{Id}"),
            ["ASIACUSTOMERBBBBBBBB"] = (Other, $"spot-control-{IdB}"),
        });
        var svc = Build(keyed, new FixedClock(), new DispatchMemory());
        var resourceB = $"arn:aws:ec2:eu-west-1:{Other}:instance/i-bbb";
        var bindingB = Bind(account: Other, id: IdB, ext: ExtB);

        var answers = await Task.WhenAll(Enumerable.Range(0, 20).Select(async i =>
        {
            var isA = i % 2 == 0;
            var (b, nonce, res, id) = isA ? (Bind(), Nonce, Resource, new DispatchIdentity("orgA", $"r{i}", "power")) : (bindingB, NonceB, resourceB, new DispatchIdentity("orgB", $"r{i}", "power"));
            var p = await svc.PreparePower(b, nonce, res, "stop", false, id, "2", default);
            return (isA, await svc.DispatchPower(b, nonce, res, "stop", false, id, "2", p.Token, default));
        }));
        Assert.All(answers, a => Assert.Equal(new DispatchAnswer("accepted", "stopping"), a.Item2));
        Assert.True(KeyedControlIdentity.MaxInFlight > 1, $"calls did not overlap (max in flight {KeyedControlIdentity.MaxInFlight})");
        // Every EC2 call made with A's key names only A's box, and B's only B's.
        foreach (var (key, r) in seen)
        {
            List<string> ids = r switch
            {
                DescribeInstancesRequest d => d.InstanceIds,
                StopInstancesRequest st => st.InstanceIds,
                DescribeInstanceAttributeRequest at => new List<string> { at.InstanceId },
                _ => new List<string>(),
            };
            Assert.All(ids, x => Assert.Equal(key == "ASIACUSTOMERAAAAAAAA" ? "i-123abc" : "i-bbb", x));
        }
        Assert.Equal(10, seen.Count(s => s.key == "ASIACUSTOMERAAAAAAAA" && s.request is StopInstancesRequest { DryRun: not true }));
        Assert.Equal(10, seen.Count(s => s.key == "ASIACUSTOMERBBBBBBBB" && s.request is StopInstancesRequest { DryRun: not true }));
        // Every customer AssumeRole carried its own role's ExternalId.
        Assert.All(aws.AssumeRoles.Where(r => r.RoleArn != FakeAws.VendorArn), r => Assert.Equal(r.RoleArn!.Contains(Other) ? ExtB : Ext, r.ExternalId));
    }

    private static Credentials Key(string id) => new() { AccessKeyId = id, SecretAccessKey = "s", SessionToken = "t", Expiration = DateTime.UtcNow.AddMinutes(15) };

    /// <summary>GetCallerIdentity answers by the client's key (vendor, customer A, customer B), and waits for real overlap.</summary>
    internal sealed class KeyedControlIdentity(FakeAws inner, Dictionary<string, (string account, string role)> customers) : IAwsClients
    {
        public static int InFlight, MaxInFlight;
        public IStsPort Sts(AWSCredentials credentials, string region) => new S(inner.Sts(credentials, region), credentials.GetCredentials().AccessKey, customers);
        public IEc2Port Ec2(AWSCredentials credentials, string region) => inner.Ec2(credentials, region);
        public IEc2Port Ec2NoRetry(AWSCredentials credentials, string region) => inner.Ec2NoRetry(credentials, region);
        private sealed class S(IStsPort sts, string key, Dictionary<string, (string account, string role)> customers) : IStsPort
        {
            public async Task<GetCallerIdentityResponse> GetCallerIdentityAsync(CancellationToken ct)
            {
                var now = Interlocked.Increment(ref InFlight);
                int seen; do { seen = Volatile.Read(ref MaxInFlight); } while (now > seen && Interlocked.CompareExchange(ref MaxInFlight, now, seen) != seen);
                try
                {
                    await Task.Delay(20, ct);
                    return key == "ASIATEMPORARYKEY0001"
                        ? new GetCallerIdentityResponse { Account = "123456789012", Arn = "arn:aws:sts::123456789012:assumed-role/vendor-runtime/x" }
                        : customers.TryGetValue(key, out var c) ? new GetCallerIdentityResponse { Account = c.account, Arn = $"arn:aws:sts::{c.account}:assumed-role/{c.role}/x" }
                        : throw new InvalidOperationException("unexpected identity");
                }
                finally { Interlocked.Decrement(ref InFlight); }
            }
            public Task<AssumeRoleResponse> AssumeRoleAsync(AssumeRoleRequest request, CancellationToken ct) => sts.AssumeRoleAsync(request, ct);
            public void Dispose() => sts.Dispose();
        }
    }

    // ───────────────────────── policy baselines ─────────────────────────

    [Fact]
    public void The_csharp_action_baselines_equal_the_generated_typescript_inventories()
    {
        var root = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "../../../../../../../packages/api/src/providers/aws"));
        static List<(string[] actions, bool unscoped)> Parse(string file)
        {
            var text = File.ReadAllText(file);
            var json = text[text.IndexOf('[')..(text.LastIndexOf(']') + 1)];
            using var doc = JsonDocument.Parse(json);
            return doc.RootElement.EnumerateArray().Select(r => (r.GetProperty("actions").EnumerateArray().Select(a => a.GetString()!).ToArray(), r.GetProperty("unscoped").GetBoolean())).ToList();
        }
        var control = Parse(Path.Combine(root, "aws-control-actions.generated.ts"));
        Assert.Equal(control.Count, ControlPolicies.ControlBaseline.Length);
        for (var i = 0; i < control.Count; i++)
        {
            Assert.Equal(control[i].actions, ControlPolicies.ControlBaseline[i].Actions);
            Assert.Equal(control[i].unscoped, ControlPolicies.ControlBaseline[i].Unscoped);
        }
        var schedule = Assert.Single(Parse(Path.Combine(root, "aws-schedule-actions.generated.ts")));
        Assert.Equal(schedule.actions, ControlPolicies.ScheduleBaseline);
        Assert.True(schedule.unscoped);

        // The intent keys: AWS_SCHEDULE_KEYS + AWS_OVERRIDE_KEYS, resolved through vm-tags.ts TAG.
        var tagFile = File.ReadAllText(Path.GetFullPath(Path.Combine(root, "../../azure/vm-tags.ts")));
        var intentFile = File.ReadAllText(Path.Combine(root, "aws-schedule-intent.ts"));
        IEnumerable<string> Keys(string name) => Regex.Match(intentFile, $@"export const {name} = \[([^\]]*)\]").Groups[1].Value.Split(',')
            .Select(k => k.Trim().Replace("TAG.", "")).Select(k => Regex.Match(tagFile, $@"\n\s*{k}: '([A-Za-z]+)'").Groups[1].Value);
        Assert.Equal(Keys("AWS_SCHEDULE_KEYS").Concat(Keys("AWS_OVERRIDE_KEYS")), ControlPolicies.IntentKeys);
    }
}
