import { createResourceId, journalCreateWrite, type CreateWriteJournal } from './azure-create-operation';
import { Injectable, Logger } from '@nestjs/common';
import { NetworkManagementClient } from '@azure/arm-network';
import type { VmNetwork, NsgRule } from '@spot/contracts';
import { assertInGrantScope, type GrantScope } from '../org/capabilities/grant-scope';
import { AccountRef, boundGrantScope, credentialFor, listingScopeOf, type AzureListingScope } from './azure-credential';
import { azureOperationError, safeAzureMessage, SafeAzureError } from './azure-error';
import { creationMarkerTags } from './creation-provenance';
import { assertLiveTagWriteAllowed } from './live-tag-write-gate';
import { computePosture } from './network-posture';
import { cidrContains, cidrsOverlap } from './cidr';
import { MANAGED_BY_VALUE, TAG } from './vm-tags';
import { LedgerSendRefusedError, classifyThrownError, tagIntent, type LedgerToken } from '../org/ownership/ownership-ledger';
import { OwnershipWriteAnswerError, assertLedgerToken } from './ownership-write-token';
import { carriesOrgClaim, claimedByOrg, foreignOwnershipTag, managedByApp, tagHoldsExactly, unambiguousTagValue, withOrgClaim } from './spot-org-gate';

/** Resource coordinates resolved during describe(), reused by the gated mutations (no stale refs). */
export interface NetworkRefs {
  nicRg: string;
  nicName: string;
  ipConfigName: string;
  nsgRg?: string;
  nsgName?: string;
  // Isolation gate for NSG mutation (codex blocker: VM-ownership ≠ NSG-ownership). A subnet NSG (or
  // an untagged NIC NSG) can protect OTHER unmanaged VMs — mutating it is refused unless the NSG ITSELF
  // is managedBy=spot-gatekeeper AND is NIC-scoped (so the blast radius is this VM's NIC only).
  nsgScope?: 'nic' | 'subnet';
  nsgManaged?: boolean;
  nsgOrgNonce?: string; // the NSG's OWN spotOrg tag — multi-tenant: an NSG edit also requires this === the caller's org nonce
  publicIpRg?: string;
  publicIpName?: string;
  vnetId?: string; // the VM NIC's VNet — to match a Bastion host by VNet (not just RG)
  vnetOrgNonce?: string; // the VNet's OWN spotOrg tag — multi-tenant: Bastion provisioning requires this === the org nonce
}
export interface NetworkDescribe {
  network: VmNetwork;
  refs: NetworkRefs;
}

/**
 * The Bastion hosts found for a VNet AND where the search looked (GRANT-1, 2026-10-08). The two are returned together
 * because an empty list means different things: searched the subscription → no Bastion serves this VNet there;
 * searched one resource group → none in THAT group, and other groups were never visible to this connection. Reading
 * the second as the first would tell an operator to buy a Bastion their hub group may already provide.
 */
export interface BastionDiscovery {
  names: string[];
  searched: AzureListingScope;
}

/** /subscriptions/…/resourceGroups/{rg}/providers/…/{type}/{name} → { rg, name }. */
export function parseResourceId(id: string): { rg: string; name: string } {
  const rg = /\/resourceGroups\/([^/]+)/i.exec(id)?.[1] ?? '';
  const name = id.split('/').pop() ?? '';
  return { rg, name };
}
/** Await a `.get(...)` that 404s when the resource is absent → null (lets a create preflight distinguish
 *  "doesn't exist, safe to create" from "exists, check ownership"). Any non-404 error propagates. */
async function getOrNull<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return null;
    throw err;
  }
}
/** True iff a resource's tags mark it ours (managedBy) AND, when an org nonce is supplied, claimed by THAT org — with
 *  no conflicting spelling of either tag (spot-org-gate `tagHoldsExactly`). */
function ownedByOrg(tags: Record<string, string> | undefined, orgNonce?: string): boolean {
  return orgNonce === undefined ? managedByApp(tags) : claimedByOrg(tags, orgNonce);
}
/** The VNet resource id from a subnet id (everything up to "/subnets/…"). '' when not a subnet id. */
export function vnetIdOf(subnetId: string | undefined): string {
  if (!subnetId) return '';
  const i = subnetId.toLowerCase().indexOf('/subnets/');
  return i > 0 ? subnetId.slice(0, i) : '';
}

export function parseSubnetId(id: string): { rg: string; vnet: string; subnet: string } {
  return {
    rg: /\/resourceGroups\/([^/]+)/i.exec(id)?.[1] ?? '',
    vnet: /\/virtualNetworks\/([^/]+)/i.exec(id)?.[1] ?? '',
    subnet: /\/subnets\/([^/]+)/i.exec(id)?.[1] ?? '',
  };
}

/**
 * Per-account Azure NETWORK operations (S2). Resolves a VM's connection + NSG posture and performs
 * the two gated hardening mutations (restrict-NSG-source, detach-public-IP).
 *
 * Live Azure — the ARM calls run against real subscriptions at runtime; unit/e2e tests inject a
 * mocked client (no live call). The pure decisions live in network-posture.ts (fully unit-tested).
 * Every error is sanitized via safeAzureMessage (§5.3 — never echo SDK/credential detail).
 */
/** The public-IP tag update's request is aborted after 30 s (§13.4 step 2: the connection closes). */
const IP_TAG_REQUEST_ABORT_MS = 30_000;

@Injectable()
export class AzureNetworkService {
  private readonly logger = new Logger(AzureNetworkService.name);

  /**
   * `noRetry` builds the client for a LEDGERED write: the SDK pipeline retries a 5xx / 408 / 429 on its own, and a retry
   * is a SECOND send made after the ledger's `issueBy` check (design §13.4 step 2) that no entry records. A ledgered write
   * is sent once; a failed send is an answer the ledger classifies, and the operation's own retry rule decides what next.
   */
  private clientFor(account: AccountRef, opts?: { noRetry?: boolean }): NetworkManagementClient {
    return new NetworkManagementClient(credentialFor(account), account.subscriptionId, opts?.noRetry ? { retryOptions: { maxRetries: 0 } } : undefined);
  }

  /**
   * Read-only: resolve the VM's primary NIC → ipConfig (private/public IP) → the EFFECTIVE NSG
   * (NIC-level wins, else the subnet's) → inbound rules → posture. `nicId` comes from the compute
   * side (AzureComputeService.getPrimaryNicId).
   */
  async describe(account: AccountRef, nicId: string): Promise<NetworkDescribe> {
    try {
      const client = this.clientFor(account);
      const { rg: nicRg, name: nicName } = parseResourceId(nicId);
      const nic = await client.networkInterfaces.get(nicRg, nicName);

      const ipConfig = (nic.ipConfigurations ?? []).find((c) => c.primary) ?? nic.ipConfigurations?.[0];
      const privateIp = ipConfig?.privateIPAddress ?? null;
      const ipConfigName = ipConfig?.name ?? '';

      let publicIp: string | null = null;
      let publicFqdn: string | null = null;
      let publicIpRg: string | undefined;
      let publicIpName: string | undefined;
      if (ipConfig?.publicIPAddress?.id) {
        const ref = parseResourceId(ipConfig.publicIPAddress.id);
        publicIpRg = ref.rg;
        publicIpName = ref.name;
        const pip = await client.publicIPAddresses.get(ref.rg, ref.name);
        publicIp = pip.ipAddress ?? null;
        // Only surface a DNS name when there is an ACTUAL allocated IP — Azure models ipAddress and dnsSettings.fqdn
        // as independent optional fields, so a transitional/dynamic pip could carry an fqdn with no ipAddress; a
        // publicFqdn-without-publicIp would be an inconsistent "private-only but has a DNS name" (codex).
        publicFqdn = publicIp ? (pip.dnsSettings?.fqdn ?? null) : null;
      }

      // NSG posture: NIC-level NSG takes precedence for the displayed rules; else the subnet's. APPROXIMATION
      // — Azure evaluates NIC+subnet NSGs TOGETHER; beginListEffectiveNSGs is the full refinement (deferred).
      // The mutation gate below does NOT trust this approximation (it re-checks the NSG's own ownership).
      let nsgId = nic.networkSecurityGroup?.id;
      let nsgScope: 'nic' | 'subnet' | undefined = nsgId ? 'nic' : undefined;
      if (!nsgId && ipConfig?.subnet?.id) {
        const s = parseSubnetId(ipConfig.subnet.id);
        const subnet = await client.subnets.get(s.rg, s.vnet, s.subnet);
        nsgId = subnet.networkSecurityGroup?.id;
        nsgScope = nsgId ? 'subnet' : undefined;
      }

      let nsgRg: string | undefined;
      let nsgName: string | undefined;
      let nsgManaged = false;
      let nsgOrgNonce: string | undefined;
      let nsgInbound: NsgRule[] = [];
      if (nsgId) {
        const ref = parseResourceId(nsgId);
        nsgRg = ref.rg;
        nsgName = ref.name;
        const nsg = await client.networkSecurityGroups.get(ref.rg, ref.name);
        nsgManaged = managedByApp(nsg.tags); // the NSG's OWN isolation tag, no conflicting spelling
        nsgOrgNonce = unambiguousTagValue(nsg.tags, TAG.spotOrg); // the NSG's OWN org claim; a conflicted claim reads as none
        nsgInbound = (nsg.securityRules ?? [])
          .filter((r) => (r.direction ?? '').toLowerCase() === 'inbound')
          .map((r) => ({
            name: r.name ?? '(unnamed)',
            port: r.destinationPortRange || (r.destinationPortRanges ?? []).join(',') || '*',
            // an ASG-backed source maps to '(ASG)', NOT '*' (codex: it was a false "open to the internet")
            source:
              r.sourceAddressPrefix ||
              (r.sourceAddressPrefixes ?? []).join(',') ||
              ((r.sourceApplicationSecurityGroups ?? []).length ? '(ASG)' : '*'),
            access: (r.access === 'Deny' ? 'Deny' : 'Allow') as 'Allow' | 'Deny',
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
      }

      const bastion = publicIp === null; // private-only ⇒ Bastion/VPN (heuristic; real Bastion-host detection is a refinement)
      const network: VmNetwork = {
        publicIp,
        publicFqdn,
        privateIp,
        // Prefer the STABLE FQDN over the ephemeral public IP for the connect hint (the IP can change across
        // deallocate/start; the DNS name does not). Falls back to the IP when no DNS label is configured.
        sshEndpoint: publicFqdn ? `ssh azureuser@${publicFqdn}` : publicIp ? `ssh azureuser@${publicIp}` : null,
        bastion,
        nsgInbound,
        posture: computePosture({ publicIp, bastion, nsgInbound }),
      };
      // the VNet's OWN org claim (for the multi-tenant Bastion-ownership gate). Best-effort: if the VNet can't be
      // read, leave it undefined → the org gate FAILS CLOSED (a Bastion is refused rather than provisioned blindly).
      const vnetId = vnetIdOf(ipConfig?.subnet?.id);
      let vnetOrgNonce: string | undefined;
      if (vnetId) {
        try {
          const v = parseResourceId(vnetId);
          const vnetObj = await client.virtualNetworks.get(v.rg, v.name);
          vnetOrgNonce = unambiguousTagValue(vnetObj.tags, TAG.spotOrg); // a conflicted claim reads as none → refused
        } catch {
          vnetOrgNonce = undefined;
        }
      }
      return { network, refs: { nicRg, nicName, ipConfigName, nsgRg, nsgName, nsgScope, nsgManaged, nsgOrgNonce, publicIpRg, publicIpName, vnetId, vnetOrgNonce } };
    } catch (err) {
      throw azureOperationError('network describe', err); // typed: a refused read is named (W23R2-01)
    }
  }

  /**
   * Tighten ONE named inbound rule's source to a CIDR — identified by NAME, preserving every other
   * field and every other rule (codex). The caller validates the CIDR first. LRO. ⛔ owner-gated.
   */
  async restrictNsgRule(
    account: AccountRef,
    nsgRg: string,
    nsgName: string,
    ruleName: string,
    source: string,
  ): Promise<void> {
    try {
      const client = this.clientFor(account);
      const rule = await client.securityRules.get(nsgRg, nsgName, ruleName);
      await client.securityRules.beginCreateOrUpdateAndWait(nsgRg, nsgName, ruleName, {
        ...rule,
        sourceAddressPrefix: source,
        sourceAddressPrefixes: undefined, // clear the multi-prefix form so the single CIDR takes effect
        sourceApplicationSecurityGroups: undefined, // a rule can't carry BOTH a CIDR and an ASG source (codex)
      });
    } catch (err) {
      throw new Error(`nsg restrict failed: ${safeAzureMessage(err)}`);
    }
  }

  /** Delete a public-IP resource (orphan cleanup on VM delete — a kept static IP bills 24/7). LRO. ⛔ gated. */
  async deletePublicIp(account: AccountRef, rg: string, ipName: string, journal?: CreateWriteJournal): Promise<void> {
    try {
      if (journal) await journalCreateWrite(account, createResourceId(account, rg, 'Microsoft.Network', 'publicIPAddresses', ipName), 'delete', journal, () => this.clientFor(account).publicIPAddresses.beginDelete(rg, ipName));
      else await this.clientFor(account).publicIPAddresses.beginDeleteAndWait(rg, ipName);
    } catch (err) {
      throw new Error(`delete public ip failed: ${safeAzureMessage(err)}`);
    }
  }

  /** Create a NIC in a subnet (for VM provisioning). Tagged managedBy so it's recognised as ours. ⛔ LIVE.
   *  ANTI-ADOPTION preflight (codex create-box R1-B1): beginCreateOrUpdate is an UPSERT — a same-name NIC that
   *  exists and is not provably OURS (managedBy + matching org nonce) is refused, never overwritten. */
  async createNic(account: AccountRef, rg: string, name: string, region: string, subnetId: string, tags: Record<string, string>, opts?: { nsgId?: string; orgNonce?: string }, journal?: CreateWriteJournal): Promise<string> {
    try {
      const client = this.clientFor(account);
      // PER-BOX resources require ABSENT — even an "ours" leftover (a timed-out/failed prior attempt) is refused,
      // never silently reused/upserted: it may still be attached to a live VM of the same name (codex R2-B2).
      const existing = await getOrNull(client.networkInterfaces.get(rg, name));
      if (existing) {
        throw new SafeAzureError(`a NIC named "${name}" already exists in ${rg} — clean up the previous attempt (or pick another box name); never overwritten`);
      }
      const nic = (journal ? await journalCreateWrite(account, createResourceId(account, rg, 'Microsoft.Network', 'networkInterfaces', name), 'create', journal, () => client.networkInterfaces.beginCreateOrUpdate(rg, name, {
        location: region,
        ipConfigurations: [{ name: 'ipconfig1', subnet: { id: subnetId }, privateIPAllocationMethod: 'Dynamic' }],
        ...(opts?.nsgId ? { networkSecurityGroup: { id: opts.nsgId } } : {}),
        tags: { ...tags, [TAG.managedBy]: MANAGED_BY_VALUE }, // managedBy LAST — never overridable (review)
      })) : await client.networkInterfaces.beginCreateOrUpdateAndWait(rg, name, {
        location: region,
        ipConfigurations: [{ name: 'ipconfig1', subnet: { id: subnetId }, privateIPAllocationMethod: 'Dynamic' }],
        ...(opts?.nsgId ? { networkSecurityGroup: { id: opts.nsgId } } : {}),
        tags: { ...tags, [TAG.managedBy]: MANAGED_BY_VALUE }, // managedBy LAST — never overridable (review)
      }));
      return nic.id ?? '';
    } catch (err) {
      if (err instanceof SafeAzureError) throw err;
      throw azureOperationError('create NIC', err); // typed for the create route (test-box readiness F3)
    }
  }

  /**
   * Ensure the org's provisioning VNet/subnet exists in the RG (create-box design §3.2.4): get-or-create
   * `spot-vnet` (10.20.0.0/16) + `default` subnet (10.20.1.0/24), tagged managedBy + org nonce. ANTI-ADOPTION:
   * a same-name vnet that is not OURS (tag gate) or belongs to ANOTHER org (nonce gate) is refused, never
   * reused/edited (codex R1-B1/M9). Returns the subnet id. ⛔ LIVE (creates when absent); tests mock the SDK.
   */
  async ensureVnetSubnet(account: AccountRef, rg: string, region: string, orgNonce: string): Promise<string> {
    const VNET = 'spot-vnet';
    const SUBNET = 'default';
    try {
      const client = this.clientFor(account);
      const vnet = await getOrNull(client.virtualNetworks.get(rg, VNET));
      if (vnet) {
        const tags = (vnet as { tags?: Record<string, string> }).tags ?? {};
        if (!managedByApp(tags)) {
          throw new SafeAzureError(`vnet "${VNET}" exists in ${rg} but is not managed by this tool — refusing to reuse it`);
        }
        if (!tagHoldsExactly(tags, TAG.spotOrg, orgNonce)) {
          throw new SafeAzureError(`vnet "${VNET}" in ${rg} belongs to another organization — refusing to share network plumbing across orgs`);
        }
      } else {
        await client.virtualNetworks.beginCreateOrUpdateAndWait(rg, VNET, {
          location: region,
          addressSpace: { addressPrefixes: ['10.20.0.0/16'] },
          tags: { [TAG.spotOrg]: orgNonce, [TAG.managedBy]: MANAGED_BY_VALUE }, // managedBy LAST — never overridable
        });
      }
      const subnet = await getOrNull(client.subnets.get(rg, VNET, SUBNET));
      if (subnet?.id) return subnet.id;
      const created = await client.subnets.beginCreateOrUpdateAndWait(rg, VNET, SUBNET, { addressPrefix: '10.20.1.0/24' });
      if (!created.id) throw new Error('subnet create returned no id');
      return created.id;
    } catch (err) {
      if (err instanceof SafeAzureError) throw err;
      throw azureOperationError('ensure vnet/subnet', err); // typed for the create route (F3)
    }
  }

  /**
   * Create the NIC-scoped managed NSG for a PUBLIC create-box (design §3.1b, codex R1-B4): the ONLY inbound
   * allow is TCP/22 from `sshSourceCidr` (the contract grammar already rejected /0 — a box is never
   * internet-open), plus an explicit catch-all inbound Deny beneath it. Same anti-adoption preflight as
   * createNic. Returns the NSG id. ⛔ LIVE; tests mock the SDK.
   */
  async createNsgWithSshRule(account: AccountRef, rg: string, name: string, region: string, sshSourceCidr: string, tags: Record<string, string>, journal?: CreateWriteJournal): Promise<string> {
    try {
      const client = this.clientFor(account);
      // Same PER-BOX absence rule as createNic (codex R2-B2): an existing same-name NSG — ours or not — is refused.
      const existing = await getOrNull(client.networkSecurityGroups.get(rg, name));
      if (existing) {
        throw new SafeAzureError(`an NSG named "${name}" already exists in ${rg} — clean up the previous attempt (or pick another box name); never overwritten`);
      }
      const nsg = (journal ? await journalCreateWrite(account, createResourceId(account, rg, 'Microsoft.Network', 'networkSecurityGroups', name), 'create', journal, () => client.networkSecurityGroups.beginCreateOrUpdate(rg, name, {
        location: region,
        securityRules: [
          {
            name: 'allow-ssh-from-source', priority: 1000, direction: 'Inbound', access: 'Allow', protocol: 'Tcp',
            sourceAddressPrefix: sshSourceCidr, sourcePortRange: '*', destinationAddressPrefix: '*', destinationPortRange: '22',
          },
          {
            // explicit catch-all deny UNDER the allow — defense-in-depth over the implicit default rules
            name: 'deny-all-inbound', priority: 4000, direction: 'Inbound', access: 'Deny', protocol: '*',
            sourceAddressPrefix: '*', sourcePortRange: '*', destinationAddressPrefix: '*', destinationPortRange: '*',
          },
        ],
        tags: { ...tags, [TAG.managedBy]: MANAGED_BY_VALUE }, // managedBy LAST — never overridable
      })) : await client.networkSecurityGroups.beginCreateOrUpdateAndWait(rg, name, {
        location: region,
        securityRules: [
          {
            name: 'allow-ssh-from-source', priority: 1000, direction: 'Inbound', access: 'Allow', protocol: 'Tcp',
            sourceAddressPrefix: sshSourceCidr, sourcePortRange: '*', destinationAddressPrefix: '*', destinationPortRange: '22',
          },
          {
            // explicit catch-all deny UNDER the allow — defense-in-depth over the implicit default rules
            name: 'deny-all-inbound', priority: 4000, direction: 'Inbound', access: 'Deny', protocol: '*',
            sourceAddressPrefix: '*', sourcePortRange: '*', destinationAddressPrefix: '*', destinationPortRange: '*',
          },
        ],
        tags: { ...tags, [TAG.managedBy]: MANAGED_BY_VALUE }, // managedBy LAST — never overridable
      }));
      if (!nsg.id) throw new Error('NSG create returned no id');
      return nsg.id;
    } catch (err) {
      if (err instanceof SafeAzureError) throw err;
      throw azureOperationError('create NSG', err); // typed for the create route (F3)
    }
  }

  /** Best-effort delete an NSG (compensating cleanup — the managed per-box NSG on a failed create). LRO. */
  async deleteNsg(account: AccountRef, rg: string, name: string, journal?: CreateWriteJournal): Promise<void> {
    try {
      if (journal) await journalCreateWrite(account, createResourceId(account, rg, 'Microsoft.Network', 'networkSecurityGroups', name), 'delete', journal, () => this.clientFor(account).networkSecurityGroups.beginDelete(rg, name));
      else await this.clientFor(account).networkSecurityGroups.beginDeleteAndWait(rg, name);
    } catch (err) {
      throw new Error(`delete NSG failed: ${safeAzureMessage(err)}`);
    }
  }

  /** Best-effort delete a NIC (compensating cleanup if VM-create fails after the NIC was made). LRO. */
  async deleteNic(account: AccountRef, rg: string, name: string, journal?: CreateWriteJournal): Promise<void> {
    try {
      if (journal) await journalCreateWrite(account, createResourceId(account, rg, 'Microsoft.Network', 'networkInterfaces', name), 'delete', journal, () => this.clientFor(account).networkInterfaces.beginDelete(rg, name));
      else await this.clientFor(account).networkInterfaces.beginDeleteAndWait(rg, name);
    } catch (err) {
      throw new Error(`delete NIC failed: ${safeAzureMessage(err)}`);
    }
  }

  /**
   * Provision an Azure Bastion host on a VNet (JIT private access). Cascade: the REQUIRED `AzureBastionSubnet`
   * (Azure mandates that exact name, /26+) → a Standard/Static public IP → the Bastion host. ⛔ LIVE: billable
   * (~$140/mo) + a multi-resource deploy — owner-gated; tests mock the SDK. Returns the host id.
   */
  async provisionBastionHost(
    account: AccountRef,
    p: { vnetId: string; bastionName: string; subnetPrefix: string; region: string },
    orgNonce?: string,
  ): Promise<string> {
    const { rg, vnet } = parseSubnetId(p.vnetId); // rg + vnet name from the VNet id
    if (!rg || !vnet) throw new Error('provision Bastion failed: could not resolve the VNet resource group/name');
    // GRANT-1: the host, its public IP and the AzureBastionSubnet are all written in the VNet's OWN group (`rg`
    // above). An express account bound to one group holds no write anywhere else, so a VNet outside it is refused
    // HERE, before any Azure call — not left to fail half-way through a billable, multi-resource deploy.
    const bound = boundGrantScope(account);
    if (bound) assertInGrantScope(p.vnetId, bound);
    const client = this.clientFor(account);
    // ANTI-ADOPTION (codex): the host + its PIP are upserts by name — refuse if a same-name resource already exists
    // and is not ours/this-org's, rather than overwriting a foreign one (a same-name Bastion can serve another VNet).
    let existingHost: Awaited<ReturnType<typeof client.bastionHosts.get>> | null;
    let existingBastionPip: Awaited<ReturnType<typeof client.publicIPAddresses.get>> | null;
    try {
      existingHost = await getOrNull(client.bastionHosts.get(rg, p.bastionName));
      existingBastionPip = await getOrNull(client.publicIPAddresses.get(rg, `${p.bastionName}-pip`));
    } catch (err) {
      throw azureOperationError('provision Bastion', err); // typed: a refusal on the pre-flight read is named (W23-02)
    }
    if (existingHost && !ownedByOrg(existingHost.tags as Record<string, string>, orgNonce)) {
      throw new SafeAzureError(`refusing to reuse Bastion host "${p.bastionName}" — it already exists and is not owned by this organization`);
    }
    if (existingBastionPip && !ownedByOrg(existingBastionPip.tags as Record<string, string>, orgNonce)) {
      throw new SafeAzureError(`refusing to reuse Bastion public IP "${p.bastionName}-pip" — it already exists and is not owned by this organization`);
    }
    // ── Pre-flight: read the VNet + REUSE/VALIDATE the subnet BEFORE creating anything. These config errors
    //    (prefix not-in-space / overlap) propagate VERBATIM — they are NOT wrapped by safeAzureMessage so the
    //    operator gets the actionable guidance, not a generic "Azure operation failed" (review M1/M2). ──
    let vnetObj;
    try {
      vnetObj = await client.virtualNetworks.get(rg, vnet);
    } catch (err) {
      throw azureOperationError('provision Bastion', err); // typed (W23-02)
    }
    const existingSubnets = vnetObj.subnets ?? [];
    const already = existingSubnets.find((s) => s.name === 'AzureBastionSubnet');
    let subnetId = already?.id ?? ''; // reuse as-is — never overwrite a manually-configured Bastion subnet (M2)
    if (!already) {
      const spaces = vnetObj.addressSpace?.addressPrefixes ?? [];
      if (!spaces.some((sp) => cidrContains(sp, p.subnetPrefix))) {
        // SafeAzureError so the route shows this actionable text (a plain Error became "Internal server error")
        throw new SafeAzureError(`subnet prefix ${p.subnetPrefix} is not within the VNet address space (${spaces.join(', ') || 'unknown'}) — set PROVISION_BASTION_SUBNET_PREFIX to a free /26 inside it`);
      }
      const clash = existingSubnets.find((s) => s.addressPrefix && cidrsOverlap(s.addressPrefix, p.subnetPrefix));
      if (clash) {
        throw new SafeAzureError(`subnet prefix ${p.subnetPrefix} overlaps existing subnet ${clash.name} (${clash.addressPrefix}) — set PROVISION_BASTION_SUBNET_PREFIX to a free /26`);
      }
    }

    const made: { pip?: string } = {}; // track billable resources for compensating cleanup (review B1)
    try {
      // 1. AzureBastionSubnet — exact name required by Azure; create only if it doesn't already exist
      if (!already) {
        const subnet = await client.subnets.beginCreateOrUpdateAndWait(rg, vnet, 'AzureBastionSubnet', { addressPrefix: p.subnetPrefix });
        subnetId = subnet.id ?? '';
      }
      // 2. a Standard, Static public IP (Bastion requires both). An existing org-owned one is REUSED as it is: not
      //    rewritten, no creation marker, and never deleted by the cleanup below (BOX-PROV-02, LIFE-1 Part P).
      let pipId = existingBastionPip?.id;
      if (!existingBastionPip) {
        const pip = await client.publicIPAddresses.beginCreateOrUpdateAndWait(rg, `${p.bastionName}-pip`, {
          location: p.region,
          sku: { name: 'Standard' },
          publicIPAllocationMethod: 'Static',
          tags: { [TAG.managedBy]: MANAGED_BY_VALUE, ...(orgNonce ? { [TAG.spotOrg]: orgNonce } : {}), ...creationMarkerTags(orgNonce) },
        });
        made.pip = `${p.bastionName}-pip`;
        pipId = pip.id;
      }
      // 3. the Bastion host (the marker only when this call creates it)
      const host = await client.bastionHosts.beginCreateOrUpdateAndWait(rg, p.bastionName, {
        location: p.region,
        ipConfigurations: [{ name: 'ipconf', subnet: { id: subnetId }, publicIPAddress: { id: pipId } }],
        // a reused host keeps its own tags exactly (rewriting them could drop an earlier creation marker)
        tags: existingHost
          ? ((existingHost.tags ?? {}) as Record<string, string>)
          : { [TAG.managedBy]: MANAGED_BY_VALUE, ...(orgNonce ? { [TAG.spotOrg]: orgNonce } : {}), ...creationMarkerTags(orgNonce) },
      });
      return host.id ?? '';
    } catch (err) {
      // compensating cleanup: a Standard static IP bills 24/7 — best-effort delete the orphan if the host
      // create failed after it was made (mirrors attachPublicIp/createVm/cloneVm, review B1).
      if (made.pip) {
        try {
          await client.publicIPAddresses.beginDeleteAndWait(rg, made.pip);
        } catch (e) {
          throw azureOperationError('provision Bastion', err, ` — AND the public IP ${made.pip} could not be auto-deleted (it may bill until removed): ${safeAzureMessage(e)}`);
        }
      }
      throw azureOperationError('provision Bastion', err); // typed (W23-02)
    }
  }

  /** Bastion hosts that serve a given VNet (S2) — so the UI can tell whether a private VM's "reach via
   *  Bastion" hint actually has a host on ITS VNet. Lists SUBSCRIPTION-wide (a Bastion is commonly in a hub
   *  RG, not the VM's RG — codex) and matches each Bastion's ipConfig subnet → VNet against `vnetId`. Empty
   *  = no Bastion on this VNet. Read-only. (Peered hub-spoke VNets are still missed — a documented limit.)
   *
   *  GRANT-1: an express account bound to one resource group holds the Bastion read in that group only, so it
   *  searches that group alone, and `searched` says so — "none found in <rg>; other groups are not visible to this
   *  connection", never "none exists". Every other account keeps the subscription-wide search. */
  async bastionHostsForVnet(account: AccountRef, vnetId: string): Promise<BastionDiscovery> {
    const searched = listingScopeOf(account);
    if (!vnetId) return { names: [], searched };
    try {
      const names: string[] = [];
      const client = this.clientFor(account);
      const hosts = searched.kind === 'resource-group' ? client.bastionHosts.listByResourceGroup(searched.resourceGroup) : client.bastionHosts.list();
      for await (const b of hosts) {
        const onVnet = (b.ipConfigurations ?? []).some((c) => vnetIdOf(c.subnet?.id).toLowerCase() === vnetId.toLowerCase());
        if (onVnet && b.name) names.push(b.name);
      }
      return { names, searched };
    } catch (err) {
      throw azureOperationError('list bastion hosts', err); // typed: a refused read is named (W23R2-01)
    }
  }

  /**
   * Create a Standard (static) public IP and associate it with the NIC's primary ipConfig (VM becomes
   * internet-reachable — it BILLS). Idempotent: no-op if the NIC already has a public IP. LRO. ⛔ gated.
   * Standard SKU is always Static allocation (Basic is retiring) — we only ever create Standard.
   */
  async attachPublicIp(account: AccountRef, nicRg: string, nicName: string, region: string, ipName: string, orgNonce?: string, extraTags?: Record<string, string>, journal?: CreateWriteJournal): Promise<{ created: boolean }> {
    const client = this.clientFor(account);
    // "created" is decided by the PREFLIGHT, never by the create call returning (BOX-PROV-02, LIFE-1 Part P): an
    // existing org-owned IP is REUSED as it is — not rewritten, never given the creation marker, and never deleted by
    // the cleanup below. Before this, the upsert ran for a reused IP too and set the flag, so a failed NIC update
    // deleted an IP the app had not created (an adopted box's IP included).
    let createdThisCall = false;
    try {
      const nic = await client.networkInterfaces.get(nicRg, nicName);
      const ipConfig = (nic.ipConfigurations ?? []).find((c) => c.primary) ?? nic.ipConfigurations?.[0];
      if (!ipConfig) throw new Error('NIC has no ip configuration');
      if (ipConfig.publicIPAddress) return { created: false }; // already internet-reachable — idempotent
      // ANTI-ADOPTION (codex): if a same-name public IP already exists it MUST be ours (managedBy) AND this org's
      // (spotOrg) or we refuse, rather than silently overwriting a foreign/stale resource.
      const existing = await getOrNull(client.publicIPAddresses.get(nicRg, ipName));
      if (existing && !ownedByOrg(existing.tags as Record<string, string>, orgNonce)) {
        throw new SafeAzureError(`refusing to reuse public IP "${ipName}" — it already exists and is not owned by this organization`);
      }
      let ipId = existing?.id;
      if (!existing) {
        const created = (journal ? await journalCreateWrite(account, createResourceId(account, nicRg, 'Microsoft.Network', 'publicIPAddresses', ipName), 'create', journal, () => client.publicIPAddresses.beginCreateOrUpdate(nicRg, ipName, {
          location: region,
          sku: { name: 'Standard' },
          publicIPAllocationMethod: 'Static',
          // extraTags FIRST so the isolation claims always win (create-box passes spotCreateId provenance — R3-M4)
          tags: { ...extraTags, [TAG.managedBy]: MANAGED_BY_VALUE, ...(orgNonce ? { [TAG.spotOrg]: orgNonce } : {}), ...creationMarkerTags(orgNonce) },
        })) : await client.publicIPAddresses.beginCreateOrUpdateAndWait(nicRg, ipName, {
          location: region,
          sku: { name: 'Standard' },
          publicIPAllocationMethod: 'Static',
          // extraTags FIRST so the isolation claims always win (create-box passes spotCreateId provenance — R3-M4)
          tags: { ...extraTags, [TAG.managedBy]: MANAGED_BY_VALUE, ...(orgNonce ? { [TAG.spotOrg]: orgNonce } : {}), ...creationMarkerTags(orgNonce) },
        }));
        createdThisCall = true;
        ipId = created.id;
      }
      ipConfig.publicIPAddress = { id: ipId };
      if (journal) await journalCreateWrite(account, createResourceId(account, nicRg, 'Microsoft.Network', 'networkInterfaces', nicName), 'create', journal, () => client.networkInterfaces.beginCreateOrUpdate(nicRg, nicName, nic));
      else await client.networkInterfaces.beginCreateOrUpdateAndWait(nicRg, nicName, nic);
      return { created: createdThisCall };
    } catch (err) {
      if (err instanceof SafeAzureError) throw err; // anti-adoption refusal — intentional + already-safe, surface verbatim
      // Compensating cleanup (§3.2): if we created the IP but the NIC association failed, the IP would
      // orphan and BILL. Best-effort delete the one we just made (never a pre-existing retained IP).
      if (createdThisCall) {
        try {
          if (journal) await journalCreateWrite(account, createResourceId(account, nicRg, 'Microsoft.Network', 'publicIPAddresses', ipName), 'delete', journal, () => client.publicIPAddresses.beginDelete(nicRg, ipName));
          else await client.publicIPAddresses.beginDeleteAndWait(nicRg, ipName);
        } catch (cleanupErr) {
          throw azureOperationError(
            'attach public ip', err,
            ` — AND the just-created IP "${ipName}" could not be auto-deleted (${safeAzureMessage(cleanupErr)}); it may bill until removed`,
          );
        }
      }
      throw azureOperationError('attach public ip', err); // typed for the create route (F3)
    }
  }

  /** Stamp the per-org spotOrg tag on a VM's public IP, if it has one (adoption: so the IP's COST is attributed to
   *  the org — the billed-actuals query filters by spotOrg). No-op when the VM is private. Idempotent. ⛔ LIVE. */
  /**
   * `scope` is REQUIRED for the same reason as `stampOrgOnVmDisks`: a public IP may live outside its VM's group.
   *
   * OWNERSHIP LEDGER (design §13.4, AC1): the stamp is an ownership write, so it REQUIRES a ledger token and refuses
   * without one before reading anything. The write is `publicIPAddresses.updateTags` — a tags-only PATCH under the same
   * `publicIPAddresses/write` permission — instead of the earlier full-resource `beginCreateOrUpdateAndWait` PUT, which
   * re-sent every other property of the IP and so raced any change another actor made to them (OP-17). `updateTags` is
   * SYNCHRONOUS in the installed `@azure/arm-network` 36.0.0 (its operation spec has a single 200 response and no
   * long-running wrapper), so there is no poller: the entry goes `issuing → landed` on the 2xx, or `rejected` / `unknown`
   * by the same classification as a VM tag write, then a fresh read verifies the claim.
   */
  async stampOrgOnPublicIp(account: AccountRef, nicId: string, orgNonce: string, scope: GrantScope, token: LedgerToken): Promise<void> {
    assertLedgerToken(token, 'stampOrgOnPublicIp');
    const client = this.clientFor(account, { noRetry: true }); // reads AND the ledgered write: see clientFor
    const { refs } = await this.describe(account, nicId);
    if (!refs.publicIpName || !refs.publicIpRg) return; // private VM → no public IP to tag
    const pipId = `/subscriptions/${scope.subscriptionId}/resourceGroups/${refs.publicIpRg}/providers/Microsoft.Network/publicIPAddresses/${refs.publicIpName}`;
    assertInGrantScope(pipId, scope);
    const pip = await client.publicIPAddresses.get(refs.publicIpRg, refs.publicIpName);
    const existing = (pip.tags ?? {}) as Record<string, string>;
    // skip only when BOTH tags are correct (the billed filter ANDs managedBy + spotOrg), codex
    if (carriesOrgClaim(existing, orgNonce)) return;
    // codex 2026-10-21 F3: an IP carrying another org's nonce or another tool's marker keeps its tags (the
    // ownership-tag invariant) — association with the VM does not transfer its cost.
    if (foreignOwnershipTag(existing, orgNonce)) {
      throw new SafeAzureError(`not re-tagged — another owner's tag is on public IP ${refs.publicIpName}; its cost stays with that owner`);
    }
    const tags = withOrgClaim(existing, orgNonce);
    // ⛔ GATE-D — a LIVE public-IP TAG mutation (re-stamp managedBy/spotOrg on an existing managed IP). Default-OFF
    // ALLOW_LIVE_TAG_WRITES → throws here, ZERO SDK write fires (the no-azure-vm-mutations rule covers IP tags too).
    assertLiveTagWriteAllowed('stampOrgOnPublicIp');
    const ticket = await token.recordIntent({ kind: 'ip-tags', resourceId: pipId.toLowerCase(), intent: tagIntent('Update', tags) });
    if (!ticket.mayIssue()) {
      await ticket.recordUnsent();
      throw new LedgerSendRefusedError(ticket);
    }
    ticket.handOff();
    try {
      await client.publicIPAddresses.updateTags(refs.publicIpRg, refs.publicIpName, { tags }, { abortSignal: AbortSignal.timeout(IP_TAG_REQUEST_ABORT_MS) });
    } catch (err) {
      const answer = classifyThrownError(err);
      this.logger.warn(`public ip tag update on ${refs.publicIpName}: ${answer.state === 'unknown' ? `no answer (${answer.reason})` : `answered ${answer.state}`}: ${safeAzureMessage(err)}`);
      await ticket.recordAnswer(answer);
      throw new OwnershipWriteAnswerError(`tag update on public IP ${refs.publicIpName} ${answer.state === 'unknown' ? 'got no usable answer — its outcome is unknown' : 'was refused — nothing was applied'}`, answer, ticket.seq);
    }
    await ticket.recordAnswer({ state: 'landed' });
    await ticket.issuedAtRecorded();
    // STEP 4 (§13.4): a fresh read confirms the claim by the shared ownership read rule
    const after = (await client.publicIPAddresses.get(refs.publicIpRg, refs.publicIpName)).tags ?? {};
    if (!carriesOrgClaim(after as Record<string, string>, orgNonce)) throw new SafeAzureError(`tag update on public IP ${refs.publicIpName} landed but the claim could not be confirmed on a fresh read`);
    await ticket.recordVerified({ rule: 'carriesOrgClaim', claimedByUs: true, tagNames: Object.keys(tags) });
  }

  /**
   * Dissociate the public IP from the NIC's primary ipConfig (VM becomes private-only). Idempotent
   * (no-op if already private). Does NOT delete the public-IP resource (separate cleanup). LRO. ⛔ gated.
   */
  async detachPublicIp(account: AccountRef, nicRg: string, nicName: string): Promise<void> {
    try {
      const client = this.clientFor(account);
      const nic = await client.networkInterfaces.get(nicRg, nicName);
      const ipConfig = (nic.ipConfigurations ?? []).find((c) => c.primary) ?? nic.ipConfigurations?.[0];
      if (!ipConfig) throw new Error('NIC has no ip configuration');
      if (!ipConfig.publicIPAddress) return; // already private-only — idempotent
      ipConfig.publicIPAddress = undefined;
      await client.networkInterfaces.beginCreateOrUpdateAndWait(nicRg, nicName, nic);
    } catch (err) {
      throw new Error(`detach public ip failed: ${safeAzureMessage(err)}`);
    }
  }
}
