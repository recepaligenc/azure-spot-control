using System.Text.RegularExpressions;

namespace AwsAdapter.Aws;

/// <summary>
/// The names the product writes in a customer's AWS account, per name generation: a copy of the AWS part of
/// packages/api/src/azure/ownership-names.ts (its ownership-names.spec.ts compares the two files). The generation is the
/// first letter of the connection's ownership code: n = 1 (the "spot" names), i = 2 (the "idlezero" names).
/// </summary>
public sealed record OwnershipNames(int Generation, string ManagedBy, string ManagedValue, string Owner, string[] OwnKeys,
    string ControlRole, string ScheduleRole, string BillingRole)
{
    public static readonly OwnershipNames First = new(1, "managedBy", "spot-gatekeeper", "spotOrg",
        ["spotOrg", "spotCreatedBy", "spotCreateId", "spot-vm", "spot-rg", "spot-disk"],
        "spot-control-", "spot-schedule-", "spot-billing-");
    public static readonly OwnershipNames Second = new(2, "managedBy", "idlezero", "idlezeroOrg",
        ["idlezeroOrg", "idlezeroCreatedBy", "idlezeroCreateId", "idlezero-vm", "idlezero-rg", "idlezero-disk"],
        "idlezero-control-", "idlezero-schedule-", "idlezero-billing-");

    /// <summary>The generations in this table; after First and Second, because static fields are set in order.</summary>
    public static readonly int[] Generations = [First.Generation, Second.Generation];

    private static readonly Regex Code = new(@"\A[ni][0-9a-f]{24}\z", RegexOptions.CultureInvariant);

    /// <summary>The names of a code's connection, or null when the code is malformed: refuse, never fall back.</summary>
    public static OwnershipNames? For(string? code) => code is null || !Code.IsMatch(code) ? null : code[0] == 'n' ? First : Second;

    /// <summary>The set of the other generation. One of its keys on a machine means a second claim: refused for everybody.</summary>
    public OwnershipNames Other => Generation == 1 ? Second : First;

    public static string RoleArn(string prefix, CustomerBinding b) => $"arn:aws:iam::{b.AccountId}:role/{prefix}{b.ConnectionId}";
}
