using System.Text.Json;
using System.Text.RegularExpressions;

namespace AwsAdapter.Aws;

/// <summary>
/// Session policies for the control (power), schedule (intent tag) and billing (cost) roles: port of aws-control-policy.ts,
/// aws-schedule-policy.ts and aws-billing-policy.ts. A session policy can only narrow what the customer's role allows. The action baselines are
/// copies of packages/api/src/providers/aws/aws-*-actions.generated.ts; a kept test compares them with those files.
/// </summary>
public static class ControlPolicies
{
    public static readonly (string[] Actions, bool Unscoped)[] ControlBaseline =
    [
        (["ec2:DescribeInstanceAttribute", "ec2:StartInstances", "ec2:StopInstances"], false),
        (["ec2:DescribeInstanceTypes", "ec2:DescribeInstances", "ec2:DescribeSpotInstanceRequests"], true),
    ];
    public static readonly string[] ScheduleBaseline = ["ec2:CreateTags", "ec2:DescribeInstanceTypes", "ec2:DescribeInstances", "ec2:DescribeSpotInstanceRequests"];

    /// <summary>Copy of aws-billing-actions.generated.ts (slice 3).</summary>
    public static readonly (string[] Actions, bool Unscoped)[] BillingBaseline =
    [
        (["aws-portal:ViewBilling"], true),
        (["ce:GetCostAndUsage"], false),
    ];
    /// <summary>ViewBilling is a GetCostAndUsage authorization dependency; never add writes or opt-ins.</summary>
    private static readonly HashSet<string> BillingEnvelope = ["ce:GetCostAndUsage", "aws-portal:ViewBilling"];

    /// <summary>The eight intent tag keys (packages/api/src/providers/aws/aws-schedule-intent.ts AWS_SCHEDULE_KEYS + AWS_OVERRIDE_KEYS).</summary>
    public static readonly string[] IntentKeys = ["scheduleEnabled", "openUk", "closeUk", "days", "scheduleTz", "manualOverride", "manualOverrideUntil", "manualOverrideMeta"];

    private static readonly HashSet<string> Envelope = ["ec2:DescribeInstances", "ec2:DescribeInstanceTypes", "ec2:DescribeSpotInstanceRequests",
        "ec2:DescribeInstanceAttribute", "ec2:StartInstances", "ec2:StopInstances"];
    private static readonly string[] ScheduleReads = ["ec2:DescribeInstances", "ec2:DescribeInstanceTypes", "ec2:DescribeSpotInstanceRequests"];

    public static string Control(CustomerBinding b, string nonce, string resourceId)
    {
        Check(b, nonce);
        var statements = ControlBaseline.Select(row => new Dictionary<string, object>
        {
            ["Effect"] = "Allow",
            ["Action"] = row.Actions.Where(Envelope.Contains).ToArray(),
            ["Resource"] = row.Unscoped ? new[] { "*" } : new[] { resourceId },
        }).ToList();
        for (var i = 0; i < statements.Count; i++)
            if (!ControlBaseline[i].Unscoped)
                statements[i]["Condition"] = Owned(nonce);
        return JsonSerializer.Serialize(new Dictionary<string, object> { ["Version"] = "2012-10-17", ["Statement"] = statements.Where(s => ((string[])s["Action"]).Length > 0) });
    }

    public static string Schedule(CustomerBinding b, string nonce, string resourceId)
    {
        Check(b, nonce);
        if (ScheduleReads.Append("ec2:CreateTags").Any(a => !ScheduleBaseline.Contains(a))) throw new InvalidOperationException("Generated AWS schedule inventory is incomplete");
        object[] statement =
        [
            new Dictionary<string, object> { ["Effect"] = "Allow", ["Action"] = ScheduleReads, ["Resource"] = new[] { "*" } },
            new Dictionary<string, object>
            {
                ["Effect"] = "Allow", ["Action"] = new[] { "ec2:CreateTags" }, ["Resource"] = new[] { resourceId },
                ["Condition"] = new Dictionary<string, object>
                {
                    ["StringEquals"] = Owned(nonce)["StringEquals"],
                    ["ForAllValues:StringEquals"] = new Dictionary<string, object> { ["aws:TagKeys"] = IntentKeys },
                    ["Null"] = NoOlderOwner(nonce, new() { ["aws:TagKeys"] = "false" }),
                },
            },
        ];
        return JsonSerializer.Serialize(new Dictionary<string, object> { ["Version"] = "2012-10-17", ["Statement"] = statement });
    }

    /// <summary>awsBillingPolicy: Cost Explorer on the account's primary billing view only. The output is byte-identical to
    /// JSON.stringify(awsBillingPolicy(connection)) (kept test).</summary>
    public static string Billing(CustomerBinding b)
    {
        if (b?.AccountId is null || !Regex.IsMatch(b.AccountId, "^[0-9]{12}$")) throw new AdapterException(400, "bad-request", "Invalid billing scope");
        var generated = BillingBaseline.SelectMany(row => row.Actions).ToHashSet(StringComparer.Ordinal);
        if (BillingEnvelope.Any(a => !generated.Contains(a))) throw new InvalidOperationException("Generated billing permission inventory is incomplete");
        var statements = BillingBaseline.Select(row => new Dictionary<string, object>
        {
            ["Effect"] = "Allow",
            ["Action"] = row.Actions.Where(BillingEnvelope.Contains).ToArray(),
            ["Resource"] = row.Unscoped ? new[] { "*" } : new[] { $"arn:aws:billing::{b.AccountId}:billingview/primary" },
        }).Where(s => ((string[])s["Action"]).Length > 0);
        return JsonSerializer.Serialize(new Dictionary<string, object> { ["Version"] = "2012-10-17", ["Statement"] = statements });
    }

    /// <summary>awsOwnedCondition (ownership-names.ts): the two ownership tags in the code's own generation.</summary>
    private static Dictionary<string, object> Owned(string nonce)
    {
        var names = OwnershipNames.For(nonce)!;
        var condition = new Dictionary<string, object>
        {
            ["StringEquals"] = new Dictionary<string, object> { [$"aws:ResourceTag/{names.ManagedBy}"] = names.ManagedValue, [$"aws:ResourceTag/{names.Owner}"] = nonce },
        };
        if (names.Generation == 2) condition["Null"] = NoOlderOwner(nonce, []);
        return condition;
    }

    /// <summary>A generation-2 rule also demands that the older owner tag is absent; generation-1 rules stay as customers installed them.</summary>
    private static Dictionary<string, object> NoOlderOwner(string nonce, Dictionary<string, object> conditions)
    {
        if (OwnershipNames.For(nonce)!.Generation == 2) conditions[$"aws:ResourceTag/{OwnershipNames.First.Owner}"] = "true";
        return conditions;
    }

    private static void Check(CustomerBinding b, string nonce)
    {
        if (OwnershipNames.For(nonce) is null || b.Regions is null || b.Regions.Length == 0 || b.Regions.Any(r => r is null || !IdentityChain.Region.IsMatch(r)))
            throw new AdapterException(400, "bad-request", "Invalid AWS control scope");
    }
}
