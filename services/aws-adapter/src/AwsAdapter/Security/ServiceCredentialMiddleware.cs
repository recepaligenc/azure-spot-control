using System.Security.Cryptography;
using System.Text;
using AwsAdapter.Secrets;

namespace AwsAdapter.Security;

/// <summary>
/// Every route except <c>/health</c> requires the service credential the API holds (plan §3.4, decision record sub-choice 6).
/// The adapter holds the vendor identity, so an unauthenticated caller on the Docker network must never reach a route.
/// Fails closed: if the adapter could not load its own credential, every protected route answers 503 and nothing runs.
/// The presented value is never logged.
/// </summary>
public sealed class ServiceCredentialMiddleware(RequestDelegate next, AdapterSecrets secrets)
{
    public const string Header = "x-adapter-credential";

    public async Task InvokeAsync(HttpContext context)
    {
        if (HttpMethods.IsGet(context.Request.Method) && context.Request.Path.Equals("/health", StringComparison.Ordinal))
        {
            await next(context);
            return;
        }

        if (secrets.ServiceCredential is not { } expected)
        {
            await Refuse(context, StatusCodes.Status503ServiceUnavailable, "adapter-unconfigured", "The adapter could not load its service credential");
            return;
        }

        var presented = context.Request.Headers[Header];
        if (presented.Count != 1 || !Matches(presented[0], expected))
        {
            await Refuse(context, StatusCodes.Status401Unauthorized, "unauthenticated", "Missing or invalid service credential");
            return;
        }

        await next(context);
    }

    /// <summary>Constant-time comparison of SHA-256 digests, so neither content nor length leaks through timing.</summary>
    internal static bool Matches(string? presented, byte[] expected)
    {
        if (string.IsNullOrEmpty(presented)) return false;
        var a = SHA256.HashData(Encoding.UTF8.GetBytes(presented));
        var b = SHA256.HashData(expected);
        return CryptographicOperations.FixedTimeEquals(a, b);
    }

    internal static Task Refuse(HttpContext context, int status, string code, string message)
    {
        context.Response.StatusCode = status;
        return context.Response.WriteAsJsonAsync(new { code, message });
    }
}
