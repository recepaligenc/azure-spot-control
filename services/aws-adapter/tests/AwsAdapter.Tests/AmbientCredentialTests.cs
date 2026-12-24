using System.Net;
using System.Text.RegularExpressions;
using Xunit;

namespace AwsAdapter.Tests;

/// <summary>
/// Plan §5 A3 and slice 0: the adapter never takes an AWS identity from its surroundings (decision record sub-choice 5;
/// closes SEC-P2-009 for AWS). Two checks of different strength, named separately because they are not equal:
/// (1) a runtime check — with every ambient source set, the adapter still reports the vendor as unconfigured;
/// (2) a source scan — a cheap first line that an unusual spelling can defeat; it is not an invariant.
/// </summary>
[Collection("process-environment")]
public class AmbientCredentialTests
{
    private static readonly string[] AmbientVariables =
    [
        "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_DEFAULT_PROFILE",
        "AWS_SHARED_CREDENTIALS_FILE", "AWS_CONFIG_FILE", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_ROLE_ARN",
        "AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "AWS_CONTAINER_AUTHORIZATION_TOKEN",
        "VENDOR_ACCESS_KEY_ID", "VENDOR_SECRET_ACCESS_KEY",
    ];

    /// <summary>
    /// Every ambient source is made real: a populated credentials/config file, environment keys, and a local container
    /// credential endpoint that counts every request it receives. The adapter must still report the vendor as unconfigured,
    /// and the endpoint must see zero requests. Honest limit: slice 0 has no AWS SDK, so nothing here could have used those
    /// sources; this test is the baseline that slice 1, which adds the SDK, must keep passing.
    /// </summary>
    [Fact]
    public async Task Ignores_every_ambient_credential_source()
    {
        var dir = Directory.CreateTempSubdirectory("aws-ambient").FullName;
        var creds = Path.Combine(dir, "credentials");
        File.WriteAllText(creds, "[default]\naws_access_key_id = AKIAZZZZZZZZZZZZZZZZ\naws_secret_access_key = ambientambientambientambientambient000\n");
        var config = Path.Combine(dir, "config");
        File.WriteAllText(config, "[default]\nregion = eu-west-1\ncredential_process = /bin/false\n");

        var port = FreePort();
        using var endpoint = new System.Net.HttpListener();
        endpoint.Prefixes.Add($"http://127.0.0.1:{port}/");
        endpoint.Start();
        var hits = 0;
        var serving = Task.Run(async () =>
        {
            while (endpoint.IsListening)
            {
                try
                {
                    var ctx = await endpoint.GetContextAsync();
                    Interlocked.Increment(ref hits);
                    var body = System.Text.Encoding.UTF8.GetBytes("""{"AccessKeyId":"ASIAZZZZZZZZZZZZZZZZ","SecretAccessKey":"x","Token":"t","Expiration":"2099-01-01T00:00:00Z"}""");
                    ctx.Response.OutputStream.Write(body);
                    ctx.Response.Close();
                }
                catch (Exception) { return; }
            }
        });

        var set = new Dictionary<string, string>
        {
            ["AWS_ACCESS_KEY_ID"] = "AKIAZZZZZZZZZZZZZZZZ", ["AWS_SECRET_ACCESS_KEY"] = "ambientambientambientambientambient000",
            ["AWS_SESSION_TOKEN"] = "ambient-session", ["AWS_PROFILE"] = "default", ["AWS_DEFAULT_PROFILE"] = "default",
            ["AWS_SHARED_CREDENTIALS_FILE"] = creds, ["AWS_CONFIG_FILE"] = config,
            ["AWS_CONTAINER_CREDENTIALS_FULL_URI"] = $"http://127.0.0.1:{port}/creds",
            ["AWS_CONTAINER_AUTHORIZATION_TOKEN"] = "ambient-token",
            ["VENDOR_ACCESS_KEY_ID"] = "AKIAZZZZZZZZZZZZZZZZ", ["VENDOR_SECRET_ACCESS_KEY"] = "ambientambientambientambientambient000",
        };
        // The counter must be able to see a request, or "zero hits" proves nothing: probe it once, then take the baseline.
        using (var probe = new HttpClient()) await probe.GetAsync($"http://127.0.0.1:{port}/creds");
        Assert.Equal(1, Volatile.Read(ref hits));
        Interlocked.Exchange(ref hits, 0);

        var saved = AmbientVariables.Concat(set.Keys).Distinct().ToDictionary(v => v, Environment.GetEnvironmentVariable);
        try
        {
            foreach (var (k, v) in set) Environment.SetEnvironmentVariable(k, v);
            using var f = Adapter.With(Adapter.Fields(vendor: false));
            var client = f.CreateClient();
            var res = await client.SendAsync(Adapter.Get("/v1/vendor", Adapter.Credential));
            Assert.Equal(HttpStatusCode.ServiceUnavailable, res.StatusCode);
            Assert.Equal("vendor-unconfigured", await Adapter.Code(res));
            Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/health")).StatusCode);
            await Task.Delay(200);
            Assert.Equal(0, Volatile.Read(ref hits));
        }
        finally
        {
            foreach (var (k, v) in saved) Environment.SetEnvironmentVariable(k, v);
            endpoint.Stop();
            await serving;
            Directory.Delete(dir, recursive: true);
        }
    }

    private static int FreePort()
    {
        var l = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        l.Start();
        var port = ((IPEndPoint)l.LocalEndpoint).Port;
        l.Stop();
        return port;
    }

    // ---- the source scan ----

    /// <summary>
    /// Spellings that reach an AWS identity without an explicit credential: the SDK's default chains and ambient providers,
    /// any read of an AWS_* environment variable, and an AWS client built with no credentials argument (its first argument
    /// is a region, a config, or nothing).
    /// </summary>
    internal static readonly Regex[] Forbidden =
    [
        new(@"\bFallbackCredentialsFactory\b"),
        new(@"\bDefaultAWSCredentialsIdentityResolver\b"),
        new(@"\bDefaultInstanceProfileAWSCredentials\b|\bInstanceProfileAWSCredentials\b"),
        new(@"\bEnvironmentVariablesAWSCredentials\b|\bEnvironmentAWSCredentials\b"),
        new(@"\bStoredProfileAWSCredentials\b|\bCredentialProfileStoreChain\b|\bSharedCredentialsFile\b|\bNetSDKCredentialsFile\b"),
        new(@"\bECSTaskCredentials\b|\bGenericContainerCredentials\b"),
        new(@"\bAssumeRoleWithWebIdentityCredentials\b|\bSSOAWSCredentials\b"),
        new(@"GetEnvironmentVariable\(\s*""AWS_"),
        new(@"Configuration\[\s*""AWS_"),
        new(@"new\s+Amazon\w+Client\s*\(\s*(\)|RegionEndpoint\b|new\s+Amazon\w+Config\b|config\b)"),
    ];

    internal static IEnumerable<string> Violations(string source) =>
        Forbidden.Where(r => r.IsMatch(source)).Select(r => r.ToString());

    private static string SourceRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "src", "AwsAdapter"))) dir = dir.Parent;
        Assert.NotNull(dir);
        return Path.Combine(dir!.FullName, "src", "AwsAdapter");
    }

    [Fact]
    public void Production_sources_use_no_ambient_credential_spelling()
    {
        var files = Directory.EnumerateFiles(SourceRoot(), "*.cs", SearchOption.AllDirectories)
            .Where(p => !p.Contains($"{Path.DirectorySeparatorChar}obj{Path.DirectorySeparatorChar}") && !p.Contains($"{Path.DirectorySeparatorChar}bin{Path.DirectorySeparatorChar}"))
            .ToList();
        Assert.NotEmpty(files);
        var found = files.SelectMany(f => Violations(File.ReadAllText(f)).Select(v => $"{Path.GetFileName(f)}: {v}")).ToList();
        Assert.True(found.Count == 0, "Ambient AWS credential use found:\n" + string.Join("\n", found));
    }

    /// <summary>The scan's own counter-examples: each mutation must be caught, each explicit form must pass.</summary>
    [Theory]
    [InlineData("var c = FallbackCredentialsFactory.GetCredentials();")]
    [InlineData("var c = new InstanceProfileAWSCredentials();")]
    [InlineData("var c = new EnvironmentVariablesAWSCredentials();")]
    [InlineData("new CredentialProfileStoreChain().TryGetAWSCredentials(\"default\", out var c);")]
    [InlineData("var c = new ECSTaskCredentials();")]
    [InlineData("var c = new AssumeRoleWithWebIdentityCredentials(a, b, c);")]
    [InlineData("var id = Environment.GetEnvironmentVariable(\"AWS_ACCESS_KEY_ID\");")]
    [InlineData("var id = builder.Configuration[\"AWS_PROFILE\"];")]
    [InlineData("using var ec2 = new AmazonEC2Client();")]
    [InlineData("using var ec2 = new AmazonEC2Client(RegionEndpoint.EUWest1);")]
    [InlineData("using var sts = new AmazonSecurityTokenServiceClient(new AmazonSecurityTokenServiceConfig { RegionEndpoint = r });")]
    [InlineData("using var ce = new AmazonCostExplorerClient( config );")]
    public void The_scan_catches_each_ambient_spelling(string mutation) =>
        Assert.NotEmpty(Violations(mutation));

    [Theory]
    [InlineData("using var ec2 = new AmazonEC2Client(credentials, RegionEndpoint.EUWest1);")]
    [InlineData("using var sts = new AmazonSecurityTokenServiceClient(new BasicAWSCredentials(key.Id, key.Secret), cfg);")]
    [InlineData("var region = Environment.GetEnvironmentVariable(\"VAULT_ADDR\");")]
    public void The_scan_passes_explicit_credentials(string allowed) =>
        Assert.Empty(Violations(allowed));
}

[CollectionDefinition("process-environment", DisableParallelization = true)]
public class ProcessEnvironmentCollection;
