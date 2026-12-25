using System.Net;
using System.Net.Http.Json;
using System.Text.Json;

namespace AwsAdapter.Secrets;

public interface ISecretSource
{
    /// <summary>The fields of the adapter's Vault secret, or null when they cannot be read. Never throws for a Vault failure.</summary>
    Task<IReadOnlyDictionary<string, string>?> ReadAsync(CancellationToken ct);
}

/// <summary>
/// Reads <c>secret/data/idlezero-aws-adapter</c> with the adapter's scoped AppRole token, written by vault-init to the adapter's
/// own volume as <c>SCOPED_TOKEN=…</c>, <c>VAULT_ROLE_ID=…</c>, <c>VAULT_SECRET_ID=…</c> lines (the same file shape the api
/// reads). If the stored token is refused, it logs in again with the role id and secret id. Values are never logged.
/// </summary>
public sealed class VaultSecretSource(HttpClient http, string vaultAddress, string credentialsFile, string secretPath, ILogger<VaultSecretSource> log) : ISecretSource
{
    public async Task<IReadOnlyDictionary<string, string>?> ReadAsync(CancellationToken ct)
    {
        Dictionary<string, string> creds;
        try { creds = ParseCredentialsFile(await File.ReadAllTextAsync(credentialsFile, ct)); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            log.LogWarning("vault-credentials-unreadable {Kind}", e.GetType().Name);
            return null;
        }

        creds.TryGetValue("SCOPED_TOKEN", out var token);
        if (!string.IsNullOrEmpty(token))
        {
            var (status, fields) = await ReadSecret(token, ct);
            if (status == HttpStatusCode.OK) return fields;
            if (status != HttpStatusCode.Forbidden) { log.LogWarning("vault-read-failed {Status}", (int)status); return null; }
        }

        if (!creds.TryGetValue("VAULT_ROLE_ID", out var roleId) || !creds.TryGetValue("VAULT_SECRET_ID", out var secretId))
        {
            log.LogWarning("vault-token-refused-and-no-approle-credentials");
            return null;
        }
        var fresh = await Login(roleId, secretId, ct);
        if (fresh is null) return null;
        var (again, retried) = await ReadSecret(fresh, ct);
        if (again == HttpStatusCode.OK) return retried;
        log.LogWarning("vault-read-failed {Status}", (int)again);
        return null;
    }

    internal static Dictionary<string, string> ParseCredentialsFile(string text)
    {
        var map = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var raw in text.Split('\n'))
        {
            var line = raw.TrimEnd('\r');
            var eq = line.IndexOf('=');
            if (eq <= 0) continue;
            map[line[..eq]] = line[(eq + 1)..];
        }
        return map;
    }

    private async Task<(HttpStatusCode, IReadOnlyDictionary<string, string>?)> ReadSecret(string token, CancellationToken ct)
    {
        using var req = new HttpRequestMessage(HttpMethod.Get, $"{vaultAddress.TrimEnd('/')}/v1/{secretPath.TrimStart('/')}");
        req.Headers.Add("X-Vault-Token", token);
        try
        {
            using var res = await http.SendAsync(req, ct);
            if (res.StatusCode != HttpStatusCode.OK) return (res.StatusCode, null);
            using var doc = await JsonDocument.ParseAsync(await res.Content.ReadAsStreamAsync(ct), cancellationToken: ct);
            // KV-v2 shape: { data: { data: { FIELD: "value", … } } }. Only string fields are taken.
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("data", out var outer) || outer.ValueKind != JsonValueKind.Object
                || !outer.TryGetProperty("data", out var inner) || inner.ValueKind != JsonValueKind.Object)
            {
                log.LogWarning("vault-unexpected-shape");
                return (HttpStatusCode.UnprocessableEntity, null);
            }
            var fields = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var p in inner.EnumerateObject())
                if (p.Value.ValueKind == JsonValueKind.String) fields[p.Name] = p.Value.GetString()!;
            return (HttpStatusCode.OK, fields);
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or JsonException)
        {
            log.LogWarning("vault-unreachable {Kind}", e.GetType().Name);
            return (HttpStatusCode.ServiceUnavailable, null);
        }
    }

    private async Task<string?> Login(string roleId, string secretId, CancellationToken ct)
    {
        try
        {
            using var res = await http.PostAsJsonAsync($"{vaultAddress.TrimEnd('/')}/v1/auth/approle/login", new { role_id = roleId, secret_id = secretId }, ct);
            if (!res.IsSuccessStatusCode) { log.LogWarning("vault-login-failed {Status}", (int)res.StatusCode); return null; }
            using var doc = await JsonDocument.ParseAsync(await res.Content.ReadAsStreamAsync(ct), cancellationToken: ct);
            var root = doc.RootElement;
            return root.ValueKind == JsonValueKind.Object && root.TryGetProperty("auth", out var auth) && auth.ValueKind == JsonValueKind.Object
                && auth.TryGetProperty("client_token", out var t) && t.ValueKind == JsonValueKind.String
                ? t.GetString() : null;
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or JsonException)
        {
            log.LogWarning("vault-unreachable {Kind}", e.GetType().Name);
            return null;
        }
    }
}
