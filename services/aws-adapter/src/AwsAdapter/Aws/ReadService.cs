using System.Text.RegularExpressions;
using Amazon.EC2.Model;
using Amazon.Runtime;

namespace AwsAdapter.Aws;

public sealed record InventoryResource(string Id, string Name, string Location, string State, bool Spot);
public sealed record InventoryError(string Scope, string Code);
public sealed record InventoryResult(List<InventoryResource> Resources, bool Complete, List<InventoryError> Errors, string AsOf);

/// <summary>The raw instance facts the API turns into CloudVmDetailsV1 with its shared awsVmDetails (that rule stays in Node).</summary>
public sealed record VmInstanceFacts(string InstanceId, string? Name, string? State, string? InstanceType, string? InstanceLifecycle, string? RootDeviceType);
public sealed record VmPowerFacts(string SpotRequestType, string SpotRequestState, string StopProtection);
/// <summary>
/// LocalStorage: "present" | "absent" | null (not observed). PowerFacts: null unless the box is spot with an EBS root, as
/// in aws-live-sdk.ts:119-163. Both are optional observations, never a power decision.
/// </summary>
public sealed record VmReadResult(string Region, VmInstanceFacts Instance, string? LocalStorage, VmPowerFacts? PowerFacts);

/// <summary>Port of aws-live-sdk.ts inventory() and vm() — the read half of slice 1.</summary>
public sealed class ReadService(IdentityChain identity, IAwsClients clients)
{
    private static readonly Regex InstanceIdPattern = new("^i-[0-9a-f]+$", RegexOptions.CultureInvariant);
    private static readonly Regex Target = new(@"^arn:aws:ec2:([a-z0-9-]+):([0-9]{12}):instance\/(i-[0-9a-f]{1,32})$", RegexOptions.CultureInvariant);
    private static readonly Regex SpotRequestId = new("^sir-[a-z0-9]{1,64}$", RegexOptions.CultureInvariant);
    private static readonly string[] RequestStates = ["open", "active", "disabled", "cancelled", "closed", "failed"];

    public Task<InventoryResult> Inventory(CustomerBinding b, bool checkTrust, CancellationToken ct) =>
        identity.WithCustomerCredentials(b, checkTrust, null, async (credentials, token) =>
        {
            var result = new InventoryResult([], true, [], DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ"));
            foreach (var region in b.Regions)
            {
                using var ec2 = clients.Ec2(credentials, region);
                try
                {
                    string? next = null;
                    var seen = new HashSet<string>(StringComparer.Ordinal);
                    for (var page = 0; ; page++)
                    {
                        if (page >= 100 || result.Resources.Count >= 10_000) throw new InvalidDataException("page-limit");
                        var response = await ec2.DescribeInstancesAsync(new DescribeInstancesRequest { MaxResults = 1000, NextToken = next }, token);
                        foreach (var reservation in response.Reservations ?? [])
                        {
                            if (!string.IsNullOrEmpty(reservation.OwnerId) && reservation.OwnerId != b.AccountId) throw new InvalidDataException("account-mismatch");
                            foreach (var vm in reservation.Instances ?? [])
                            {
                                if (vm.InstanceId is null || !InstanceIdPattern.IsMatch(vm.InstanceId)) throw new InvalidDataException("invalid-resource");
                                result.Resources.Add(new InventoryResource($"arn:aws:ec2:{region}:{b.AccountId}:instance/{vm.InstanceId}",
                                    vm.Tags?.FirstOrDefault(t => t.Key == "Name")?.Value ?? vm.InstanceId, region,
                                    vm.State?.Name?.Value ?? "unknown", vm.InstanceLifecycle?.Value == "spot"));
                            }
                        }
                        next = response.NextToken;
                        if (string.IsNullOrEmpty(next)) break;
                        if (!seen.Add(next)) throw new InvalidDataException("repeated-page");
                    }
                }
                catch (Exception e) when (e is not OperationCanceledException || !ct.IsCancellationRequested)
                {
                    result = result with { Complete = false };
                    result.Errors.Add(new InventoryError(region, e is AmazonServiceException s && IdentityChain.Denied(s) ? "permission-denied" : "inventory-unavailable"));
                }
            }
            return result;
        }, ct);

    /// <summary>
    /// One exact VM. The API decides which binding to use (the minimal inventory role, or the verified control role with a
    /// read-only session policy it built) and sends that binding and policy; a session policy can only narrow rights.
    /// </summary>
    public Task<VmReadResult> Vm(CustomerBinding b, string resourceId, string? sessionPolicy, CancellationToken ct)
    {
        var m = resourceId is { Length: <= 512 } ? Target.Match(resourceId) : Match.Empty;
        if (!m.Success || m.Groups[2].Value != b.AccountId || !b.Regions.Contains(m.Groups[1].Value))
            throw new AdapterException(400, "vm-out-of-scope", "Choose a VM in this connection scope");
        var region = m.Groups[1].Value;
        var instanceId = m.Groups[3].Value;
        return identity.WithCustomerCredentials(b, false, sessionPolicy, async (credentials, token) =>
        {
            using var ec2 = clients.Ec2(credentials, region);
            try
            {
                // EC2 forbids MaxResults with InstanceIds; identity is not inferred from response order.
                var response = await ec2.DescribeInstancesAsync(new DescribeInstancesRequest { InstanceIds = [instanceId] }, token);
                if (!string.IsNullOrEmpty(response.NextToken)) throw new InvalidDataException("invalid-resource-response");
                var found = new List<Amazon.EC2.Model.Instance>();
                foreach (var reservation in response.Reservations ?? [])
                {
                    if (reservation is null || (!string.IsNullOrEmpty(reservation.OwnerId) && reservation.OwnerId != b.AccountId)) throw new InvalidDataException("invalid-resource-response");
                    foreach (var instance in reservation.Instances ?? [])
                    {
                        if (instance is null || instance.InstanceId != instanceId) throw new InvalidDataException("invalid-resource-response");
                        found.Add(instance);
                    }
                }
                if (found.Count == 0) throw new AdapterException(404, "vm-not-found", "VM not found in this connection");
                if (found.Count != 1) throw new InvalidDataException("ambiguous-resource");
                var vm = found[0];
                var facts = new VmInstanceFacts(vm.InstanceId, vm.Tags?.FirstOrDefault(t => t.Key == "Name")?.Value, vm.State?.Name?.Value,
                    vm.InstanceType?.Value, vm.InstanceLifecycle?.Value, vm.RootDeviceType?.Value);

                var persistent = facts.RootDeviceType == "ebs";
                string? localStorage = null;
                if (persistent && facts.InstanceType is { } type && Regex.IsMatch(type, "^[a-z0-9][a-z0-9.-]{0,79}$"))
                {
                    try
                    {
                        var types = await ec2.DescribeInstanceTypesAsync(new DescribeInstanceTypesRequest { InstanceTypes = [type] }, token);
                        if (string.IsNullOrEmpty(types.NextToken) && types.InstanceTypes is { Count: 1 } && types.InstanceTypes[0]?.InstanceType?.Value == type)
                        {
                            var info = types.InstanceTypes[0];
                            if (info.InstanceStorageSupported == true) localStorage = "present";
                            else if (info.InstanceStorageSupported == false && info.InstanceStorageInfo is null) localStorage = "absent";
                        }
                    }
                    catch (Exception) when (!ct.IsCancellationRequested) { /* optional evidence stays unknown, also on the deadline */ }
                }

                VmPowerFacts? power = null;
                if (facts.InstanceLifecycle == "spot" && persistent)
                {
                    string requestType = "unknown", requestState = "unknown", protection = "unknown";
                    await Task.WhenAll(
                        Task.Run(async () =>
                        {
                            try
                            {
                                var a = await ec2.DescribeInstanceAttributeAsync(new DescribeInstanceAttributeRequest { InstanceId = instanceId, Attribute = "disableApiStop" }, token);
                                if (a?.InstanceAttribute?.InstanceId == instanceId && a.InstanceAttribute.DisableApiStop is bool v) protection = v ? "enabled" : "disabled";
                            }
                            catch (Exception) when (!ct.IsCancellationRequested) { /* no verified observation: unknown */ }
                        }),
                        Task.Run(async () =>
                        {
                            var requestId = vm.SpotInstanceRequestId;
                            if (requestId is null || !SpotRequestId.IsMatch(requestId)) return;
                            try
                            {
                                var r = await ec2.DescribeSpotInstanceRequestsAsync(new DescribeSpotInstanceRequestsRequest { SpotInstanceRequestIds = [requestId] }, token);
                                if (!string.IsNullOrEmpty(r?.NextToken) || r?.SpotInstanceRequests is not { Count: 1 }) return;
                                var req = r.SpotInstanceRequests[0];
                                if (req is null || req.SpotInstanceRequestId != requestId || req.InstanceId != instanceId) return;
                                if (req.Type?.Value is "persistent" or "one-time") requestType = req.Type.Value;
                                if (req.State?.Value is { } s && RequestStates.Contains(s)) requestState = s;
                            }
                            catch (Exception) when (!ct.IsCancellationRequested) { /* absence or denial proves nothing */ }
                        }));
                    power = new VmPowerFacts(requestType, requestState, protection);
                }
                return new VmReadResult(region, facts, localStorage, power);
            }
            catch (AdapterException) { throw; }
            catch (AmazonServiceException e) when (e.ErrorCode == "InvalidInstanceID.NotFound") { throw new AdapterException(404, "vm-not-found", "VM not found in this connection"); }
            catch (AmazonServiceException e) when (IdentityChain.Denied(e) || e.ErrorCode == "UnauthorizedOperation") { throw new AdapterException(403, "permission-denied", "AWS rejected this VM read"); }
            catch (Exception e) when (e is not OperationCanceledException || !ct.IsCancellationRequested)
            {
                throw new AdapterException(503, "provider-unavailable", "AWS could not return fresh VM details");
            }
        }, ct);
    }
}
