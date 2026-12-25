import { Alert, List, Stack, Text } from '@mantine/core';
import {
  EXPRESS_BUNDLE_LINES, providerResultLine,
  type DiscoveryResultV1, type ExpressGrantPreviewV2, type ExpressGrantPreviewV3, type ExpressProviderJournalEntryV1, type ExpressProviderResultV1,
} from '@idlezero/contracts';
import { ALERT_A11Y } from './alert-a11y';

/**
 * GRANT-1 W5 (design/OAUTH-EXPRESS-CONNECT-DESIGN.md, approved 2026-10-08) — the screens say exactly what an express
 * connection grants, in plain words generated from the manifest the server sent, never from a hand-written summary.
 *
 * The pre-GRANT-1 card said "Create, start, stop and delete virtual machines; resize or rebuild them. Read their disk
 * and network details." while the role behind it could not create a machine at all. Every line below comes from the
 * preview's own bundle keys through `EXPRESS_BUNDLE_LINES`, so the words cannot drift from what is granted.
 */

/** Only a manifest-v2 (`v: 3`) preview can be confirmed; the server refuses an older one (its digest is recomputed). */
export function isCurrentPreview(preview: ExpressGrantPreviewV2 | ExpressGrantPreviewV3 | null | undefined): preview is ExpressGrantPreviewV3 {
  return !!preview && preview.v === 3;
}

/** One plain line per granted bundle. A key this page does not know is shown as such, never silently dropped. */
export function previewBundleLines(keys: readonly string[]): string[] {
  const lines = EXPRESS_BUNDLE_LINES as Readonly<Record<string, string>>;
  return keys.map(key => lines[key] ?? `A permission group this page cannot describe (${key}) — see the full action list below.`);
}

/** What approving can cost, said at approval time (DOMAIN §3: a stopped machine is not free). */
export const COST_LINE = 'Some of these actions cost money: creating machines, disks, public IPs, snapshots and Bastion. The app spends only when this app’s administrators have turned spending on, and a stopped machine still bills for its disk and public IP.';
/**
 * The resource group's whole blast radius — what Azure lets the role do to things the app did NOT create. Azure cannot
 * limit these deletes and writes to the app's own resources; only the app's provenance checks do (design §Threat model).
 */
export const SHARED_GROUP_WARNING = 'Inside this resource group Azure lets these roles do more than the app does: delete or change machines the app did not create; delete disks, network cards, public IPs, security groups and snapshots; open inbound rules on any network security group; change virtual networks and subnets; rewrite tags on any resource; and copy another machine’s disk through a snapshot, which reads its data. The app only touches what it created, but that is the app’s own check — use a resource group that holds only this app’s machines.';
export const RUN_CODE_WARNING = 'Creating machines and changing disks are powerful even without running commands: whoever holds this access could run code in machines of this resource group.';
/** The resource-group picker (owner answer SCOPE=RG): what to choose, and what to do when there is nothing to choose. */
export const PICK_OWN_GROUP = 'Choose a resource group that holds only this app’s machines.';
export const NO_RESOURCE_GROUP = 'This connection needs a resource group of its own. Create an empty resource group for this app in the Azure portal, then read subscriptions again.';
/** Said on EVERY approval surface (owner flow, administrator page): nothing earlier is removed, and the identity is shared. */
export const RETAINED_DISCLOSURE = 'Previously granted roles and assignments are retained; this application identity may also serve other connections.';

/**
 * ONE rule for whether discovery lets this signer confirm the grant (5W1-B1): `admin-required` blocks it, `unknown` only
 * warns. The reason is written for whoever is reading — the owner can create a link for another administrator; the
 * administrator on the private link page cannot, and is told what they can do instead.
 */
export function grantPermissionNotice(discovery: DiscoveryResultV1 | null | undefined, audience: 'owner' | 'guest'): { blocked: boolean; text: string } | null {
  if (!discovery?.subscriptionId || discovery.signerCanAssignRoles) return null;
  const why = '(the read-only subscription role is assigned there)';
  if (discovery.grantPermissionStatus === 'admin-required') return { blocked: true, text: audience === 'owner'
    ? `Your Microsoft account cannot create and assign the required roles at subscription scope ${why}. Create a link below for an Azure administrator to finish.`
    : `Your Microsoft account cannot create and assign the required roles at subscription scope ${why}, so this page cannot grant them. Ask the person who sent you this link to send a new one to an administrator who can.` };
  return { blocked: false, text: audience === 'owner'
    ? `Azure has not confirmed permission to create and assign the required roles at subscription scope ${why}. An administrator may need to finish this step.`
    : `Azure has not confirmed permission to create and assign the required roles at subscription scope ${why}. If the grant is refused, ask the person who sent you this link to send a new one to an administrator who can.` };
}

export const OUT_OF_DATE_PREVIEW = 'This review is out of date — read available subscriptions again to review the current permissions.';
const resourceGroupOf = (scope: string) => /\/resourceGroups\/([^/]+)$/i.exec(scope)?.[1] ?? scope;

/** The review card's body (heading, grouped lines, providers, warnings, retained roles, full action list). */
export function ExpressGrantPreviewBody({ preview, subscriptionLabel, showIdentity = true }: {
  preview: ExpressGrantPreviewV2 | ExpressGrantPreviewV3;
  /** The subscription's display name when the page knows it; the id otherwise. */
  subscriptionLabel?: string;
  showIdentity?: boolean;
}) {
  const actions = <details><summary>Requested operations and application identity</summary>
    <Text size="xs" style={{overflowWrap:'anywhere'}}>Machine scope: {preview.scope}</Text>
    <Text size="xs" style={{overflowWrap:'anywhere'}}>{isCurrentPreview(preview) ? 'Subscription scope' : 'Cost scope'}: {preview.costScope}</Text>
    {showIdentity&&<Text size="xs" style={{overflowWrap:'anywhere'}}>Directory: {preview.tenantId}</Text>}
    {showIdentity&&<Text size="xs" style={{overflowWrap:'anywhere'}}>Application: {preview.clientId}</Text>}
    {isCurrentPreview(preview)&&<Text size="xs" style={{overflowWrap:'anywhere'}}>Roles: {preview.machineRole.name} · {preview.subscriptionRole.name}</Text>}
    <Text size="xs" style={{overflowWrap:'anywhere'}}>{[...preview.machineActions,...preview.costActions].join(', ')}</Text>
  </details>;
  if (!isCurrentPreview(preview)) return <>
    <Text fw={500}>Review the requested Azure roles</Text>
    <Text size="sm" style={{overflowWrap:'anywhere'}}>Machine access: {preview.scope}</Text>
    <Text size="sm" style={{overflowWrap:'anywhere'}}>Cost and quota read access: {preview.costScope}</Text>
    <Text size="sm">{RETAINED_DISCLOSURE}</Text>
    {actions}
  </>;
  const rg = resourceGroupOf(preview.scope);
  const subscription = subscriptionLabel ?? preview.subscriptionId;
  return <>
    <Text fw={500}>Review the Azure permissions this connection grants</Text>
    <div>
      <Text size="sm" fw={600}>Inside {rg}</Text>
      <List size="sm" spacing={2} aria-label={`Granted inside ${rg}`}>{previewBundleLines(preview.machineBundles).map(line=><List.Item key={line}>{line}</List.Item>)}</List>
    </div>
    <div>
      <Text size="sm" fw={600}>Across the subscription (read-only, plus the spot capacity score)</Text>
      <List size="sm" spacing={2} aria-label="Granted across the subscription">{previewBundleLines(preview.subscriptionBundles).map(line=><List.Item key={line}>{line}</List.Item>)}</List>
      <Text size="xs" c="dimmed" style={{overflowWrap:'anywhere'}}>This covers the whole subscription {subscription}, including resources outside {rg}.</Text>
    </div>
    <Text size="sm">Resource providers to register: {preview.providers.join(', ')} — subscription-wide, free; the app never unregisters them.</Text>
    <Text size="sm">{COST_LINE}</Text>
    <Alert color="yellow" title="What Azure lets these roles do" {...ALERT_A11Y}>
      <Stack gap={4}>
        <Text size="sm">{SHARED_GROUP_WARNING}</Text>
        <Text size="sm">{RUN_CODE_WARNING}</Text>
      </Stack>
    </Alert>
    {preview.retainedBeyondCurrent.length>0&&<Text size="sm" style={{overflowWrap:'anywhere'}}>An earlier role on this subscription still grants: {preview.retainedBeyondCurrent.join(', ')}. It is not removed; an administrator may remove it in Azure.</Text>}
    <Text size="sm">{RETAINED_DISCLOSURE}</Text>
    {actions}
  </>;
}

/**
 * The ADVISORY half of discovery (W3): whether each provider the manifest needs is registered and whether the signer
 * may register it. It never blocks the grant — only `grantPermissionStatus` does — and an unreadable state is never
 * reported as "not registered".
 */
const FINISH_LATER = 'an Owner or Contributor on the subscription can usually finish the registration in the Azure portal; this app then notices it on its next account check.';
/**
 * `rolesBlocked`: discovery also says this signer cannot create and assign the roles (`admin-required`). The advisory then
 * must not promise that "the roles will still be granted" — this signer cannot grant them (round 7W sweep).
 */
export function providerAdvisoryLine(entry: NonNullable<DiscoveryResultV1['providerRegistration']>[number], rolesBlocked = false): string | null {
  const ns = entry.namespace;
  if (entry.observedState === 'Registered' || entry.observedState === 'Registering') return null;
  if (entry.observedState === 'Unregistering') return `${ns} is being unregistered by someone in Azure; the app leaves it alone.`;
  if (entry.mayRegister === 'unknown') return `Could not check whether you may register ${ns}.`;
  if (entry.mayRegister !== 'no') return null; // registered during the grant; the review lists it
  const roles = rolesBlocked ? 'it cannot grant the roles either' : 'the roles will still be granted';
  return entry.observedState === 'NotRegistered'
    ? `${ns} is not registered and your Microsoft account may not register it: ${roles}; ${FINISH_LATER}`
    : `Azure did not report whether ${ns} is registered, and your Microsoft account may not register it: ${roles}; if it is needed, ${FINISH_LATER}`;
}

export function ExpressProviderAdvisory({ discovery }: { discovery: DiscoveryResultV1 | null | undefined }) {
  const blocked = discovery?.grantPermissionStatus === 'admin-required';
  const lines = (discovery?.providerRegistration ?? []).map((entry) => providerAdvisoryLine(entry, blocked)).filter((line): line is string => !!line);
  if (!lines.length) return null;
  return <Stack gap={2} role="group" aria-label="Resource provider registration">{lines.map(line=><Text key={line} size="sm">{line}</Text>)}</Stack>;
}

/** One line per provider result after a grant (W3), from the contract's own sentence — never re-derived here. */
export function ExpressProviderResults({ providers }: { providers: readonly ExpressProviderResultV1[] | null | undefined }) {
  if (!providers?.length) return null;
  return <Stack gap={2} role="group" aria-label="Azure resource provider results">
    <Text size="sm" fw={600}>Azure resource providers</Text>
    {providers.map(result=><Text key={result.namespace} size="sm">{providerResultLine(result)}</Text>)}
  </Stack>;
}

const DISPATCH: Record<ExpressProviderJournalEntryV1['dispatch'], string> = {
  none: 'No registration request sent', sent: 'Registration request sent', 'sent-outcome-unknown': 'Registration request sent; no answer arrived',
};
/** A recorded time that cannot be parsed is shown as recorded, never formatted into "Invalid Date" or a crash. */
const recorded = (at: string) => { const ms = Date.parse(at); return Number.isFinite(ms) ? new Date(ms).toLocaleString() : at; };

/** Provider steps from `operation.providerJournal` — rendered on their own, never merged into the role journal. */
export function ExpressProviderJournal({ entries }: { entries: readonly ExpressProviderJournalEntryV1[] | null | undefined }) {
  if (!entries?.length) return null;
  return <Stack gap="sm">
    <Text size="sm" fw={600}>Resource provider steps</Text>
    {entries.map((entry,index)=><div key={`${entry.namespace}:${entry.at}:${index}`} role="group" aria-label={`Provider step ${index+1}`}>
      <Text size="sm">{providerResultLine(entry)}</Text>
      <Text size="xs" c="dimmed">{DISPATCH[entry.dispatch] ?? 'Registration request state not recorded'} · {entry.observedBy === 'app' ? 'read with the app’s own access' : 'read with the administrator’s sign-in'}</Text>
      <Text size="xs" c="dimmed">Recorded <time dateTime={entry.at}>{recorded(entry.at)}</time></Text>
    </div>)}
  </Stack>;
}
