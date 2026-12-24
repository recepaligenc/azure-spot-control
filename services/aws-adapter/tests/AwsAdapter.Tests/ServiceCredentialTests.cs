using System.Net;
using System.Net.Http.Json;
using AwsAdapter.Secrets;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace AwsAdapter.Tests;

internal sealed class FakeSecretSource(IReadOnlyDictionary<string, string>? fields) : ISecretSource
{
    public int Reads;
    public Task<IReadOnlyDictionary<string, string>?> ReadAsync(CancellationToken ct) { Interlocked.Increment(ref Reads); return Task.FromResult(fields); }
}

internal static class Adapter
{
    public const string Credential = "test-service-credential-0123456789abcdef";
    public const string KeyId = "AKIAABCDEFGHIJKLMNOP";
    public const string KeySecret = "wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEYzz";

    public static Dictionary<string, string> Fields(bool vendor) => vendor
        ? new() { ["SERVICE_CREDENTIAL"] = Credential, ["VENDOR_ACCESS_KEY_ID"] = KeyId, ["VENDOR_SECRET_ACCESS_KEY"] = KeySecret }
        : new() { ["SERVICE_CREDENTIAL"] = Credential };

    public static WebApplicationFactory<Program> With(IReadOnlyDictionary<string, string>? fields) =>
        new WebApplicationFactory<Program>().WithWebHostBuilder(b => b.ConfigureTestServices(s =>
        {
            s.AddSingleton<ISecretSource>(new FakeSecretSource(fields));
        }));

    public static HttpRequestMessage Get(string path, params string[] credentials)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, path);
        foreach (var c in credentials) req.Headers.TryAddWithoutValidation("x-adapter-credential", c);
        return req;
    }

    public static async Task<string?> Code(HttpResponseMessage res) =>
        (await res.Content.ReadFromJsonAsync<Dictionary<string, string>>())?.GetValueOrDefault("code");
}

/// <summary>Plan §5 A2 and slice 0: the service credential guards every route but /health; the adapter fails closed.</summary>
public class ServiceCredentialTests
{
    [Fact]
    public async Task Health_answers_ok_without_a_credential()
    {
        using var f = Adapter.With(Adapter.Fields(vendor: false));
        var res = await f.CreateClient().GetAsync("/health");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Equal("ok", (await res.Content.ReadFromJsonAsync<Dictionary<string, string>>())!["status"]);
    }

    [Fact]
    public async Task Health_says_degraded_when_the_adapter_could_not_load_its_secrets()
    {
        using var f = Adapter.With(null);
        var res = await f.CreateClient().GetAsync("/health");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, res.StatusCode);
        Assert.Equal("degraded", (await res.Content.ReadFromJsonAsync<Dictionary<string, string>>())!["status"]);
    }

    private sealed class ThrowingSecretSource : ISecretSource
    {
        public Task<IReadOnlyDictionary<string, string>?> ReadAsync(CancellationToken ct) => throw new InvalidOperationException("boom");
    }

    [Fact]
    public async Task Stays_up_and_refusing_when_the_secret_source_throws()
    {
        using var f = new WebApplicationFactory<Program>().WithWebHostBuilder(b => b.ConfigureTestServices(s => s.AddSingleton<ISecretSource>(new ThrowingSecretSource())));
        var client = f.CreateClient();
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await client.GetAsync("/health")).StatusCode);
        var res = await client.SendAsync(Adapter.Get("/v1/vendor", Adapter.Credential));
        Assert.Equal(HttpStatusCode.ServiceUnavailable, res.StatusCode);
        Assert.Equal("adapter-unconfigured", await Adapter.Code(res));
    }

    [Fact]
    public async Task Returns_401_when_the_credential_is_missing()
    {
        using var f = Adapter.With(Adapter.Fields(vendor: true));
        var res = await f.CreateClient().SendAsync(Adapter.Get("/v1/vendor"));
        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
        Assert.Equal("unauthenticated", await Adapter.Code(res));
    }

    [Theory]
    [InlineData("wrong")]
    [InlineData("test-service-credential-0123456789abcdeX")]
    [InlineData("test-service-credential-0123456789abcdef ")]
    [InlineData("TEST-SERVICE-CREDENTIAL-0123456789ABCDEF")]
    public async Task Returns_401_when_the_credential_is_wrong(string presented)
    {
        using var f = Adapter.With(Adapter.Fields(vendor: true));
        var res = await f.CreateClient().SendAsync(Adapter.Get("/v1/vendor", presented));
        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
    }

    [Fact]
    public async Task Returns_401_when_the_credential_header_is_sent_twice()
    {
        using var f = Adapter.With(Adapter.Fields(vendor: true));
        var res = await f.CreateClient().SendAsync(Adapter.Get("/v1/vendor", Adapter.Credential, Adapter.Credential));
        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
    }

    [Fact]
    public async Task Returns_401_on_an_unknown_route_without_a_credential_so_routes_cannot_be_probed()
    {
        using var f = Adapter.With(Adapter.Fields(vendor: true));
        var res = await f.CreateClient().SendAsync(Adapter.Get("/v1/does-not-exist"));
        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
    }

    [Fact]
    public async Task Post_to_health_is_not_an_unauthenticated_door()
    {
        using var f = Adapter.With(Adapter.Fields(vendor: true));
        var res = await f.CreateClient().PostAsync("/health", null);
        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
    }

    [Fact]
    public async Task Refuses_every_protected_route_with_503_when_the_secrets_could_not_be_loaded()
    {
        using var f = Adapter.With(null);
        var res = await f.CreateClient().SendAsync(Adapter.Get("/v1/vendor", Adapter.Credential));
        Assert.Equal(HttpStatusCode.ServiceUnavailable, res.StatusCode);
        Assert.Equal("adapter-unconfigured", await Adapter.Code(res));
    }

    [Theory]
    [InlineData("too-short")]
    [InlineData("contains whitespace but is long enough 0123456789")]
    [InlineData("")]
    public async Task Treats_a_weak_or_malformed_service_credential_as_not_loaded(string stored)
    {
        using var f = Adapter.With(new Dictionary<string, string> { ["SERVICE_CREDENTIAL"] = stored });
        var res = await f.CreateClient().SendAsync(Adapter.Get("/v1/vendor", stored));
        Assert.Equal(HttpStatusCode.ServiceUnavailable, res.StatusCode);
        Assert.Equal("adapter-unconfigured", await Adapter.Code(res));
    }

    [Fact]
    public async Task Answers_503_vendor_unconfigured_with_a_valid_credential_and_no_vendor_key()
    {
        using var f = Adapter.With(Adapter.Fields(vendor: false));
        var res = await f.CreateClient().SendAsync(Adapter.Get("/v1/vendor", Adapter.Credential));
        Assert.Equal(HttpStatusCode.ServiceUnavailable, res.StatusCode);
        Assert.Equal("vendor-unconfigured", await Adapter.Code(res));
    }

    [Fact]
    public async Task Answers_configured_with_a_valid_credential_and_a_vendor_key()
    {
        using var f = Adapter.With(Adapter.Fields(vendor: true));
        var res = await f.CreateClient().SendAsync(Adapter.Get("/v1/vendor", Adapter.Credential));
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var body = await res.Content.ReadAsStringAsync();
        Assert.Contains("\"configured\"", body);
        Assert.DoesNotContain(Adapter.KeyId, body);
        Assert.DoesNotContain(Adapter.KeySecret, body);
    }

    [Fact]
    public async Task Reads_the_secrets_once_at_start_not_per_request()
    {
        var source = new FakeSecretSource(Adapter.Fields(vendor: true));
        using var f = new WebApplicationFactory<Program>().WithWebHostBuilder(b => b.ConfigureTestServices(s => s.AddSingleton<ISecretSource>(source)));
        var client = f.CreateClient();
        for (var i = 0; i < 3; i++) await client.SendAsync(Adapter.Get("/v1/vendor", Adapter.Credential));
        Assert.Equal(1, source.Reads);
    }
}
