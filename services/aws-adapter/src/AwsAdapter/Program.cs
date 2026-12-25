using AwsAdapter;
using AwsAdapter.Aws;
using AwsAdapter.Secrets;
using AwsAdapter.Security;

// `--healthcheck`: the container's health probe (the runtime image has no curl). Exit 0 only on HTTP 200 from /health.
if (args.Contains("--healthcheck")) return await HealthProbe.RunAsync();

var builder = WebApplication.CreateBuilder(args);
builder.Services.AddHttpClient("vault", c => c.Timeout = TimeSpan.FromSeconds(10));
builder.Services.AddSingleton<ISecretSource>(sp => new VaultSecretSource(
    sp.GetRequiredService<IHttpClientFactory>().CreateClient("vault"),
    builder.Configuration["VAULT_ADDR"] ?? "http://vault:8200",
    builder.Configuration["VAULT_CREDENTIALS_FILE"] ?? "/vault-aws-adapter/idlezero-aws-adapter-token.txt",
    builder.Configuration["VAULT_SECRET_PATH"] ?? "secret/data/idlezero-aws-adapter",
    sp.GetRequiredService<ILogger<VaultSecretSource>>()));
// Secrets are read once at start (plan §3.4). A failure leaves the adapter running in a refusing state, never open.
builder.Services.AddSingleton(sp =>
{
    var log = sp.GetRequiredService<ILoggerFactory>().CreateLogger("AwsAdapter.Secrets");
    IReadOnlyDictionary<string, string>? fields;
    try { fields = sp.GetRequiredService<ISecretSource>().ReadAsync(CancellationToken.None).GetAwaiter().GetResult(); }
    catch (Exception e)
    {
        // Any unexpected failure leaves the adapter up and refusing (health 503, protected routes 503), never crashed or open.
        log.LogError("secret-load-failed {Kind}", e.GetType().Name);
        fields = null;
    }
    var secrets = AdapterSecrets.FromFields(fields);
    foreach (var p in secrets.Problems) log.LogWarning("secret-load {Problem}", p);
    return secrets;
});

builder.Services.AddSingleton<AwsAdapter.Aws.SdkAwsClients>();
builder.Services.AddSingleton<IAwsClients>(sp => sp.GetRequiredService<AwsAdapter.Aws.SdkAwsClients>());
builder.Services.AddSingleton<ICostClients>(sp => sp.GetRequiredService<AwsAdapter.Aws.SdkAwsClients>());
builder.Services.AddSingleton<AwsAdapter.Aws.IdentityChain>();
builder.Services.AddSingleton<AwsAdapter.Aws.ReadService>();
builder.Services.AddSingleton(TimeProvider.System);
// Exactly one replica: the dispatch identities live in this process (plan §3.1).
builder.Services.AddSingleton(sp => new AwsAdapter.Aws.DispatchMemory(log: sp.GetRequiredService<ILogger<AwsAdapter.Aws.DispatchMemory>>()));
builder.Services.AddSingleton<AwsAdapter.Aws.ControlService>();
builder.Services.AddSingleton<AwsAdapter.Aws.CostService>();
// Requests carry a binding and an optional session policy; nothing legitimate is near this size.
builder.WebHost.ConfigureKestrel(k => k.Limits.MaxRequestBodySize = 64 * 1024);

var app = builder.Build();
// A malformed body or an unexpected failure answers a generic error with no detail (bodies are never logged).
// A body that cannot be read (bad JSON, too large) is the caller's error and keeps its 4xx status; anything else is a 500.
app.UseExceptionHandler(e => e.Run(ctx =>
{
    var error = ctx.Features.Get<Microsoft.AspNetCore.Diagnostics.IExceptionHandlerFeature>()?.Error;
    var status = error is BadHttpRequestException bad ? bad.StatusCode : StatusCodes.Status500InternalServerError;
    return AwsAdapter.Security.ServiceCredentialMiddleware.Refuse(ctx, status, status < 500 ? "bad-request" : "adapter-error", "The adapter could not process this request");
}));
_ = app.Services.GetRequiredService<AdapterSecrets>(); // load at start, not on the first request

app.UseMiddleware<ServiceCredentialMiddleware>();
AdapterRoutes.Map(app);
app.Run();
return 0;

public partial class Program;
