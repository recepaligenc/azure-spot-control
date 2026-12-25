using AwsAdapter.Aws;
using AwsAdapter.Secrets;
using AwsAdapter.Security;

namespace AwsAdapter;

/// <summary>The adapter's routes: health, vendor, slice 1 reads, slice 2 control, slice 3 cost. Every AWS route goes through the identity chain.</summary>
public static class AdapterRoutes
{
    public static void Map(WebApplication app)
    {
        // Unauthenticated, reveals nothing but whether the adapter's own secrets loaded. A degraded adapter refuses every
        // protected route, so it answers 503 here too: the container must not report healthy while it cannot serve.
        app.MapGet("/health", (AdapterSecrets s) => s.ServiceCredentialLoaded
            ? Results.Json(new { status = "ok" })
            : Results.Json(new { status = "degraded" }, statusCode: StatusCodes.Status503ServiceUnavailable));

        // Identity-dependent: answers whether the vendor key is present. Every later AWS route goes through RequireVendor.
        app.MapGet("/v1/vendor", (HttpContext ctx, AdapterSecrets s) =>
            RequireVendor(s) ?? Results.Json(new { vendor = "configured" }));

        // The name generations this build can check; the API asks before it makes a connection with one. A fact about the
        // build, so it needs the service credential but no vendor key: an installation may use AWS without this adapter's key.
        app.MapGet("/v1/names", () => Results.Json(new { namesTables = OwnershipNames.Generations }));

        // Slice 1 reads (plan §4). The API decides who may read which connection; the adapter re-checks the binding's shape.
        app.MapPost("/v1/read/inventory", (InventoryRequest r, ReadService read, CancellationToken ct) =>
            Run(() => read.Inventory(r.Binding, r.CheckTrust, ct)));
        app.MapPost("/v1/read/vm", (VmRequest r, ReadService read, CancellationToken ct) =>
            Run(() => read.Vm(r.Binding, r.ResourceId, r.SessionPolicy, ct)));

        // Slice 2 (plan §3): power and schedule-intent writes as prepare → (API fence) → dispatch. Prepare and verify refuse
        // with the TypeScript codes. Dispatch answers 200 with one of the §3 outcomes for every request body it can read,
        // including one it refuses for its shape (not-sent). Only a missing or wrong service credential (401) or an unreadable
        // body (400 from model binding) is non-200, and the API treats every non-200 or unreadable answer as outcome-unknown.
        app.MapPost("/v1/control/power/verify", (TargetRequest r, ControlService c, CancellationToken ct) =>
            Run(() => c.VerifyPower(r.Binding, r.Nonce, r.ResourceId, ct)));
        app.MapPost("/v1/control/power/prepare", (PowerRequest r, ControlService c, CancellationToken ct) =>
            Run(() => c.PreparePower(r.Binding, r.Nonce, r.ResourceId, r.Action, r.IntentGuard, r.Dispatch, r.Generation, ct)));
        app.MapPost("/v1/control/power/dispatch", (PowerRequest r, ControlService c, CancellationToken ct) =>
            Run(() => c.DispatchPower(r.Binding, r.Nonce, r.ResourceId, r.Action, r.IntentGuard, r.Dispatch, r.Generation, r.Token!, ct)));
        app.MapPost("/v1/control/schedule/verify", (TargetRequest r, ControlService c, CancellationToken ct) =>
            Run(() => c.VerifySchedule(r.Binding, r.Nonce, r.ResourceId, ct)));
        app.MapPost("/v1/control/schedule/observe", (TargetRequest r, ControlService c, CancellationToken ct) =>
            Run(() => c.ObserveSchedule(r.Binding, r.Nonce, r.ResourceId, ct)));
        app.MapPost("/v1/control/schedule/prepare", (IntentRequest r, ControlService c, CancellationToken ct) =>
            Run(() => c.PrepareIntent(r.Binding, r.Nonce, r.ResourceId, r.Patch, r.Dispatch, r.Generation, ct)));
        app.MapPost("/v1/control/schedule/dispatch", (IntentRequest r, ControlService c, CancellationToken ct) =>
            Run(() => c.DispatchIntent(r.Binding, r.Nonce, r.ResourceId, r.Patch, r.Dispatch, r.Generation, r.Token!, ct)));

        // Slice 3 (plan §3, §5 "Cost"): the billing trust check (no billed query) and the paid Cost Explorer query as
        // prepare (no billed query) → (API fence) → dispatch (at most one billed request per dispatch identity). Dispatch
        // answers 200 for every body it can read, as in slice 2.
        app.MapPost("/v1/cost/trust/verify", (TrustRequest r, CostService c, CancellationToken ct) =>
            Run(() => c.VerifyTrust(r.Binding, r.Nonce, ct)));
        app.MapPost("/v1/cost/query/prepare", (CostRequest r, CostService c, CancellationToken ct) =>
            Run(() => c.Prepare(r.Binding, r.Nonce, r.Window, r.Dispatch, r.Generation, ct)));
        app.MapPost("/v1/cost/query/dispatch", (CostRequest r, CostService c, CancellationToken ct) =>
            Run(() => c.Dispatch(r.Binding, r.Nonce, r.Window, r.Dispatch, r.Generation, r.Token!, ct)));
    }

    public sealed record TargetRequest(CustomerBinding Binding, string Nonce, string ResourceId);
    public sealed record PowerRequest(CustomerBinding Binding, string Nonce, string ResourceId, string Action, bool IntentGuard, DispatchIdentity Dispatch, string? Generation, string? Token);
    public sealed record IntentRequest(CustomerBinding Binding, string Nonce, string ResourceId, Dictionary<string, string> Patch, DispatchIdentity Dispatch, string? Generation, string? Token);

    public sealed record TrustRequest(CustomerBinding Binding, string Nonce);
    public sealed record CostRequest(CustomerBinding Binding, string Nonce, CostWindow Window, DispatchIdentity Dispatch, string? Generation, string? Token);

    public sealed record InventoryRequest(CustomerBinding Binding, bool CheckTrust);
    public sealed record VmRequest(CustomerBinding Binding, string ResourceId, string? SessionPolicy);

    /// <summary>Maps an AdapterException to its status and stable code; anything else is a generic 500 with no detail.</summary>
    private static async Task<IResult> Run<T>(Func<Task<T>> work)
    {
        try { return Results.Json(await work()); }
        catch (AdapterException e) { return Results.Json(new { code = e.Code, message = e.Message }, statusCode: e.Status); }
    }

    /// <summary>
    /// The only way a route obtains the vendor identity. Null means "configured, go on"; otherwise the refusal to return.
    /// The vendor key comes from Vault only (AdapterSecrets) — environment variables, AWS profiles, container credential
    /// endpoints and instance metadata are never consulted.
    /// </summary>
    public static IResult? RequireVendor(AdapterSecrets s) =>
        s.Vendor is null
            ? Results.Json(new { code = "vendor-unconfigured", message = "AWS vendor identity is not configured" }, statusCode: StatusCodes.Status503ServiceUnavailable)
            : null;
}

/// <summary>The container health probe: GET http://127.0.0.1:8080/health, exit 0 on 200.</summary>
public static class HealthProbe
{
    public static async Task<int> RunAsync()
    {
        try
        {
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };
            using var res = await http.GetAsync("http://127.0.0.1:8080/health");
            return res.IsSuccessStatusCode ? 0 : 1;
        }
        catch (Exception) { return 1; }
    }
}
