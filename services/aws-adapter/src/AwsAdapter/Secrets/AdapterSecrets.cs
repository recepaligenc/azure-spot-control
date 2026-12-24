using System.Text.RegularExpressions;

namespace AwsAdapter.Secrets;

/// <summary>
/// The platform's own (vendor) AWS key, read from Vault only. It is never taken from the process environment, an AWS
/// profile, a container credential endpoint or instance metadata (plan §3.4, decision record sub-choice 5; KIMLIK=VAULT-KEY).
/// </summary>
public sealed class VendorKey
{
    private static readonly Regex AccessKeyId = new("^(AKIA|ASIA)[A-Z0-9]{16}$", RegexOptions.CultureInvariant);

    public string AccessKeyIdValue { get; }
    internal string SecretAccessKey { get; }

    private VendorKey(string accessKeyId, string secretAccessKey)
    {
        AccessKeyIdValue = accessKeyId;
        SecretAccessKey = secretAccessKey;
    }

    /// <summary>Both fields valid, or null. A half-set key is treated as absent, never as usable.</summary>
    public static VendorKey? From(string? accessKeyId, string? secretAccessKey)
    {
        if (accessKeyId is null || secretAccessKey is null) return null;
        if (!AccessKeyId.IsMatch(accessKeyId)) return null;
        if (secretAccessKey.Length < 30 || secretAccessKey.Length > 128 || secretAccessKey.Any(char.IsWhiteSpace)) return null;
        return new VendorKey(accessKeyId, secretAccessKey);
    }

    /// <summary>Never prints the secret; the key id is reduced to its first four characters.</summary>
    public override string ToString() => $"VendorKey({AccessKeyIdValue[..4]}…, secret redacted)";
}

/// <summary>What the adapter loaded at start. Secrets are read once; a change in Vault takes effect on restart.</summary>
public sealed class AdapterSecrets
{
    public const int MinServiceCredentialLength = 32;

    /// <summary>The shared credential the API must present. Null = not loaded: every authenticated route refuses.</summary>
    internal byte[]? ServiceCredential { get; }
    public VendorKey? Vendor { get; }
    /// <summary>Why the load is incomplete, as a code safe to log (never a value).</summary>
    public IReadOnlyList<string> Problems { get; }

    public bool ServiceCredentialLoaded => ServiceCredential is not null;

    internal AdapterSecrets(byte[]? serviceCredential, VendorKey? vendor, IReadOnlyList<string> problems)
    {
        ServiceCredential = serviceCredential;
        Vendor = vendor;
        Problems = problems;
    }

    public static readonly AdapterSecrets Unavailable = new(null, null, ["secret-source-unavailable"]);

    /// <summary>Builds the secrets from the Vault fields. Unknown fields are ignored; no field is read from anywhere else.</summary>
    public static AdapterSecrets FromFields(IReadOnlyDictionary<string, string>? fields)
    {
        if (fields is null) return Unavailable;
        var problems = new List<string>();
        byte[]? credential = null;
        if (fields.TryGetValue("SERVICE_CREDENTIAL", out var c) && c.Length >= MinServiceCredentialLength && !c.Any(char.IsWhiteSpace))
            credential = System.Text.Encoding.UTF8.GetBytes(c);
        else
            problems.Add("service-credential-missing-or-invalid");

        fields.TryGetValue("VENDOR_ACCESS_KEY_ID", out var keyId);
        fields.TryGetValue("VENDOR_SECRET_ACCESS_KEY", out var secret);
        var vendor = VendorKey.From(keyId, secret);
        if (vendor is null)
            problems.Add(keyId is null && secret is null ? "vendor-key-absent" : "vendor-key-invalid");

        return new AdapterSecrets(credential, vendor, problems);
    }
}
