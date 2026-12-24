using System.Security.Cryptography;
using System.Text;
using AwsAdapter.Secrets;

namespace AwsAdapter.Aws;

/// <summary>
/// The prepare token shared by every guarded call (plan §3.1–3.2): power and intent writes (slice 2) and the paid cost query
/// (slice 3). token = base64url(preparedAt ms) "." base64url(SHA-256 of facts) "." base64url(HMAC-SHA256(service credential,
/// both)). The facts themselves never leave the adapter; dispatch recomputes them and compares digests. Each caller's facts
/// carry its phase and a digest of its payload, so a token prepared for one kind of call never matches another.
/// </summary>
public sealed class PrepareTokens(AdapterSecrets secrets, TimeProvider clock)
{
    public static readonly TimeSpan Lifetime = TimeSpan.FromSeconds(60);

    public sealed record Prepared(string DigestHex, DateTimeOffset PreparedAt);

    public string Sign(string facts, DateTimeOffset preparedAt)
    {
        var at = B64(Encoding.ASCII.GetBytes(preparedAt.ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture)));
        var digest = B64(SHA256.HashData(Encoding.UTF8.GetBytes(facts)));
        return $"{at}.{digest}.{B64(Mac($"{at}.{digest}"))}";
    }

    public Prepared? Verify(string? token)
    {
        if (token is null || token.Length > 512) return null;
        var parts = token.Split('.');
        if (parts.Length != 3) return null;
        byte[] mac, at, digest;
        try { mac = Unb64(parts[2]); at = Unb64(parts[0]); digest = Unb64(parts[1]); }
        catch (FormatException) { return null; }
        if (!CryptographicOperations.FixedTimeEquals(mac, Mac($"{parts[0]}.{parts[1]}")) || digest.Length != 32) return null;
        if (!long.TryParse(Encoding.ASCII.GetString(at), System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var ms)) return null;
        return new Prepared(Convert.ToHexStringLower(digest), DateTimeOffset.FromUnixTimeMilliseconds(ms));
    }

    public static bool Matches(string facts, string preparedDigestHex) =>
        CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(facts)))), Encoding.ASCII.GetBytes(preparedDigestHex));

    /// <summary>Refused 60 s after prepare, and refused when prepare claims a time in the future (clock or forgery).</summary>
    public bool Expired(DateTimeOffset preparedAt)
    {
        var age = clock.GetUtcNow() - preparedAt;
        return age > Lifetime || age < TimeSpan.Zero;
    }

    public static string Digest(string value) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));

    public static string Iso(DateTimeOffset t) => t.UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", System.Globalization.CultureInfo.InvariantCulture);

    private byte[] Mac(string value)
    {
        var key = secrets.ServiceCredential ?? throw new AdapterException(503, "adapter-unconfigured", "The adapter is not configured");
        return HMACSHA256.HashData(key, Encoding.ASCII.GetBytes("aws-adapter-prepare-v1|" + value));
    }

    private static string B64(byte[] b) => Convert.ToBase64String(b).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    private static byte[] Unb64(string s)
    {
        if (s.Length is 0 or > 128 || s.Any(c => !(char.IsAsciiLetterOrDigit(c) || c is '-' or '_'))) throw new FormatException();
        var t = s.Replace('-', '+').Replace('_', '/');
        return Convert.FromBase64String(t.PadRight(t.Length + (4 - t.Length % 4) % 4, '='));
    }
}
