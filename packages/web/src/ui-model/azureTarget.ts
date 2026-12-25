import type { AzureInteractiveConnectionV1 } from '@idlezero/contracts';
import type { MtAccount } from '../api';

/**
 * WHAT AN AZURE CONNECTION COVERS — one rule, shared by every screen that compares or describes it
 * (ACCOUNTS-CLARITY, 2026-10-07).
 *
 * The Cloud accounts list showed a Microsoft sign-in and the automation account created from it as two unrelated
 * rows with the same name, beside an older account on the same Azure subscription — three rows that read as two
 * subscriptions. The wizard already knew when an automation account covered the same resources, but kept that rule
 * private, so the list could not say so. Both now ask this module.
 */

type AutomationShape = Pick<MtAccount, 'cloud' | 'source' | 'azureTenantId' | 'subscriptionId' | 'scopeRg'>;
type Scope = { subscriptionId: string; resourceGroup?: string };

/**
 * The automation account that covers EXACTLY this directory, subscription and resource group, if one exists.
 * A resource group and the whole subscription are different scopes; Azure compares ids and group names without
 * regard to case. A missing directory, a missing scope or a blank subscription id matches nothing — a blank id names
 * no target, so two blank ids are not "the same resources" (the wizard's earlier private copy let them match).
 */
export function automationFor<T extends AutomationShape>(accounts: ReadonlyArray<T>, tenantId?: string | null, scope?: Scope | null): T | undefined {
  if (!tenantId || !scope?.subscriptionId) return undefined;
  return accounts.find(account => account.cloud === 'azure' && account.source === 'express-app'
    && account.azureTenantId?.toLowerCase() === tenantId.toLowerCase()
    && account.subscriptionId?.toLowerCase() === scope.subscriptionId.toLowerCase()
    && (account.scopeRg ?? '').toLowerCase() === (scope.resourceGroup ?? '').toLowerCase());
}

/**
 * Azure's own name for a subscription, taken from any Microsoft sign-in that listed it; otherwise the shortened id.
 * Never invents a name: two accounts on one subscription must read as one subscription.
 */
export function subscriptionLabel(subscriptionId: string | null | undefined,
  connections: ReadonlyArray<Pick<AzureInteractiveConnectionV1, 'subscriptions'>>): string {
  const id = subscriptionId?.trim();
  if (!id) return 'Subscription not recorded';
  for (const connection of connections) {
    const name = connection.subscriptions.find(item => item.id.toLowerCase() === id.toLowerCase())?.name.trim();
    if (name) return name;
  }
  return `Subscription ${id.slice(0, 8)}…`;
}

/**
 * At most `max` UTF-16 units — the unit the 80-character name limit is checked in (`string.length`, as the wizard's
 * nameError does) — without ever splitting a character that takes two units.
 */
export const fitLength = (value: string, max: number) => {
  let out = '';
  for (const character of value) { if (out.length + character.length > max) break; out += character; }
  return out;
};

/**
 * The name offered for a new connection: what it covers, not just the subscription. Azure names a first
 * subscription "Azure subscription 1"; offering only that made a second connection on another resource group
 * collide with the first and end up as "Azure subscription 2" — a subscription that does not exist.
 *
 * Within `max` characters the RESOURCE GROUP is kept and the subscription part is shortened first: a cut from the
 * end would drop exactly the part that tells two connections on one subscription apart (independent review,
 * 2026-10-07). A group name that alone fills the budget is the whole name.
 */
export function describeAzureTarget(subscriptionName: string, resourceGroup?: string | null, limit = 80): string {
  const max = Number.isFinite(limit) ? Math.max(0, limit) : 0; // a negative or non-numeric limit means "nothing fits"
  const subscription = subscriptionName.trim() || 'Azure subscription';
  const group = resourceGroup?.trim() || 'all resource groups';
  const suffix = ` · ${group}`;
  const full = `${subscription}${suffix}`;
  if (full.length <= max) return full;
  const room = max - suffix.length - 1; // one unit for the ellipsis
  return room < 1 ? fitLength(group, max) : `${fitLength(subscription, room).trimEnd()}…${suffix}`;
}
