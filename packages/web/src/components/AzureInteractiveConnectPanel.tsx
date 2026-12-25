import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Badge, Button, Card, Group, Select, Stack, Text, TextInput } from '@mantine/core';
import type { AzureDirectoryHistoryV1, AzureInteractiveConnectionV1, AzureInteractiveDiscoveryV1, AzureInteractiveVmV1 } from '@idlezero/contracts';
import { api, type MtAccount } from '../api';
import { interactiveReadiness, stateForStatus, type ReadinessProbe } from '../lib/interactiveReadiness';
import { AzureDirectoryFields, azureDirectoryError } from './AzureDirectoryFields';
import { automationFor, describeAzureTarget, fitLength } from '../ui-model/azureTarget';

// Slash cannot occur in an Azure resource-group name, so this value cannot hide a real group.
const ALL_GROUPS = '__all_visible_resource_groups__/';
const message = (error: unknown, fallback = 'Azure request failed') => error instanceof Error ? error.message : fallback;
const directoryName = (connection: AzureInteractiveConnectionV1) => connection.tenants.find(t => t.id === connection.tenantId)?.name ?? connection.tenantId;
const connectionLabel = (connection: AzureInteractiveConnectionV1) => `${connection.name || directoryName(connection)} · ${connection.id.slice(-8)}${connection.scope ? '' : ' (setup needed)'}`;
const nameError = (name: string) => !name.trim() ? 'Enter a connection name.' : name.trim().length > 80 || [...name].some(character => character.charCodeAt(0) < 32 || (character.charCodeAt(0) >= 127 && character.charCodeAt(0) <= 159)) ? 'Use 1–80 characters without control characters.' : undefined;
// Same 80-unit cut as the descriptive name, so no suggestion ends in half of a two-unit character.
const cleanName = (value: string) => fitLength([...value].filter(character => character.charCodeAt(0) >= 32 && !(character.charCodeAt(0) >= 127 && character.charCodeAt(0) <= 159)).join('').trim(), 80) || 'My Azure connection';
const directoryId = (value: string | null | undefined) => {
  const canonical = value?.trim().toLowerCase();
  return canonical && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(canonical) && !azureDirectoryError(canonical) ? canonical : '';
};
// Names are not identifiers: Microsoft directories can share a name or imitate another rendered label.
const distinctDirectoryLabels = (options: Array<{ value: string; label: string }>) => {
  const withId = (item: { value: string; label: string }) => ({ ...item, label: `${item.label} · ${item.value}` });
  const labelled = options.map(item => options.some(other => other.value !== item.value && other.label.toLowerCase() === item.label.toLowerCase()) ? withId(item) : item);
  return new Set(labelled.map(item => item.label.toLowerCase())).size === options.length ? labelled : options.map(withId);
};
const latestCredentials = (current: AzureInteractiveConnectionV1, incoming: AzureInteractiveConnectionV1, allowRecovery = false) => {
  const currentVersion = current.credentialVersion;
  const incomingVersion = incoming.credentialVersion;
  // Configure may have refreshed credentials on the server before a later renewal was refused. Its delayed
  // response cannot undo the refusal, even if its revision is newer than the last revision this UI observed.
  const terminal = current.authorizationStatus === 'reauth-required' && !current.canRenew;
  const preserveRefusal = terminal && !allowRecovery && !(incoming.authorizationStatus === 'reauth-required' && !incoming.canRenew);
  const keepCurrent = preserveRefusal || (currentVersion !== undefined
    ? incomingVersion === undefined || incomingVersion < currentVersion || (incomingVersion === currentVersion && current.authorizationStatus === 'reauth-required' && !current.canRenew)
    : incomingVersion === undefined && current.authorizationStatus !== 'reauth-required' && incoming.authorizationStatus !== 'reauth-required' && Date.parse(incoming.expiresAt) < Date.parse(current.expiresAt));
  const latest = keepCurrent ? current : incoming;
  return { expiresAt: latest.expiresAt, canRenew: latest.canRenew, authorizationStatus: latest.authorizationStatus, sessionExpiresAt: latest.sessionExpiresAt, credentialVersion: latest.credentialVersion };
};
export type AzureConnectionStep = 'connect' | 'resources' | 'review' | 'done' | 'directory' | 'discovery';
type Step = AzureConnectionStep;
export interface AzureConnectionWizardState {
  step: Step;
  selected?: AzureInteractiveConnectionV1;
  name: string;
  subscription: string | null;
  resourceGroup?: string;
  busy: boolean;
}
export interface AzureInteractiveListState {
  status: 'loading' | 'ready' | 'error';
  enabled: boolean;
  connections: readonly AzureInteractiveConnectionV1[];
}
export interface AzureAutomationSelection {
  connection: string;
  name: string;
}
type AutomationAccount = Pick<MtAccount, 'cloud' | 'name' | 'azureTenantId' | 'source' | 'subscriptionId' | 'scopeRg'>;
/**
 * The ONE name suggestion, used by the wizard and by "Continue to review" (ACCOUNTS-CLARITY): name what the connection
 * covers once the resource group is chosen. The bare subscription name made a second connection on the same
 * subscription collide with the first and become "Azure subscription 2", a subscription that does not exist.
 */
const suggestedName = (connection: AzureInteractiveConnectionV1, subscription: string, group: string | null) => {
  const subscriptionName = connection.subscriptions.find(item => item.id === subscription)?.name ?? directoryName(connection);
  return cleanName(group === null ? subscriptionName : describeAzureTarget(subscriptionName, group === ALL_GROUPS ? undefined : group));
};
// The one shared scope rule (ui-model/azureTarget): the account list uses it to link a sign-in to its automation account.
const existingAutomation = (accounts: ReadonlyArray<AutomationAccount>, tenantId?: string, scope?: AzureInteractiveConnectionV1['scope']) =>
  !!automationFor(accounts, tenantId, scope);
interface PanelProps {
  accounts?: ReadonlyArray<AutomationAccount>;
  accountsStatus?: 'loading' | 'ready' | 'error';
  onConnectionsChange?: (state: AzureInteractiveListState) => void;
  selectionRequest?: { id: string; requestId: number } | null;
  onEnableAutomation?: (selection: AzureAutomationSelection) => void;
  wizard?: boolean;
  visible?: boolean;
  startRequest?: number;
  onWizardStateChange?: (state: AzureConnectionWizardState) => void;
}
const canEnableAutomation = (connection: AzureInteractiveConnectionV1 | undefined) => !!connection?.name && !!connection.scope
  && connection.authorizationStatus !== 'reauth-required' && Date.parse(connection.expiresAt) > Date.now()
  && (!connection.sessionExpiresAt || Date.parse(connection.sessionExpiresAt) > Date.now());
const probeFrom = (error: unknown): ReadinessProbe => {
  const details = error as { status?: unknown; code?: unknown } | null;
  return { state: stateForStatus(typeof details?.status === 'number' ? details.status : 0, typeof details?.code === 'string' ? details.code : undefined), at: new Date().toISOString(), detail: error instanceof Error ? error.message : undefined };
};

/** Personal, session-only Azure access. Each saved scope belongs to one opaque connection, not to its tenant. */
export function AzureInteractiveConnectPanel({ accounts = [], accountsStatus = 'ready', onConnectionsChange, selectionRequest, onEnableAutomation, wizard = false, visible = true, startRequest = 0, onWizardStateChange }: PanelProps = {}) {
  const [statusLoaded, setStatusLoaded] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusRetry, setStatusRetry] = useState(0);
  const [enabled, setEnabled] = useState(false);
  const [connections, setConnections] = useState<AzureInteractiveConnectionV1[]>([]);
  const [connection, setConnection] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  // Edited ≠ touched: leaving the field shows its validation (touched) but is not a name the person chose, so the
  // suggestion keeps following the resource group until they actually type (ACCOUNTS-CLARITY review, round 3).
  const [nameEdited, setNameEdited] = useState(false);
  const [subscription, setSubscription] = useState<string | null>(null);
  const [group, setGroup] = useState<string | null>(null);
  const [groups, setGroups] = useState<Array<{ name: string }>>([]);
  const [groupsState, setGroupsState] = useState<'idle' | 'loading' | 'loaded' | 'failed'>('idle');
  const [groupsError, setGroupsError] = useState<string | null>(null);
  const [groupsRetry, setGroupsRetry] = useState(0);
  const [directoryRequired, setDirectoryRequired] = useState(false);
  const [automaticDiscovery, setAutomaticDiscovery] = useState(false);
  const [discovery, setDiscovery] = useState<AzureInteractiveDiscoveryV1 | null>(null);
  const [discoveredDirectory, setDiscoveredDirectory] = useState<string | null>(null);
  // A URL hint is input, never evidence of access and never a reason to start authorization automatically.
  const [linkedDirectory, setLinkedDirectory] = useState(() => directoryId(new URLSearchParams(window.location.search).get('azure_directory')));
  const [initialDirectory, setInitialDirectory] = useState(linkedDirectory);
  const [chosenDirectoryHint, setChosenDirectoryHint] = useState<{ value: string; label: string } | null>(null);
  const [manualDirectory, setManualDirectory] = useState(!!linkedDirectory);
  const [directoryHistory, setDirectoryHistory] = useState<AzureDirectoryHistoryV1>();
  const [historyLoading, setHistoryLoading] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showAccountSwitch, setShowAccountSwitch] = useState(false);
  const historyEpoch = useRef(0);
  const initialLink = useRef(linkedDirectory);
  const [step, setStep] = useState<Step>('connect');
  const stepRef = useRef(step);
  stepRef.current = step;
  const [otherDirectory, setOtherDirectory] = useState<string | null>(null);
  const [directoryBack, setDirectoryBack] = useState<Step>('done');
  const [hasMetricAttempt, setHasMetricAttempt] = useState(false);
  const [vms, setVms] = useState<AzureInteractiveVmV1[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [readiness, setReadiness] = useState<{ list?: ReadinessProbe; power?: ReadinessProbe }>({});
  const [renewing, setRenewing] = useState<ReadonlySet<string>>(new Set());
  const [renewalErrors, setRenewalErrors] = useState<Record<string, string>>({});
  const mounted = useRef(true);
  const epoch = useRef(0);
  const selectedId = useRef<string | null>(null);
  const connectionsRef = useRef(connections);
  connectionsRef.current = connections;
  const busyRef = useRef(false);
  const metricContext = useRef<string | null>(null);
  const metricId = useRef<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const lastSelectionRequest = useRef<number | null>(null);
  const renewals = useRef(new Map<string, Promise<void>>());
  const nextAutomaticRenewal = useRef(new Map<string, number>());
  const expiredRestartAttempts = useRef(new Map<string, string>());
  const pendingAutomation = useRef<{ connection: string; epoch: number } | null>(null);

  useEffect(() => {
    const pending = pendingAutomation.current;
    if (!pending) return;
    pendingAutomation.current = null;
    if (!mounted.current || epoch.current !== pending.epoch || selectedId.current !== pending.connection) return;
    // Read the committed merge, including a renewal refusal queued in the same render as configure.
    const saved = connections.find(item => item.id === pending.connection);
    if (accountsStatus !== 'ready' || existingAutomation(accounts, saved?.tenantId, saved?.scope)) {
      setNotice('Review the existing automation accounts below before starting another connection.'); return;
    }
    if (canEnableAutomation(saved)) onEnableAutomation?.({ connection: saved!.id, name: saved!.name! });
    else setError('Reconnect or renew Microsoft access before continuing to permissions. Your saved name and resources are kept.');
  }, [connections, onEnableAutomation, accounts, accountsStatus]);

  const renewAccess = useCallback((id: string, automatic = false): Promise<void> => {
    const inFlight = renewals.current.get(id);
    if (inFlight) return inFlight;
    const existing = connectionsRef.current.find(item => item.id === id);
    if (!existing?.canRenew || (existing.sessionExpiresAt && Date.parse(existing.sessionExpiresAt) <= Date.now()) || !api.azureInteractive.renew) return Promise.resolve();
    if (automatic && (document.visibilityState !== 'visible' || (nextAutomaticRenewal.current.get(id) ?? 0) > Date.now())) return Promise.resolve();
    nextAutomaticRenewal.current.set(id, Date.now() + 30_000);
    setRenewing(items => new Set(items).add(id));
    setRenewalErrors(items => { const next = { ...items }; delete next[id]; return next; });
    const pending = (async () => {
      try {
        const updated = await api.azureInteractive.renew(id);
        if (updated.id !== id) throw new Error('Microsoft renewal returned a different connection. Try again.');
        if (mounted.current) setConnections(items => items.map(item => item.id !== id ? item : { ...item, ...latestCredentials(item, updated, true) }));
      } catch (failure) {
        const current = connectionsRef.current.find(item => item.id === id);
        if (!mounted.current || !current) return;
        const details = failure as { status?: number; code?: string };
        const unavailable = details?.status === 403 && details.code === 'azure-connection-unavailable';
        const terminal = details?.code === 'azure-reauth-required' || unavailable;
        // A newer configure response does not disprove a terminal renewal denial: configure may have
        // renewed first, then this request invalidated that credential. Only stale transient errors drop.
        if (!terminal && existing.credentialVersion !== undefined && current.credentialVersion !== undefined && current.credentialVersion > existing.credentialVersion) return;
        if (terminal) setConnections(items => items.map(item => item.id === id ? { ...item, expiresAt: new Date(0).toISOString(), canRenew: false, authorizationStatus: 'reauth-required' } : item));
        setRenewalErrors(items => ({ ...items, [id]: unavailable ? 'The previous connection session is no longer available. Reconnect to this directory, then review its name and resources.' : terminal ? 'Microsoft requires you to reconnect this account. Your saved name and resource scope are kept.' : `Could not renew Microsoft access: ${message(failure)}. Retry renewal.` }));
      } finally {
        renewals.current.delete(id);
        if (mounted.current) setRenewing(items => { const next = new Set(items); next.delete(id); return next; });
      }
    })();
    renewals.current.set(id, pending);
    return pending;
  }, []);

  // Changing a selection or its draft synchronously invalidates all VM, save and error responses.
  const invalidate = useCallback(() => {
    epoch.current += 1;
    setVms([]); setReadiness({}); setNotice(null); setError(null);
  }, []);
  const selectConnection = useCallback((id: string | null, items: AzureInteractiveConnectionV1[]) => {
    invalidate();
    const selected = items.find(item => item.id === id);
    selectedId.current = selected?.id ?? null;
    setConnection(selected?.id ?? null); setName(selected?.name ?? ''); setNameTouched(false); setNameEdited(false);
    setSubscription(selected?.scope?.subscriptionId ?? (selected?.subscriptions.length === 1 ? selected.subscriptions[0].id : null));
    setGroup(selected?.scope ? selected.scope.resourceGroup ?? ALL_GROUPS : null);
    setGroups([]); setGroupsState('idle'); setGroupsError(null); setGroupsRetry(value => value + 1);
    setStep(selected ? selected.scope && selected.name ? 'done' : 'resources' : 'connect');
    setOtherDirectory(null);
    if (metricContext.current) try {
      const key = `azure-interactive-selection:${metricContext.current}`;
      if (selected) sessionStorage.setItem(key, selected.id); else sessionStorage.removeItem(key);
    } catch { /* Selection restoration is optional when browser storage is unavailable. */ }
  }, [invalidate]);
  const lastStartRequest = useRef(0);
  useEffect(() => {
    if (!statusLoaded || !startRequest || startRequest === lastStartRequest.current) return;
    lastStartRequest.current = startRequest;
    invalidate(); setStep('connect'); setDirectoryRequired(false); setDiscovery(null);
  }, [startRequest, statusLoaded, invalidate]);
  useEffect(() => { if (!visible) invalidate(); }, [visible, invalidate]);
  const rememberMetricAttempt = (id?: string) => {
    if (!id || !/^[0-9a-f]{48}$/.test(id)) return;
    metricId.current = id; setHasMetricAttempt(true);
    if (metricContext.current) try { sessionStorage.setItem(`azure-interactive-attempt:${metricContext.current}`, id); } catch { /* browser policy */ }
  };

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; epoch.current += 1; };
  }, []);
  useEffect(() => {
    if (!discovery || step !== 'discovery') return;
    const timer = window.setTimeout(() => {
      invalidate(); setDiscovery(null); setDiscoveredDirectory(null); setStep('connect');
      setError('This Azure directory selection expired. Start a new Microsoft connection.');
    }, Math.max(0, Date.parse(discovery.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [discovery, step, invalidate]);
  useEffect(() => {
    if (!statusLoaded || !enabled || statusError) return;
    const poll = () => {
      if (document.visibilityState !== 'visible') return;
      for (const item of connectionsRef.current) {
        if (item.canRenew && Date.parse(item.expiresAt) <= Date.now() + 60_000) void renewAccess(item.id, true);
      }
    };
    poll();
    const timer = window.setInterval(poll, 30_000);
    document.addEventListener('visibilitychange', poll);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', poll); };
  }, [statusLoaded, enabled, statusError, renewAccess]);
  useEffect(() => {
    onConnectionsChange?.({ status: !statusLoaded ? 'loading' : statusError ? 'error' : 'ready', enabled, connections: enabled ? connections : [] });
  }, [onConnectionsChange, statusLoaded, statusError, enabled, connections]);
  useEffect(() => {
    if (!selectionRequest || !statusLoaded || statusError || !enabled || lastSelectionRequest.current === selectionRequest.requestId) return;
    lastSelectionRequest.current = selectionRequest.requestId;
    // The parent request is only a navigation hint, never a source of account metadata or authorization.
    if (!connections.some(item => item.id === selectionRequest.id)) return;
    selectConnection(selectionRequest.id, connections);
    setDirectoryRequired(false);
    const url = new URL(window.location.href);
    url.searchParams.delete('azure_connection'); url.searchParams.delete('azure_connection_id');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    panelRef.current?.focus({ preventScroll: true });
    panelRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, [selectionRequest, statusLoaded, statusError, enabled, connections, selectConnection]);
  useEffect(() => {
    let active = true;
    if (!api.azureInteractive) { setStatusLoaded(true); return; }
    setStatusError(null);
    void api.azureInteractive.status().then(status => {
      if (!active) return;
      setStatusLoaded(true); setEnabled(status.enabled); setConnections(status.connections); setDirectoryHistory(status.directoryHistory);
      setAutomaticDiscovery(status.discovery?.configured === true);
      let previousSelection: string | null = null;
      if (status.metricContext && /^[0-9a-f]{64}$/.test(status.metricContext)) {
        metricContext.current = status.metricContext;
        try {
          const savedAttempt = sessionStorage.getItem(`azure-interactive-attempt:${status.metricContext}`);
          metricId.current = savedAttempt && /^[0-9a-f]{48}$/.test(savedAttempt) ? savedAttempt : null;
          setHasMetricAttempt(!!metricId.current);
          previousSelection = sessionStorage.getItem(`azure-interactive-selection:${status.metricContext}`);
        } catch { /* browser policy */ }
      }
      const params = new URLSearchParams(window.location.search);
      const outcome = params.get('azure_connection');
      const returnedId = params.get('azure_connection_id');
      // Callback IDs are untrusted hints; only actor-owned entries returned by status can be selected.
      const id = outcome === 'connected'
        ? status.connections.find(item => item.id === returnedId)?.id ?? status.connections[0]?.id
        : status.connections.find(item => item.id === previousSelection)?.id ?? status.connections[0]?.id;
      selectConnection(id ?? null, status.connections);
      if (initialLink.current && outcome !== 'connected') setStep('connect');
      if (outcome === 'connected') {
        const url = new URL(window.location.href);
        url.searchParams.delete('azure_connection'); url.searchParams.delete('azure_connection_id'); url.searchParams.delete('azure_discovery_id');
        window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
      }
      const remedies: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
        refused: 'Microsoft refused the connection. Your account may not have access to this directory — try another directory, or ask whoever administers it.',
        expired: 'The Microsoft sign-in expired or was cancelled before it finished. Press “Connect Microsoft” and complete it in one go.',
        browser: 'The return from Microsoft arrived in a different browser session than the one that started it. Start again in this browser, in a single window.',
        failed: 'Microsoft connection did not finish. Please try again.',
        'discovery-empty': 'Microsoft authorization completed, but Azure returned no accessible subscriptions or other directories. Check that this Microsoft account has access to an Azure subscription, or connect a different account.',
        'discovery-failed': 'Azure directory discovery could not finish. No connection was added. Try again; if Microsoft denies access, ask your administrator to check access for this application.',
      });
      setDirectoryRequired(outcome === 'directory-required');
      if (outcome && outcome !== 'connected') setStep('connect');
      if (outcome && outcome !== 'connected' && outcome !== 'directory-required') setError(remedies[outcome] ?? remedies.failed);
      if (outcome === 'directory-selection-required') {
        const pendingId = params.get('azure_discovery_id');
        const pending = (status.discovery?.pending ?? []).filter(item => Date.parse(item.expiresAt) > Date.now());
        // URL state is a selection hint only. Never substitute another tab's attempt for an absent/expired ID.
        const returned = pendingId ? pending.find(item => item.id === pendingId) : pending.length === 1 ? pending[0] : undefined;
        setDiscovery(returned ?? null); setDiscoveredDirectory(null);
        if (returned) { rememberMetricAttempt(returned.metricAttemptId); setStep('discovery'); setError(null); }
        else setError('This Azure directory selection expired or is no longer available. Start a new Microsoft connection.');
      }
    }).catch(failure => { if (active) { setStatusLoaded(true); setStatusError(message(failure, 'Could not check Microsoft connections')); } });
    return () => { active = false; };
  }, [selectConnection, statusRetry]);

  // Do not reset the saved resource group when discovery begins or finishes.
  useEffect(() => {
    let active = true;
    setGroups([]); setGroupsError(null);
    if (!connection || !subscription) { setGroupsState('idle'); return; }
    setGroupsState('loading');
    void api.azureInteractive.groups(connection, subscription).then(result => {
      if (active) {
        setGroups(result); setGroupsState('loaded');
        // A single real group is a useful default; the subscription-wide choice is always explicit.
        if (result.length === 1) setGroup(previous => previous ?? result[0].name);
      }
    }).catch(failure => {
      if (active) { setGroupsState('failed'); setGroupsError(message(failure, 'Could not read resource groups')); }
    });
    return () => { active = false; };
  }, [connection, subscription, groupsRetry]);

  const selected = connections.find(item => item.id === connection);
  const sessionEnded = !!selected?.sessionExpiresAt && Date.parse(selected.sessionExpiresAt) <= Date.now();
  const requiresReauthorization = sessionEnded || (selected?.authorizationStatus === 'reauth-required' && !selected.canRenew);
  // Routing hints from this workspace, session, or private verified history. None authorizes Azure access.
  const directoryNames = new Map<string, Set<string>>();
  const addDirectory = (id: string | null | undefined, label: string) => {
    const canonical = directoryId(id);
    if (!canonical) return;
    const labels = directoryNames.get(canonical) ?? new Set<string>();
    if (label.trim()) labels.add(label.trim());
    directoryNames.set(canonical, labels);
  };
  const rememberedDirectories = directoryHistory?.available ? [...new Map(directoryHistory.directories.filter(item => directoryId(item.id)).map(item => [directoryId(item.id), { ...item, id: directoryId(item.id) }])).values()] : [];
  const rememberedOptions = distinctDirectoryLabels(rememberedDirectories.map(item => ({ value: item.id, label: item.name || 'Azure directory' })));
  for (const item of rememberedDirectories) addDirectory(item.id, item.name);
  for (const account of accounts) if (account.cloud === 'azure') addDirectory(account.azureTenantId, account.name);
  for (const item of connections) {
    addDirectory(item.tenantId, item.name || directoryName(item));
    for (const tenant of item.tenants) addDirectory(tenant.id, tenant.name);
  }
  const directoryChoices = [...directoryNames].map(([value, labels]) => {
    const names = [...labels].filter(label => label.toLowerCase() !== value);
    return { value, label: names.length ? `${names.slice(0, 2).join(' / ')}${names.length > 2 ? ` (+${names.length - 2})` : ''}` : value };
  });
  // A refreshed workspace suggestion list must never hide or relabel the destination the user selected.
  // It remains a routing hint only; Microsoft still checks the user's access when they continue.
  if (!manualDirectory && directoryChoices.length > 0 && chosenDirectoryHint?.value === initialDirectory.trim().toLowerCase() && !directoryChoices.some(item => item.value === chosenDirectoryHint.value)) {
    directoryChoices.push({ ...chosenDirectoryHint, label: `${chosenDirectoryHint.label} (previously selected)` });
  }
  const directoryOptions = distinctDirectoryLabels(directoryChoices);
  const explicitDirectoryReady = !!initialDirectory.trim() && !azureDirectoryError(initialDirectory);
  const destination = initialDirectory.trim().toLowerCase() || (!automaticDiscovery && !manualDirectory && directoryRequired && directoryOptions.length === 1 ? directoryOptions[0].value : '');
  const alternativeDirectories = [...new Map((selected?.tenants ?? []).filter(tenant => tenant.id.toLowerCase() !== selected?.tenantId.toLowerCase()).map(tenant => [tenant.id.toLowerCase(), tenant])).values()];
  const resourceGroup = group && group !== ALL_GROUPS ? group : undefined;
  const automationExists = existingAutomation(accounts, selected?.tenantId, subscription ? { subscriptionId: subscription, ...(resourceGroup ? {resourceGroup} : {}) } : undefined);
  const dirty = !selected?.name || !selected.scope || name.trim() !== selected.name || subscription !== selected.scope.subscriptionId || group === null || resourceGroup !== selected.scope.resourceGroup;
  const usable = !!selected?.scope && !!selected.name && !dirty && step === 'done' && !requiresReauthorization;
  const groupAvailable = group === ALL_GROUPS || groups.some(item => item.name === group);
  const resourcesReady = !!selected && !!subscription && !!group && groupsState === 'loaded' && groupAvailable && !requiresReauthorization;
  const canSave = resourcesReady && !nameError(name);
  const canBegin = !azureDirectoryError(destination) && (!directoryRequired || !!destination || (automaticDiscovery && !manualDirectory)) && (!automaticDiscovery || !manualDirectory || !!destination);
  const canReuseSession = !!selected && !requiresReauthorization && (Date.parse(selected.expiresAt) > Date.now() || selected.canRenew);
  useEffect(() => {
    if (wizard && selected && !selected.name && !nameEdited && subscription) {
      setName(suggestedName(selected, subscription, group));
    }
  }, [wizard, selected, nameEdited, subscription, group]);
  useEffect(() => {
    onWizardStateChange?.({ step, selected, name, subscription, resourceGroup, busy });
  }, [onWizardStateChange, step, selected, name, subscription, resourceGroup, busy]);

  const run = async (task: (isCurrent: () => boolean) => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    const startedAt = epoch.current;
    const isCurrent = () => mounted.current && epoch.current === startedAt;
    setBusy(true); setError(null); setNotice(null);
    try { await task(isCurrent); } catch (failure) { if (isCurrent()) setError(message(failure)); }
    finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  };
  const saveConnection = async (isCurrent: () => boolean, enableAutomation = false) => {
    if (!canSave || !connection || !subscription || (enableAutomation && (accountsStatus !== 'ready' || automationExists))) return;
    const updated = await api.azureInteractive.configure({ connection, name: name.trim(), subscriptionId: subscription, ...(resourceGroup ? { resourceGroup } : {}) });
    if (updated.id !== connection) throw new Error('Microsoft returned a different connection. Review this connection and try again.');
    const mergeSaved = (items: AzureInteractiveConnectionV1[]) => items.map(item => item.id === updated.id ? { ...updated, ...latestCredentials(item, updated) } : item);
    if (mounted.current) setConnections(mergeSaved);
    if (isCurrent()) {
      const next = mergeSaved(connectionsRef.current);
      selectConnection(updated.id, next);
      setNotice('Connection name and Azure resource scope saved for this application session.');
      if (enableAutomation && onEnableAutomation) {
        pendingAutomation.current = { connection: updated.id, epoch: epoch.current };
      }
    } else if (mounted.current && selectedId.current === updated.id && stepRef.current === 'done') {
      // An overview adopts metadata and scope together, but an old save cannot open an automation flow.
      selectConnection(updated.id, mergeSaved(connectionsRef.current));
    }
  };
  const enableSavedAutomation = () => {
    const saved = connectionsRef.current.find(item => item.id === selectedId.current);
    if (!busyRef.current && usable && accountsStatus === 'ready' && !existingAutomation(accounts, saved?.tenantId, saved?.scope) && canEnableAutomation(saved)) onEnableAutomation?.({ connection: saved!.id, name: saved!.name! });
  };
  const beginConnection = async (isCurrent: () => boolean, newAttempt = false, anotherAccount = false) => {
    if (!anotherAccount && !canBegin) return;
    if (anotherAccount) { setDirectoryRequired(false); setInitialDirectory(''); setManualDirectory(false); setChosenDirectoryHint(null); setShowAccountSwitch(false); setStep('connect'); }
    setLinkedDirectory(''); initialLink.current = '';
    const url = new URL(window.location.href);
    url.searchParams.delete('azure_connection'); url.searchParams.delete('azure_connection_id'); url.searchParams.delete('azure_directory'); url.searchParams.delete('azure_discovery_id');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    if (newAttempt || !metricId.current) {
      const bytes = crypto.getRandomValues(new Uint8Array(24));
      rememberMetricAttempt([...bytes].map(value => value.toString(16).padStart(2, '0')).join(''));
    }
    const result = await api.azureInteractive.start(undefined, anotherAccount ? undefined : destination || undefined, metricId.current!);
    if (isCurrent()) { rememberMetricAttempt(result.metricAttemptId); window.location.assign(result.authorizeUrl); }
  };
  const load = async (isCurrent: () => boolean) => {
    if (!connection || !subscription || !usable) return;
    try {
      const result = await api.azureInteractive.vms(connection, subscription, resourceGroup);
      if (isCurrent()) { setVms(result); setReadiness(old => ({ ...old, list: { state: 'ok', at: new Date().toISOString() } })); }
    } catch (failure) {
      if (isCurrent()) setReadiness(old => ({ ...old, list: probeFrom(failure) }));
      throw failure;
    }
  };
  const removeSelected = async () => {
    if (!selected) return;
    await api.azureInteractive.disconnect(selected.id);
    if (mounted.current) {
      const remaining = connectionsRef.current.filter(item => item.id !== selected.id);
      nextAutomaticRenewal.current.delete(selected.id);
      expiredRestartAttempts.current.delete(selected.id);
      setRenewalErrors(items => { const next = { ...items }; delete next[selected.id]; return next; });
      setConnections(remaining);
      if (selectedId.current === selected.id) selectConnection(remaining[0]?.id ?? null, remaining);
    }
  };
  const clearReturn = () => {
    const url = new URL(window.location.href);
    url.searchParams.delete('azure_connection'); url.searchParams.delete('azure_connection_id'); url.searchParams.delete('azure_discovery_id');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    setDirectoryRequired(false);
  };
  const unavailableDiscovery = (failure: unknown, isCurrent: () => boolean): boolean => {
    const details = failure as { status?: number; code?: string } | null;
    if (details?.status !== 403 || details.code !== 'azure-discovery-unavailable') return false;
    if (isCurrent()) {
      clearReturn(); setDiscovery(null); setDiscoveredDirectory(null); setStep('connect');
      setError('This Azure directory selection is no longer available. Start a new Microsoft connection.');
    }
    return true;
  };
  const openOtherDirectory = () => {
    invalidate(); setDirectoryBack(step); setOtherDirectory(alternativeDirectories.length === 1 ? alternativeDirectories[0].id : null); setStep('directory');
  };
  const retryAzureAccess = async (isCurrent: () => boolean) => {
    if (!selected) return;
    const result = await api.azureInteractive.start(undefined, selected.tenantId, selected.metricAttemptId);
    if (isCurrent()) { rememberMetricAttempt(result.metricAttemptId); window.location.assign(result.authorizeUrl); }
  };
  const reconnectSelected = async (isCurrent: () => boolean) => {
    if (!selected) return;
    const restart = async () => {
      let attempt = expiredRestartAttempts.current.get(selected.id);
      if (!attempt) {
        const bytes = crypto.getRandomValues(new Uint8Array(24));
        attempt = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
        expiredRestartAttempts.current.set(selected.id, attempt);
      }
      rememberMetricAttempt(attempt);
      return api.azureInteractive.start(undefined, selected.tenantId, attempt);
    };
    let result: { authorizeUrl: string; metricAttemptId: string };
    if (selected.sessionExpiresAt && Date.parse(selected.sessionExpiresAt) <= Date.now()) result = await restart();
    else {
      try { result = await api.azureInteractive.reauthorize(selected.id); }
      catch (failure) {
        const details = failure as { status?: number; code?: string };
        if (details?.status !== 403 || details.code !== 'azure-connection-unavailable') throw failure;
        if (!isCurrent()) return;
        setNotice('The previous connection session is no longer available. Connect to the selected directory again, then review its name and resources.');
        result = await restart();
      }
    }
    if (isCurrent()) { rememberMetricAttempt(result.metricAttemptId); window.location.assign(result.authorizeUrl); }
  };
  const refreshDirectoryHistory = async () => {
    const request = ++historyEpoch.current;
    setHistoryLoading(true);
    try {
      const status = await api.azureInteractive.status();
      if (mounted.current && historyEpoch.current === request) setDirectoryHistory(status.directoryHistory);
    } catch {
      if (mounted.current && historyEpoch.current === request) setDirectoryHistory({ available: false, directories: [] });
    } finally {
      if (mounted.current && historyEpoch.current === request) setHistoryLoading(false);
    }
  };
  const forgetDirectory = async (id: string) => {
    // A response begun before this mutation must not put the forgotten suggestion back.
    historyEpoch.current += 1; setHistoryLoading(false);
    await api.azureInteractive.forgetDirectory(id);
    if (!mounted.current) return;
    setDirectoryHistory(current => current && { ...current, directories: current.directories.filter(item => directoryId(item.id) !== id) });
    if (!manualDirectory && chosenDirectoryHint?.value === id) { setChosenDirectoryHint(null); setInitialDirectory(''); }
    setNotice('Remembered directory removed. Active connections and workspace accounts are unchanged; they may still offer this directory.');
  };

  if (!visible) return null;
  if (!statusLoaded) return <Card withBorder={!wizard} padding="md" mb="md" aria-label="loading the Microsoft connection"><Text size="sm" c="dimmed">Checking your Microsoft connection…</Text></Card>;
  if (statusError) return <Card withBorder padding="md" mb="md"><Alert color="red">{statusError}</Alert><Button mt="sm" onClick={() => { setStatusLoaded(false); setStatusRetry(value => value + 1); }}>Retry checking Microsoft connections</Button></Card>;
  if (!enabled) return wizard ? <Alert color="blue" title="Microsoft connection is unavailable">Microsoft account connection has not been enabled for this application. Ask the application administrator to complete the setup, or use another supported connection method.</Alert> : null;

  const groupOptions = [{ value: ALL_GROUPS, label: 'All visible resource groups' }, ...groups.map(item => ({ value: item.name, label: item.name }))];
  if (group && group !== ALL_GROUPS && !groups.some(item => item.name === group)) groupOptions.push({ value: group, label: group });
  const discoveredOptions = distinctDirectoryLabels((discovery?.directories ?? []).map(item => ({ value: item.id, label: item.name })));
  return <Card withBorder={!wizard} padding={wizard ? 0 : 'md'} mb={wizard ? 0 : 'md'} ref={panelRef} tabIndex={-1} aria-label="Microsoft Azure connection">
    <Stack gap="sm">
      {!wizard && <><Group justify="space-between"><Text fw={600}>My Azure VMs — Microsoft connection</Text>{automaticDiscovery && <Badge variant="light">Automatic Azure discovery</Badge>}</Group>
      <Text size="sm">{onEnableAutomation ? 'Connect your Microsoft account, choose your Azure resources, then review the permissions needed for automation. You can also save access for this session.' : 'Connect your Microsoft account, choose your Azure resources, then name and save the connection. You can add more accounts afterwards.'}</Text></>}
      {!wizard && step !== 'done' && <Group aria-label="Azure connection steps" gap="md">
        <Text fw={step === 'connect' || step === 'directory' || step === 'discovery' ? 700 : 400} aria-current={step === 'connect' || step === 'directory' || step === 'discovery' ? 'step' : undefined}>1. Microsoft</Text>
        <Text fw={step === 'resources' ? 700 : 400} aria-current={step === 'resources' ? 'step' : undefined}>2. Resources</Text>
        <Text fw={step === 'review' ? 700 : 400} aria-current={step === 'review' ? 'step' : undefined}>3. Name and review</Text>
      </Group>}
      {error && <Alert color="red" role="alert">{error}</Alert>}
      {notice && <div role="status"><Alert color="blue">{notice}</Alert></div>}
      {step === 'discovery' && discovery && <Stack gap="sm">
        <Text fw={600}>Choose your Azure directory</Text>
        <Text size="sm">Microsoft returned more than one directory. Choose where your resources are; we will continue to its subscriptions automatically.</Text>
        <Select label="Azure directory" placeholder="Choose a directory found in Azure" searchable allowDeselect={false} disabled={busy} data={discoveredOptions} value={discoveredDirectory} onChange={value => { invalidate(); setDiscoveredDirectory(value); }} />
        <Group>
          <Button loading={busy} disabled={!discoveredDirectory || !discovery.directories.some(item => item.id === discoveredDirectory)} onClick={() => void run(async current => {
            if (!discoveredDirectory) return;
            try {
              const result = await api.azureInteractive.selectDirectory(discovery.id, discoveredDirectory);
              if (current()) { rememberMetricAttempt(result.metricAttemptId); window.location.assign(result.authorizeUrl); }
            } catch (failure) { if (!unavailableDiscovery(failure, current)) throw failure; }
          })}>Continue to Azure resources</Button>
          <Button variant="subtle" disabled={busy} onClick={() => void run(async current => {
            try { await api.azureInteractive.cancelDiscovery(discovery.id); }
            catch (failure) { if (unavailableDiscovery(failure, current)) return; throw failure; }
            if (current()) {
              clearReturn(); setDiscovery(null); setDiscoveredDirectory(null); metricId.current = null; setHasMetricAttempt(false);
              if (metricContext.current) try { sessionStorage.removeItem(`azure-interactive-attempt:${metricContext.current}`); } catch { /* browser policy */ }
              selectConnection(connection, connections);
            }
          })}>Cancel connection</Button>
        </Group>
        <Text size="xs" c="dimmed">Microsoft may ask for permission or verification. A connection is added after Azure access is confirmed and you save its resource scope.</Text>
      </Stack>}
      {step === 'connect' && <>
        {wizard && <Text size="sm">Use your personal or company Microsoft account to find the Azure resources you can access. You will review permissions before creating ongoing access.</Text>}
        {wizard && canReuseSession && <Card withBorder padding="sm"><Stack gap="sm"><Text size="sm">A Microsoft connection is available in this session.</Text>{connections.length > 1 ? <Select label="Microsoft session connection" value={connection} allowDeselect={false} data={connections.map(item=>({value:item.id,label:connectionLabel(item)}))} onChange={id=>{selectConnection(id,connections);setStep('connect');}}/> : <Text fw={600}>{connectionLabel(selected!)}</Text>}<Button disabled={busy} onClick={()=>{invalidate();setStep('resources');}}>Continue with this connection</Button></Stack></Card>}
        {automaticDiscovery && !manualDirectory && (!wizard || directoryRequired) && <Alert color="blue" title={directoryRequired ? 'Automatic Azure discovery is ready' : 'Connect Azure in three steps'}>{directoryRequired ? 'This page is from an earlier connection attempt. Start the updated connection flow to discover your Azure resources automatically.' : 'Sign in with Microsoft. We will discover the Azure directories and subscriptions available to your account, then take you to resource selection.'} You do not need to copy a directory ID or domain from Azure Portal. Microsoft may still require permission or verification.</Alert>}
        {directoryRequired && (!automaticDiscovery || manualDirectory) && <Alert color="blue" title="Continue to your Azure resources">Microsoft sign-in completed. Microsoft has not supplied an Azure directory for this account. Azure access has not been connected yet for this attempt. {explicitDirectoryReady ? 'The directory below is ready to use. Continue with Microsoft to confirm your access.' : directoryOptions.length ? 'Choose a known Azure directory. Microsoft will confirm your own access.' : 'Signing in again with the same Microsoft account will not supply this directory. Automatic directory discovery is not configured for this deployment. You can use the advanced directory option below, or ask the application administrator to configure discovery.'}</Alert>}
        {directoryRequired && !automaticDiscovery && <>
          {accountsStatus === 'loading' && <Text size="sm">Looking for Azure directories in your workspace accounts…</Text>}
          {accountsStatus === 'error' && <Text size="sm">Workspace account lookup failed. Its directory suggestions may be missing; retry the account list below.</Text>}
          {historyLoading ? <Text size="sm">Checking your remembered Azure directories…</Text>
            : !directoryHistory ? <Text size="sm">Remembered directory suggestions are unavailable in this session.</Text>
              : !directoryHistory.available ? <Text size="sm">We could not load your remembered Azure directories. This does not mean you have no saved directories.</Text>
                : rememberedDirectories.length === 0 && <Text size="sm">You have no remembered Azure directories yet.</Text>}
          {(!directoryHistory?.available || historyLoading) && <Button size="xs" variant="subtle" disabled={busy} loading={historyLoading} onClick={() => void refreshDirectoryHistory()}>Retry directory suggestions</Button>}
          {directoryOptions.length === 0 && !explicitDirectoryReady && <Button component="a" variant="subtle" href="https://portal.azure.com/#view/Microsoft_AAD_IAM/ActiveDirectoryMenuBlade/~/Overview" target="_blank" rel="noopener noreferrer">Open directory settings in Azure Portal</Button>}
        </>}
        {linkedDirectory && <Text size="sm">The directory from your link is filled in below. Continuing asks Microsoft to confirm your access; the link itself grants no access.</Text>}
        {directoryRequired && !automaticDiscovery && !manualDirectory && directoryOptions.length === 1 && <Text>Azure directory: <strong>{directoryOptions[0].label}</strong></Text>}
        {directoryRequired && !automaticDiscovery && !manualDirectory && directoryOptions.length > 1 && <Select label="Azure directory" placeholder="Choose where your Azure resources are" searchable disabled={busy} allowDeselect={false} data={directoryOptions} value={destination || null} onChange={value => { setInitialDirectory(value ?? ''); setChosenDirectoryHint(previous => previous?.value === value ? previous : directoryOptions.find(item => item.value === value) ?? null); }} />}
        {directoryRequired && !automaticDiscovery && directoryOptions.length > 0 && <Button variant="subtle" size="xs" disabled={busy} onClick={() => { setManualDirectory(value => !value); setInitialDirectory(''); setLinkedDirectory(''); }}>{manualDirectory ? 'Use a known directory' : 'Use a different directory (advanced)'}</Button>}
        {automaticDiscovery && <Button variant="subtle" size="xs" disabled={busy} onClick={() => { setManualDirectory(value => !value); setInitialDirectory(''); setLinkedDirectory(''); setChosenDirectoryHint(null); }}>{manualDirectory ? 'Use automatic Azure discovery' : 'Advanced directory options'}</Button>}
        {(!automaticDiscovery || manualDirectory || !!linkedDirectory) && (!directoryRequired || manualDirectory || directoryOptions.length === 0) && <AzureDirectoryFields directory={initialDirectory} onDirectoryChange={value => { setInitialDirectory(value); if (directoryRequired || linkedDirectory) { setManualDirectory(true); setChosenDirectoryHint(null); } }} required={directoryRequired || !!linkedDirectory || (automaticDiscovery && manualDirectory)} disabled={busy} />}
        {!directoryRequired && !linkedDirectory && initialDirectory.trim() && !azureDirectoryError(initialDirectory) && <Text size="sm">Next Microsoft connection uses Azure directory: {initialDirectory.trim()}. Open “Choose an Azure directory (optional)” to change or clear it.</Text>}
        <Group>
          <Button variant={wizard&&canReuseSession?'light':'filled'} loading={busy} disabled={!canBegin} onClick={() => void run(current => beginConnection(current, wizard&&canReuseSession, wizard&&canReuseSession))}>{wizard&&canReuseSession?'Use another Microsoft account':directoryRequired && automaticDiscovery && !manualDirectory ? 'Connect Microsoft and discover Azure' : directoryRequired && !manualDirectory && directoryOptions.length > 0 ? 'Continue with Microsoft' : hasMetricAttempt ? 'Retry Microsoft connection' : 'Connect Microsoft'}</Button>
          {directoryRequired ? <Button variant="subtle" disabled={busy} aria-expanded={showAccountSwitch} onClick={() => setShowAccountSwitch(value => !value)}>Use a different Microsoft account</Button>
            : hasMetricAttempt && <Button variant="subtle" disabled={busy || !canBegin} onClick={() => void run(current => beginConnection(current, true))}>Start a new Microsoft connection</Button>}
          {!wizard && selected && <Button variant="subtle" onClick={() => { clearReturn(); selectConnection(selected.id, connections); }}>Back to my connections</Button>}
        </Group>
        {directoryRequired && showAccountSwitch && <Stack gap="xs"><Text size="sm">Choose this if your Azure subscription belongs to a different Microsoft account.{!automaticDiscovery && ' Returning with the same account will still require its Azure directory.'}</Text><Button variant="light" disabled={busy} onClick={() => void run(current => beginConnection(current, true, true))}>Continue with another Microsoft account</Button></Stack>}
        <Text size="sm" c="dimmed">Microsoft provides the available subscriptions and resource groups. You choose the resources and connection name next.</Text>
      </>}
      {rememberedDirectories.length > 0 && <>
        <Button variant="subtle" size="xs" aria-expanded={showHistory} onClick={() => setShowHistory(value => !value)}>Remembered Azure directories</Button>
        {showHistory && <Stack gap="xs"><Text size="sm">These directory names are remembered privately for you in this workspace for up to 90 days. They help choose where to connect and do not grant Azure access.</Text>{rememberedOptions.map(item => <Group key={item.value} justify="space-between"><Text size="sm">{item.label}</Text><Button size="xs" variant="subtle" disabled={busy} aria-label={`Forget saved directory ${item.label}`} onClick={() => void run(() => forgetDirectory(item.value))}>Forget directory</Button></Group>)}</Stack>}
      </>}
      {step === 'done' && <>
        <Group justify="space-between"><Text fw={600}>{wizard?'Microsoft session connection':'Your Azure connections'}</Text>{!wizard&&<Button loading={busy} onClick={() => void run(current => beginConnection(current, true, true))}>Add another Microsoft account</Button>}</Group>
        {connections.length > 1 && <Select allowDeselect={false} label="Azure connection" value={connection} onChange={id => { if (id !== connection) selectConnection(id, connections); }} data={connections.map(item => ({ value: item.id, label: connectionLabel(item) }))} />}
      </>}
      {selected && step !== 'connect' && step !== 'discovery' && <>
        <Text size="sm">{requiresReauthorization ? 'Microsoft sign-in is required for this connection' : selected.authorizationStatus === 'reauth-required' ? 'Azure access will renew before use' : 'Azure access authorized for this connection'} · Directory: {directoryName(selected)}</Text>
        {selected.directoryHistorySaved === false && <Alert color="orange">Azure access was connected, but we could not remember this directory for future sessions. This warning concerns future directory suggestions; current access is shown separately above. Keep its directory ID or domain available for your next connection.</Alert>}
        {(step === 'done' || step === 'resources' || step === 'review') && <>
          <Text size="xs" c="dimmed">{Date.parse(selected.expiresAt) > 0 ? `Current access expires ${new Date(selected.expiresAt).toLocaleString()}.` : 'No current Microsoft access.'}{selected.canRenew && !sessionEnded ? ' Access renews while you use this application session; Microsoft may require reconnection.' : requiresReauthorization ? ' Reconnect to restore access.' : ' Reconnect when access expires.'}{selected.sessionExpiresAt ? ` Session access ends ${new Date(selected.sessionExpiresAt).toLocaleString()}.` : ''}</Text>
          {sessionEnded ? <Alert color="blue">This connection session has ended. Connect this account again, then review its name and resources.</Alert> : <>
            {renewalErrors[selected.id] && <Alert color={requiresReauthorization ? 'blue' : 'orange'}>{renewalErrors[selected.id]}</Alert>}
            {requiresReauthorization && !renewalErrors[selected.id] && <Alert color="blue">Microsoft requires you to reconnect this account. Your saved name and resource scope are kept.</Alert>}
          </>}
          <Group>{selected.canRenew && !sessionEnded && <Button size="xs" variant="subtle" disabled={busy} loading={renewing.has(selected.id)} onClick={() => void renewAccess(selected.id)}>Renew access</Button>}
            <Button size="xs" variant="subtle" loading={busy} disabled={renewing.has(selected.id)} onClick={() => void run(reconnectSelected)}>{sessionEnded ? 'Connect this account again' : 'Reconnect this account'}</Button></Group>
        </>}
        {(step === 'done' || step === 'resources') && selected.discovery?.tenants === 'failed' && <Alert color="orange">We could not read the list of Azure directories. Your current connection is still available. <Button size="xs" variant="subtle" disabled={busy} onClick={() => void run(retryAzureAccess)}>Retry directory discovery</Button></Alert>}
        {step === 'directory' && <>
          <Text fw={600}>Connect another Azure directory</Text>
          <Text size="sm">Your current connection stays available. Microsoft will confirm access to the new directory.</Text>
          {alternativeDirectories.length === 1 ? <Text>Azure directory: <strong>{alternativeDirectories[0].name}</strong></Text>
            : <Select label="Another Azure directory" placeholder="Choose a directory returned by Microsoft" disabled={busy} value={otherDirectory} allowDeselect={false} data={alternativeDirectories.map(tenant => ({ value: tenant.id, label: tenant.name }))} onChange={setOtherDirectory} />}
          <Group><Button loading={busy} disabled={!otherDirectory || !alternativeDirectories.some(tenant => tenant.id === otherDirectory)} onClick={() => void run(async current => {
            if (!otherDirectory) return;
            const result = await api.azureInteractive.start(selected.id, otherDirectory, selected.metricAttemptId);
            if (current()) { rememberMetricAttempt(result.metricAttemptId); window.location.assign(result.authorizeUrl); }
          })}>Continue to this directory</Button><Button variant="subtle" disabled={busy} onClick={() => { invalidate(); setStep(directoryBack); }}>Back</Button></Group>
        </>}
        {step === 'resources' && <>
          {!wizard&&<Text fw={600}>Choose your Azure resources</Text>}
          <Text size="sm">These subscriptions and resource groups were read from Azure. A single available option is selected for you.</Text>
          {selected.subscriptions.length === 0 && (selected.discovery?.subscriptions === 'failed'
            ? <Alert color="orange">We could not read the subscriptions in this directory — that is a failed request, not an empty account. Reconnect to try again, or choose another directory.</Alert>
            : <Alert color="blue">No subscriptions are visible in this directory. Choose another directory or check your Azure access.</Alert>)}
          <Select allowDeselect={false} label="Subscription" placeholder="Choose a subscription" disabled={busy || selected.subscriptions.length === 0} value={subscription} onChange={value => { if (value === subscription) return; invalidate(); setSubscription(value); setGroup(null); setGroups([]); setGroupsState('idle'); }} data={selected.subscriptions.map(item => ({ value: item.id, label: item.name }))} />
          <Select allowDeselect={false} label="Resource group" placeholder={groupsState === 'loading' ? 'Loading resource groups…' : 'Choose a resource group or all visible groups'} disabled={busy || !subscription || groupsState !== 'loaded'} value={group} onChange={value => { if (value !== group) { invalidate(); setGroup(value); } }} data={groupOptions} error={groupsState === 'loaded' && group && !groupAvailable ? 'This resource group is no longer visible. Choose another group or retry discovery.' : undefined} />
          {groupsState === 'loading' && <Text size="sm" c="dimmed">Reading resource groups…</Text>}
          {groupsState === 'loaded' && groups.length === 0 && <Text size="sm">No resource groups were returned. Choose “All visible resource groups” if you want a subscription-wide connection.</Text>}
          {groupsError && <Alert color="red">Could not read resource groups: {groupsError}. Your saved scope is unchanged. <Button size="xs" variant="subtle" onClick={() => setGroupsRetry(value => value + 1)}>Retry resource groups</Button></Alert>}
          {wizard&&<><TextInput label="Azure connection name" value={name} disabled={busy} maxLength={81} error={nameTouched?nameError(name):undefined} onChange={event=>{invalidate();setName(event.currentTarget.value);setNameTouched(true);setNameEdited(true);}}/><Text size="sm" c="dimmed">{onEnableAutomation?'Next you will review the permissions for ongoing automation.':'This saves access for your current Microsoft session.'}</Text>{automationExists&&onEnableAutomation&&<Alert color="blue">An automation account already exists for these resources. Manage that account from Cloud accounts, or save this session connection separately.</Alert>}</>}
          <Group>{wizard ? <><Button loading={busy} disabled={!canSave||(!!onEnableAutomation&&(automationExists||accountsStatus!=='ready'))} onClick={()=>void run(current=>saveConnection(current,!!onEnableAutomation))}>{onEnableAutomation?'Continue to permissions':'Save session connection'}</Button>{onEnableAutomation&&<Button variant="subtle" loading={busy} disabled={!canSave} onClick={()=>void run(current=>saveConnection(current))}>Save session access only</Button>}<Button variant="subtle" disabled={busy} onClick={()=>{invalidate();setStep('connect');}}>Back</Button></> : <Button disabled={busy || !resourcesReady} onClick={() => { if (!nameEdited && !selected.name) setName(suggestedName(selected, subscription ?? '', group)); setStep('review'); }}>Continue to review</Button>}
            {alternativeDirectories.length > 0 && <Button variant="subtle" disabled={busy} onClick={openOtherDirectory}>Use another Azure directory</Button>}
            {selected.subscriptions.length === 0 && <Button variant="light" disabled={busy} onClick={() => void run(retryAzureAccess)}>Retry Azure access</Button>}
            {selected.subscriptions.length === 0 && <Button variant="subtle" disabled={busy} onClick={() => void run(current => beginConnection(current, true, true))}>Try another Microsoft account</Button>}
          </Group>
        </>}
        {step === 'review' && <>
          <Text fw={600}>Name and review your connection</Text>
          <TextInput label="Azure connection name" placeholder="e.g. Work production or Personal projects" value={name} disabled={busy} maxLength={81} onBlur={() => setNameTouched(true)} error={nameTouched ? nameError(name) : undefined} onChange={event => { invalidate(); setName(event.currentTarget.value); setNameTouched(true); setNameEdited(true); }} />
          <Text>Subscription: {selected.subscriptions.find(item => item.id === subscription)?.name ?? subscription}</Text>
          <Text>Resource group: {resourceGroup ?? 'All visible resource groups'}</Text>
          <Text size="sm">This connection will use your Microsoft permissions for the resources shown above.</Text>
          {onEnableAutomation && <Text size="sm">Continue to review the Azure roles before granting them. Saving access for this session does not enable background automation.</Text>}
          {onEnableAutomation && automationExists && <Text size="sm">An automation account already exists for these resources. Manage or verify that account in the list below.</Text>}
          <Group>
            {onEnableAutomation && <Button loading={busy} disabled={!canSave || automationExists || accountsStatus !== 'ready'} onClick={() => void run(current => saveConnection(current, true))}>Continue to permissions</Button>}
            <Button variant={onEnableAutomation ? 'light' : 'filled'} loading={busy} disabled={!canSave || !dirty} onClick={() => void run(current => saveConnection(current))}>Save connection</Button>
            <Button variant="subtle" disabled={busy} onClick={() => setStep('resources')}>Back to resources</Button>
          </Group>
        </>}
        {!wizard && (step === 'resources' || step === 'review') && <Group>
          {selected.scope && selected.name ? <Button variant="subtle" disabled={busy} onClick={() => selectConnection(selected.id, connections)}>Cancel editing</Button>
            : <Button variant="subtle" disabled={busy} onClick={() => void run(removeSelected)}>Cancel setup</Button>}
          {connections.length > 1 && <Button variant="subtle" onClick={() => { if (selected.scope && selected.name) selectConnection(selected.id, connections); else invalidate(); setStep('done'); }}>View my connections</Button>}
        </Group>}
        {step === 'done' && <>
          <Text fw={600}>{selected.name || 'Connection setup is not finished'}</Text>
          {selected.scope && <><Text>Subscription: {selected.subscriptions.find(item => item.id === selected.scope?.subscriptionId)?.name ?? selected.scope.subscriptionId}</Text><Text>Resource group: {selected.scope.resourceGroup ?? 'All visible resource groups'}</Text></>}
          {onEnableAutomation && <Stack gap="xs">
            <Text size="sm">{automationExists ? 'An automation account already exists for these resources. Manage or verify that account in the list below.' : 'This saved connection uses your Microsoft permissions during this session. Enable automation to review and create the roles for ongoing access.'}</Text>
            <Group><Button disabled={busy || !usable || automationExists || accountsStatus !== 'ready' || !canEnableAutomation(selected)} onClick={enableSavedAutomation}>Enable automation</Button></Group>
          </Stack>}
          <Group><Button variant="light" disabled={busy} onClick={() => { invalidate(); setStep('resources'); }}>{selected.scope && selected.name ? 'Edit connection' : 'Continue setup'}</Button>
            {alternativeDirectories.length > 0 && <Button variant="subtle" disabled={busy} onClick={openOtherDirectory}>Connect another Azure directory</Button>}
            <Button variant="subtle" disabled={busy} onClick={() => void run(removeSelected)}>Disconnect this connection</Button>
          </Group>
        <Card withBorder padding="sm" bg="gray.0" aria-label="What this connection has proven">
          <Text size="sm" fw={600}>What this connection has proven</Text>
          <Text size="xs" c="dimmed" mb={4}>{usable ? 'For the saved subscription and resource group.' : 'Save a connection and resource scope to check it.'}</Text>
          <Stack gap={6}>{interactiveReadiness(readiness).map(row => <Group key={row.key} gap="xs" align="flex-start" wrap="nowrap">
            <Badge size="sm" variant="light" style={{ flexShrink: 0 }} aria-label={`${row.title}: ${row.state}`} color={row.state === 'ok' ? 'green' : row.state === 'denied' ? 'red' : row.state === 'reconnect' ? 'blue' : row.state === 'failed' ? 'orange' : 'gray'}>{row.state === 'ok' ? 'proven' : row.state === 'denied' ? 'refused' : row.state === 'reconnect' ? 'reconnect' : row.state === 'failed' ? 'unknown' : 'not checked'}</Badge>
            <div><Text size="sm" fw={500}>{row.title}</Text><Text size="xs" c="dimmed">{row.detail}</Text></div>
          </Group>)}</Stack>
        </Card>
        <Button variant="light" loading={busy} disabled={!usable} onClick={() => void run(load)}>List / refresh VMs</Button>
        </>}
      </>}
      {usable && vms.map(vm => <Card withBorder key={vm.id} padding="sm">
        <Text fw={500}>{vm.name}</Text><Text size="xs">{vm.resourceGroup} · {vm.location} · {vm.priority}{vm.powerState ? ` · ${vm.powerState}` : ''}</Text>
        <Button size="xs" variant="subtle" disabled={busy} onClick={() => void run(async current => {
          const fresh = await api.azureInteractive.vm(connection!, vm.id);
          if (current()) setVms(items => items.map(item => item.id === vm.id ? fresh : item));
        })}>Refresh VM state</Button>
        {vm.reason && <Text size="sm" c="dimmed">{vm.reason}</Text>}
        {vm.manageable && !vm.enrolled && <Button mt="xs" variant="light" disabled={busy} onClick={() => void run(async current => {
          await api.azureInteractive.enroll(connection!, vm.id); if (current()) await load(current);
        })}>Enable manual control for this session</Button>}
        {vm.manageable && vm.enrolled && <Group mt="xs">{(['start', 'stop'] as const).map(action => <Button key={action} disabled={busy} variant={action === 'stop' ? 'outline' : 'filled'} onClick={() => void run(async current => {
          try {
            const result = await api.azureInteractive.power(connection!, vm.id, action);
            if (current()) {
              setReadiness(old => ({ ...old, power: { state: 'ok', at: new Date().toISOString() } }));
              setNotice(`${action === 'start' ? 'Start' : 'Stop'} ${result.status === 'submitted' ? 'accepted by Azure; completion is pending' : 'completed'}.${result.auditRecorded ? '' : ' The final audit record could not be saved.'}`);
            }
          } catch (failure) { if (current()) setReadiness(old => ({ ...old, power: probeFrom(failure) })); throw failure; }
        })}>{action === 'start' ? 'Start VM' : 'Stop and deallocate VM'}</Button>)}</Group>}
      </Card>)}
      <Text size="xs" c="dimmed">Connections use your Azure permissions and last for this application session, including page reloads. Access renews when Microsoft permits it; reconnect when required. Automatic schedules are not enabled.</Text>
    </Stack>
  </Card>;
}
