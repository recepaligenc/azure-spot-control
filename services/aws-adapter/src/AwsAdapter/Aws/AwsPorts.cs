using Amazon;
using Amazon.CostExplorer;
using Amazon.CostExplorer.Model;
using Amazon.EC2;
using Amazon.EC2.Model;
using Amazon.Runtime;
using Amazon.SecurityToken;
using Amazon.SecurityToken.Model;

namespace AwsAdapter.Aws;

/// <summary>The STS calls the adapter makes. Narrow on purpose, so tests can fake AWS without a mocking library.</summary>
public interface IStsPort : IDisposable
{
    Task<GetCallerIdentityResponse> GetCallerIdentityAsync(CancellationToken ct);
    Task<AssumeRoleResponse> AssumeRoleAsync(AssumeRoleRequest request, CancellationToken ct);
}

/// <summary>The EC2 read calls of slice 1.</summary>
public interface IEc2Port : IDisposable
{
    Task<DescribeInstancesResponse> DescribeInstancesAsync(DescribeInstancesRequest request, CancellationToken ct);
    Task<DescribeInstanceTypesResponse> DescribeInstanceTypesAsync(DescribeInstanceTypesRequest request, CancellationToken ct);
    Task<DescribeInstanceAttributeResponse> DescribeInstanceAttributeAsync(DescribeInstanceAttributeRequest request, CancellationToken ct);
    Task<DescribeSpotInstanceRequestsResponse> DescribeSpotInstanceRequestsAsync(DescribeSpotInstanceRequestsRequest request, CancellationToken ct);
    // slice 2: the only writes the adapter makes (and their DryRun permission checks)
    Task<StartInstancesResponse> StartInstancesAsync(StartInstancesRequest request, CancellationToken ct);
    Task<StopInstancesResponse> StopInstancesAsync(StopInstancesRequest request, CancellationToken ct);
    Task<CreateTagsResponse> CreateTagsAsync(CreateTagsRequest request, CancellationToken ct);
}

/// <summary>The one billed call of slice 3: Cost Explorer GetCostAndUsage (about USD 0.01 per request).</summary>
public interface ICostPort : IDisposable
{
    Task<GetCostAndUsageResponse> GetCostAndUsageAsync(GetCostAndUsageRequest request, CancellationToken ct);
}

/// <summary>
/// Builds the Cost Explorer client of one paid dispatch. Separate from <see cref="IAwsClients"/> so nothing but the cost
/// service can obtain it; it takes the credentials explicitly, like every other client.
/// </summary>
public interface ICostClients
{
    /// <summary>No automatic retry: one dispatch is at most one billed request on the wire (plan §3.1, §5 "Cost").</summary>
    ICostPort CostNoRetry(AWSCredentials credentials);
}

/// <summary>
/// Builds AWS clients. Every method takes the credentials explicitly: there is no way to obtain a client that would fall
/// back to the SDK's default credential chain (decision record sub-choice 5).
/// </summary>
public interface IAwsClients
{
    IStsPort Sts(AWSCredentials credentials, string region);
    IEc2Port Ec2(AWSCredentials credentials, string region);
    /// <summary>A client for one dispatch: no automatic retry, so a write is attempted at most once (the API owns recovery).</summary>
    IEc2Port Ec2NoRetry(AWSCredentials credentials, string region);
}

/// <summary>The real AWS SDK V4 clients. Reads retry once (the TypeScript code used maxAttempts 2).</summary>
public sealed class SdkAwsClients : IAwsClients, ICostClients
{
    public IStsPort Sts(AWSCredentials credentials, string region) =>
        new SdkSts(new AmazonSecurityTokenServiceClient(credentials, new AmazonSecurityTokenServiceConfig { RegionEndpoint = RegionEndpoint.GetBySystemName(region), MaxErrorRetry = 1 }));

    public IEc2Port Ec2(AWSCredentials credentials, string region) =>
        new SdkEc2(new AmazonEC2Client(credentials, new AmazonEC2Config { RegionEndpoint = RegionEndpoint.GetBySystemName(region), MaxErrorRetry = 1 }));

    public IEc2Port Ec2NoRetry(AWSCredentials credentials, string region) => new SdkEc2(new AmazonEC2Client(credentials, NoRetryEc2Config(region)));

    /// <summary>The write client's configuration: no retry, so one dispatch is at most one request on the wire (plan §3.1). A test
    /// drives a real AmazonEC2Client with exactly this configuration against a local stub and counts the requests.</summary>
    public static AmazonEC2Config NoRetryEc2Config(string region) => new() { RegionEndpoint = RegionEndpoint.GetBySystemName(region), MaxErrorRetry = 0 };

    public ICostPort CostNoRetry(AWSCredentials credentials) => new SdkCost(new AmazonCostExplorerClient(credentials, NoRetryCostConfig()));

    /// <summary>Cost Explorer's endpoint is us-east-1 for every account (aws-cost-sdk.ts: region 'us-east-1', maxAttempts 1). A
    /// test drives a real AmazonCostExplorerClient with exactly this configuration against a local stub and counts the requests.</summary>
    public static AmazonCostExplorerConfig NoRetryCostConfig() => new() { RegionEndpoint = RegionEndpoint.USEast1, MaxErrorRetry = 0 };

    private sealed class SdkCost(AmazonCostExplorerClient c) : ICostPort
    {
        public Task<GetCostAndUsageResponse> GetCostAndUsageAsync(GetCostAndUsageRequest r, CancellationToken ct) => c.GetCostAndUsageAsync(r, ct);
        public void Dispose() => c.Dispose();
    }

    private sealed class SdkSts(AmazonSecurityTokenServiceClient c) : IStsPort
    {
        public Task<GetCallerIdentityResponse> GetCallerIdentityAsync(CancellationToken ct) => c.GetCallerIdentityAsync(new GetCallerIdentityRequest(), ct);
        public Task<AssumeRoleResponse> AssumeRoleAsync(AssumeRoleRequest request, CancellationToken ct) => c.AssumeRoleAsync(request, ct);
        public void Dispose() => c.Dispose();
    }

    private sealed class SdkEc2(AmazonEC2Client c) : IEc2Port
    {
        public Task<DescribeInstancesResponse> DescribeInstancesAsync(DescribeInstancesRequest r, CancellationToken ct) => c.DescribeInstancesAsync(r, ct);
        public Task<DescribeInstanceTypesResponse> DescribeInstanceTypesAsync(DescribeInstanceTypesRequest r, CancellationToken ct) => c.DescribeInstanceTypesAsync(r, ct);
        public Task<DescribeInstanceAttributeResponse> DescribeInstanceAttributeAsync(DescribeInstanceAttributeRequest r, CancellationToken ct) => c.DescribeInstanceAttributeAsync(r, ct);
        public Task<DescribeSpotInstanceRequestsResponse> DescribeSpotInstanceRequestsAsync(DescribeSpotInstanceRequestsRequest r, CancellationToken ct) => c.DescribeSpotInstanceRequestsAsync(r, ct);
        public Task<StartInstancesResponse> StartInstancesAsync(StartInstancesRequest r, CancellationToken ct) => c.StartInstancesAsync(r, ct);
        public Task<StopInstancesResponse> StopInstancesAsync(StopInstancesRequest r, CancellationToken ct) => c.StopInstancesAsync(r, ct);
        public Task<CreateTagsResponse> CreateTagsAsync(CreateTagsRequest r, CancellationToken ct) => c.CreateTagsAsync(r, ct);
        public void Dispose() => c.Dispose();
    }
}
