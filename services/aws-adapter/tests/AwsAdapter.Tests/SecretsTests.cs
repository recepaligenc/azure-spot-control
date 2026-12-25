using System.Net;
using System.Text;
using AwsAdapter.Secrets;
using Microsoft.Extensions.Logging;
using Xunit;

namespace AwsAdapter.Tests;

internal sealed class ListLogger<T> : ILogger<T>
{
    public readonly List<string> Lines = [];
    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
    public bool IsEnabled(LogLevel logLevel) => true;
    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        => Lines.Add(formatter(state, exception) + (exception?.ToString() ?? ""));
}

internal sealed class ScriptedHandler(Func<HttpRequestMessage, HttpResponseMessage> answer) : HttpMessageHandler
{
    public readonly List<string> Seen = [];
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        Seen.Add($"{request.Method} {request.RequestUri!.AbsolutePath} token={(request.Headers.TryGetValues("X-Vault-Token", out var t) ? t.Single() : "-")}");
        return Task.FromResult(answer(request));
    }
}

/// <summary>Vault reading (plan §3.4, KIMLIK=VAULT-KEY) and plan §5 A8: no secret value ever reaches a log line.</summary>
public class SecretsTests : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("aws-adapter-test").FullName;
    public void Dispose() => Directory.Delete(_dir, recursive: true);

    private const string Kv = """{"data":{"data":{"SERVICE_CREDENTIAL":"test-service-credential-0123456789abcdef","VENDOR_ACCESS_KEY_ID":"AKIAABCDEFGHIJKLMNOP","VENDOR_SECRET_ACCESS_KEY":"wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEYzz","N":1}}}""";
    private static HttpResponseMessage Json(HttpStatusCode s, string body) => new(s) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    private string CredsFile(string text) { var p = Path.Combine(_dir, "token.txt"); File.WriteAllText(p, text); return p; }

    private static (VaultSecretSource, ScriptedHandler, ListLogger<VaultSecretSource>) Source(string credsPath, Func<HttpRequestMessage, HttpResponseMessage> answer)
    {
        var handler = new ScriptedHandler(answer);
        var log = new ListLogger<VaultSecretSource>();
        return (new VaultSecretSource(new HttpClient(handler), "http://vault:8200", credsPath, "secret/data/idlezero-aws-adapter", log), handler, log);
    }

    private static void AssertNoSecretIn(IEnumerable<string> lines)
    {
        foreach (var l in lines)
            foreach (var s in new[] { "test-service-credential", "AKIAABCDEFGHIJKLMNOP", "wJalrXUtnFEMIK7MDENG", "scoped-token-value", "secret-id-value", "fresh-token-value" })
                Assert.DoesNotContain(s, l);
    }

    [Fact]
    public async Task Reads_the_fields_with_the_scoped_token()
    {
        var (src, h, log) = Source(CredsFile("SCOPED_TOKEN=scoped-token-value\nVAULT_ROLE_ID=role\nVAULT_SECRET_ID=secret-id-value\n"), _ => Json(HttpStatusCode.OK, Kv));
        var fields = await src.ReadAsync(CancellationToken.None);
        Assert.NotNull(fields);
        Assert.Equal("AKIAABCDEFGHIJKLMNOP", fields!["VENDOR_ACCESS_KEY_ID"]);
        Assert.False(fields.ContainsKey("N")); // only string fields are taken
        Assert.Equal(["GET /v1/secret/data/idlezero-aws-adapter token=scoped-token-value"], h.Seen);
        AssertNoSecretIn(log.Lines);
    }

    [Fact]
    public async Task Logs_in_again_with_the_approle_when_the_stored_token_is_refused()
    {
        var (src, h, log) = Source(CredsFile("SCOPED_TOKEN=scoped-token-value\nVAULT_ROLE_ID=role\nVAULT_SECRET_ID=secret-id-value\n"), r =>
            r.RequestUri!.AbsolutePath.EndsWith("/login") ? Json(HttpStatusCode.OK, """{"auth":{"client_token":"fresh-token-value"}}""")
            : r.Headers.GetValues("X-Vault-Token").Single() == "fresh-token-value" ? Json(HttpStatusCode.OK, Kv)
            : Json(HttpStatusCode.Forbidden, """{"errors":["permission denied"]}"""));
        var fields = await src.ReadAsync(CancellationToken.None);
        Assert.NotNull(fields);
        Assert.Equal(3, h.Seen.Count);
        AssertNoSecretIn(log.Lines);
    }

    [Theory]
    [InlineData(HttpStatusCode.InternalServerError)]
    [InlineData(HttpStatusCode.NotFound)]
    public async Task Returns_null_when_vault_answers_an_error(HttpStatusCode status)
    {
        var (src, _, log) = Source(CredsFile("SCOPED_TOKEN=scoped-token-value\n"), _ => Json(status, "{}"));
        Assert.Null(await src.ReadAsync(CancellationToken.None));
        AssertNoSecretIn(log.Lines);
    }

    [Fact]
    public async Task Returns_null_when_vault_is_unreachable()
    {
        var (src, _, log) = Source(CredsFile("SCOPED_TOKEN=scoped-token-value\n"), _ => throw new HttpRequestException("connection refused"));
        Assert.Null(await src.ReadAsync(CancellationToken.None));
        Assert.Contains(log.Lines, l => l.Contains("vault-unreachable"));
        AssertNoSecretIn(log.Lines);
    }

    [Fact]
    public async Task Returns_null_when_the_credentials_file_is_missing()
    {
        var (src, h, _) = Source(Path.Combine(_dir, "absent.txt"), _ => Json(HttpStatusCode.OK, Kv));
        Assert.Null(await src.ReadAsync(CancellationToken.None));
        Assert.Empty(h.Seen);
    }

    [Fact]
    public async Task Returns_null_on_a_refused_token_without_approle_credentials()
    {
        var (src, h, _) = Source(CredsFile("SCOPED_TOKEN=scoped-token-value\n"), _ => Json(HttpStatusCode.Forbidden, "{}"));
        Assert.Null(await src.ReadAsync(CancellationToken.None));
        Assert.Single(h.Seen);
    }

    [Theory]
    [InlineData("""{"data":{"data":"nope"}}""")]
    [InlineData("""{"data":"nope"}""")]
    [InlineData("""{"data":[1,2]}""")]
    [InlineData("""[1,2,3]""")]
    [InlineData("\"just a string\"")]
    [InlineData("null")]
    [InlineData("not json at all")]
    public async Task Returns_null_on_an_unexpected_body_shape(string body)
    {
        var (src, _, _) = Source(CredsFile("SCOPED_TOKEN=scoped-token-value\n"), _ => Json(HttpStatusCode.OK, body));
        Assert.Null(await src.ReadAsync(CancellationToken.None));
    }

    [Theory]
    [InlineData("""[1]""")]
    [InlineData("""{"auth":"nope"}""")]
    [InlineData("""{"auth":{"client_token":5}}""")]
    public async Task Returns_null_on_an_unexpected_login_answer(string body)
    {
        var (src, _, _) = Source(CredsFile("SCOPED_TOKEN=scoped-token-value\nVAULT_ROLE_ID=role\nVAULT_SECRET_ID=secret-id-value\n"), r =>
            r.RequestUri!.AbsolutePath.EndsWith("/login") ? Json(HttpStatusCode.OK, body) : Json(HttpStatusCode.Forbidden, "{}"));
        Assert.Null(await src.ReadAsync(CancellationToken.None));
    }

    [Theory]
    [InlineData("AKIAABCDEFGHIJKLMNOP", null, "vendor-key-invalid")]
    [InlineData(null, "wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEYzz", "vendor-key-invalid")]
    [InlineData("not-a-key-id", "wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEYzz", "vendor-key-invalid")]
    [InlineData("AKIAABCDEFGHIJKLMNOP", "short", "vendor-key-invalid")]
    [InlineData("AKIAABCDEFGHIJKLMNOP", "wJalrXUtnFEMIK7MDENG bPxRfiCYEXAMPLEKEYz", "vendor-key-invalid")]
    [InlineData(null, null, "vendor-key-absent")]
    public void A_half_set_or_malformed_vendor_key_is_not_usable(string? id, string? secret, string problem)
    {
        var fields = new Dictionary<string, string> { ["SERVICE_CREDENTIAL"] = "test-service-credential-0123456789abcdef" };
        if (id is not null) fields["VENDOR_ACCESS_KEY_ID"] = id;
        if (secret is not null) fields["VENDOR_SECRET_ACCESS_KEY"] = secret;
        var s = AdapterSecrets.FromFields(fields);
        Assert.Null(s.Vendor);
        Assert.Contains(problem, s.Problems);
        Assert.True(s.ServiceCredentialLoaded);
        AssertNoSecretIn(s.Problems);
    }

    [Fact]
    public void The_vendor_key_never_prints_its_secret()
    {
        var k = VendorKey.From("AKIAABCDEFGHIJKLMNOP", "wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEYzz")!;
        Assert.DoesNotContain("wJalrXUtnFEMIK7MDENG", k.ToString());
        Assert.DoesNotContain("AKIAABCDEFGHIJKLMNOP", k.ToString());
    }

    [Fact]
    public void Parses_the_credentials_file_the_way_vault_init_writes_it()
    {
        var m = VaultSecretSource.ParseCredentialsFile("SCOPED_TOKEN=a=b\r\nVAULT_ROLE_ID=r\n\nnoise\n");
        Assert.Equal("a=b", m["SCOPED_TOKEN"]);
        Assert.Equal("r", m["VAULT_ROLE_ID"]);
        Assert.Equal(2, m.Count);
    }
}
