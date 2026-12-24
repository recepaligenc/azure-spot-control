/** Public metadata only. User bearer tokens and PKCE material never cross this contract. */
export interface AzureDirectoryHistoryV1 {
  available: boolean;
  /** Private routing suggestions for this application user and organization; never authorization. */
  directories: Array<{ id: string; name: string }>;
}

/** Short-lived actor/session-bound directory choice; never an authorized cloud connection. */
export interface AzureInteractiveDiscoveryV1 {
  id: string;
  metricAttemptId: string;
  expiresAt: string;
  directories: Array<{ id: string; name: string }>;
}
export interface AzureInteractiveDiscoveryStatusV1 {
  configured: boolean;
  pending: AzureInteractiveDiscoveryV1[];
}

export interface AzureInteractiveConnectionV1 {
  id: string;
  /** User-supplied label and scope, retained only for this authenticated application session. */
  name?: string;
  scope?: AzureInteractiveScopeV1;
  /** Logical product-measurement retry key; confers no authorization. */
  metricAttemptId?: string;
  tenantId: string;
  expiresAt: string;
  /** Renewal capability for this application session; never a promise of unattended access. */
  canRenew?: boolean;
  authorizationStatus?: 'active' | 'reauth-required';
  /** Absolute in-memory credential/metadata retention limit; reauthorization starts a new bounded window. */
  sessionExpiresAt?: string;
  /** Monotonic per-connection credential update ordering; contains no credential material. */
  credentialVersion?: number;
  /** False means this directory could not be remembered for a later application session; independent of current access status. */
  directoryHistorySaved?: boolean;
  subscriptions: Array<{ id: string; name: string }>;
  tenants: Array<{ id: string; name: string }>;
  /**
   * WHICH HALF OF DISCOVERY SUCCEEDED (additive, 2026-09-25 — finding
   * `interactive-first-discovery-failure-strands-the-customer`).
   *
   * The connection used to be published only if BOTH `/subscriptions` and `/tenants` answered, and the directory
   * picker is built from `tenants`. So a customer whose FIRST directory could not list subscriptions got no
   * connection at all — and therefore no way to switch to a directory that would have worked. The two lists are
   * now settled independently and the connection is published with whatever came back; this says which is which,
   * so an empty list can be told apart from a list that failed.
   *
   * Optional so every existing consumer is unaffected: absent means "not recorded", not "failed".
   */
  discovery?: {
    subscriptions: 'ok' | 'failed';
    tenants: 'ok' | 'failed';
  };
}
export interface AzureInteractiveScopeV1 {
  subscriptionId: string;
  /** Omitted means all visible groups in this subscription. */
  resourceGroup?: string;
}
export interface AzureInteractiveConfigureV1 extends AzureInteractiveScopeV1 {
  connection: string;
  name: string;
}
export interface AzureInteractiveVmV1 {
  id: string; name: string; resourceGroup: string; location: string;
  priority: 'spot' | 'regular'; powerState?: string; enrolled: boolean; manageable: boolean; reason?: string;
}
export interface AzureInteractivePowerResultV1 {
  action: 'start' | 'stop'; status: 'submitted' | 'completed'; auditRecorded: boolean;
}
