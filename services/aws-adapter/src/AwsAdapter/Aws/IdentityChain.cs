using System.Text.RegularExpressions;
using Amazon.Runtime;
using Amazon.SecurityToken.Model;
using AwsAdapter.Secrets;

namespace AwsAdapter.Aws;

/// <summary>An answer the adapter gives with a stable code (the Node forwarder re-raises it as the same Nest exception).</summary>
public sealed class AdapterException(int status, string code, string message) : Exception(message)
{
    public int Status { get; } = status;
    public string Code { get; } = code;
}

/// <summary>
/// The customer binding the API sends for one call. The adapter re-checks its shape; it never reads the database, so the
/// API stays the authority on which connection belongs to which tenant.
/// </summary>
public sealed record CustomerBinding(string ConnectionId, string AccountId, string[] Regions, string RoleArn, string ExternalId, string VendorPrincipal);

/// <summary>
/// The identity chain of today's aws-live-sdk.ts:18-51, with one hop added for the Vault-held key (owner, KIMLIK=VAULT-KEY):
/// vendor key (IAM user) → AssumeRole into the vendor role → check that identity is exactly the vendor role → AssumeRole
/// into the customer's role with its ExternalId (optionally proving that a missing and a wrong ExternalId are refused) →
/// check the returned identity is exactly the customer's role → run the read with those temporary credentials.
/// </summary>
public sealed class IdentityChain(IAwsClients clients, AdapterSecrets secrets, IConfiguration config)
{
    internal static readonly Regex Role = new(@"^arn:aws:iam::([0-9]{12}):role\/(?:[A-Za-z0-9+=,.@_-]+\/)*([A-Za-z0-9+=,.@_-]+)$", RegexOptions.CultureInvariant);
    internal static readonly Regex Region = new(@"^(?!cn-|us-gov-)[a-z]{2}-[a-z]+-[1-9][0-9]?$", RegexOptions.CultureInvariant);
    private static readonly Regex ConnectionId = new("^cc[a-f0-9]{24}$", RegexOptions.CultureInvariant);
    public static readonly TimeSpan Deadline = TimeSpan.FromSeconds(60);

    /// <summary>The vendor role the customer's trust names. Configuration key VENDOR_ROLE_ARN (not an AWS_* variable).</summary>
    public string? VendorRoleArn => config["VENDOR_ROLE_ARN"] is { } v && Role.IsMatch(v) ? v : null;

    public static void ValidateBinding(CustomerBinding b, string vendorRoleArn)
    {
        var expected = b.RoleArn is null ? null : Role.Match(b.RoleArn);
        if (b.ConnectionId is null || !ConnectionId.IsMatch(b.ConnectionId) || b.AccountId is null || !Regex.IsMatch(b.AccountId, "^[0-9]{12}$")
            || expected is null || !expected.Success || expected.Groups[1].Value != b.AccountId || b.VendorPrincipal != vendorRoleArn
            || b.Regions is null || b.Regions.Length == 0 || b.Regions.Length > 32 || b.Regions.Any(r => r is null || !Region.IsMatch(r))
            || b.ExternalId is null || b.ExternalId.Length is < 2 or > 1224)
            throw new AdapterException(403, "identity-binding-invalid", "AWS connection identity does not match its configured trust");
    }

    public async Task<T> WithCustomerCredentials<T>(CustomerBinding b, bool checkTrust, string? sessionPolicy,
        Func<SessionAWSCredentials, CancellationToken, Task<T>> read, CancellationToken outer)
    {
        if (secrets.Vendor is not { } key || VendorRoleArn is not { } vendorArn)
            throw new AdapterException(503, "vendor-unconfigured", "AWS vendor identity is not configured");
        ValidateBinding(b, vendorArn);
        var vendor = Role.Match(vendorArn);
        var customer = Role.Match(b.RoleArn);
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(outer);
        cts.CancelAfter(Deadline);
        var ct = cts.Token;
        var region = b.Regions[0];

        // Hop 1: the Vault-held key may only become the vendor role.
        Credentials vendorCreds;
        using (var userSts = clients.Sts(new BasicAWSCredentials(key.AccessKeyIdValue, key.SecretAccessKey), region))
            vendorCreds = Complete((await Call(() => userSts.AssumeRoleAsync(new AssumeRoleRequest { RoleArn = vendorArn, RoleSessionName = "spot-adapter-vendor", DurationSeconds = 900 }, ct))).Credentials);

        using var vendorSts = clients.Sts(new SessionAWSCredentials(vendorCreds.AccessKeyId, vendorCreds.SecretAccessKey, vendorCreds.SessionToken), region);
        var runtime = await Call(() => vendorSts.GetCallerIdentityAsync(ct));
        if (runtime.Account != vendor.Groups[1].Value || runtime.Arn is null || !runtime.Arn.StartsWith($"arn:aws:sts::{vendor.Groups[1].Value}:assumed-role/{vendor.Groups[2].Value}/", StringComparison.Ordinal))
            throw new AdapterException(403, "vendor-identity-mismatch", "AWS runtime identity differs from the configured vendor role");

        AssumeRoleRequest Request(string? externalId) => new()
        {
            RoleArn = b.RoleArn, RoleSessionName = b.ConnectionId, DurationSeconds = 900, ExternalId = externalId,
            Policy = sessionPolicy,
        };
        var grant = await Call(() => vendorSts.AssumeRoleAsync(Request(b.ExternalId), ct));
        if (checkTrust)
        {
            foreach (var wrong in new string?[] { null, b.ExternalId + "-invalid" })
            {
                var refused = false;
                try { await vendorSts.AssumeRoleAsync(Request(wrong), ct); }
                catch (AmazonServiceException e) when (Denied(e)) { refused = true; }
                catch (Exception e) when (e is not AdapterException) { throw Translate(e); }
                if (!refused) throw new AdapterException(403, "external-id-not-enforced", "AWS trust must reject missing and incorrect ExternalId values");
            }
        }
        var c = Complete(grant.Credentials);
        var credentials = new SessionAWSCredentials(c.AccessKeyId, c.SecretAccessKey, c.SessionToken);
        using (var customerSts = clients.Sts(credentials, region))
        {
            var who = await Call(() => customerSts.GetCallerIdentityAsync(ct));
            if (who.Account != b.AccountId || who.Arn is null || !who.Arn.StartsWith($"arn:aws:sts::{b.AccountId}:assumed-role/{customer.Groups[2].Value}/", StringComparison.Ordinal))
                throw new AdapterException(403, "customer-identity-mismatch", "AWS returned a different customer identity");
        }
        return await read(credentials, ct);
    }

    private static Credentials Complete(Credentials? c)
    {
        if (c is null || string.IsNullOrEmpty(c.AccessKeyId) || string.IsNullOrEmpty(c.SecretAccessKey) || string.IsNullOrEmpty(c.SessionToken)
            || c.Expiration is not { } exp || exp.ToUniversalTime() <= DateTime.UtcNow)
            throw new AdapterException(503, "provider-unavailable", "AWS returned incomplete temporary credentials");
        return c;
    }

    internal static bool Denied(AmazonServiceException e) => e.ErrorCode is "AccessDenied" or "AccessDeniedException";

    /// <summary>Runs one identity call; a refusal becomes permission-denied, anything else provider-unavailable.</summary>
    private static async Task<T> Call<T>(Func<Task<T>> call)
    {
        try { return await call(); }
        catch (Exception e) when (e is not AdapterException) { throw Translate(e); }
    }

    internal static AdapterException Translate(Exception e) => e is AmazonServiceException s && (Denied(s) || s.ErrorCode == "UnauthorizedOperation")
        ? new AdapterException(403, "permission-denied", "AWS refused this identity step")
        : new AdapterException(503, "provider-unavailable", "AWS could not complete this identity step");
}
