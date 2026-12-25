import type { AssistantSourceV1 } from '@idlezero/contracts';
import type { ToolCall } from './assistant-tools';

/**
 * The seam to the external AI provider (UI-P1-003 wave 8). The service talks ONLY to this interface; the module binds
 * the stub by default (no network, no cost) and a real provider only when the operator configures one. Everything a
 * provider returns is UNTRUSTED: tool requests go through `runTool`, proposed actions through `validateActions`, and
 * the answer text through `redactForEgress` before it is stored.
 */

export const ASSISTANT_PROVIDER = Symbol('ASSISTANT_PROVIDER');

export interface ProviderMessage {
  role: 'user' | 'assistant';
  /** Already redacted by the service. */
  content: string;
}

export interface ProviderTool {
  name: AssistantSourceV1;
  description: string;
  /** True when the tool reads one machine (the model may pass `vmId`). */
  needsMachine: boolean;
}

export interface ProviderRequest {
  system: string;
  messages: ProviderMessage[];
  /** Empty on the final round: the model must answer now. */
  tools: ProviderTool[];
  maxOutputTokens: number;
  signal: AbortSignal;
}

export type ProviderReply =
  | { kind: 'tools'; calls: ToolCall[] }
  | { kind: 'answer'; text: string; actions?: unknown };

export interface AssistantProvider {
  /** Shown in the debug log and the audit row. */
  readonly name: string;
  /** True when a call costs money (the monthly budget is reserved before ANY call either way). */
  readonly paid: boolean;
  /**
   * The data-use sentence users see (`status()`), when this provider's terms differ from the default statement
   * (ASSIST-F-004 plan §2.3a). Absent = the service's default `EGRESS_STATEMENT`.
   */
  readonly egressStatement?: string;
  /**
   * When present, the provider serves ONLY the organisations it admits; the service refuses every other organisation
   * before any budget reservation or call (ASSIST-F-004 owner-only fence).
   */
  allowsOrg?(orgId: string): boolean;
  complete(req: ProviderRequest): Promise<ProviderReply>;
}

/** The follow-up button kinds a provider may propose (validated again by `validateActions`). */
export const ASSISTANT_ACTION_KINDS_FOR_PROVIDER = ['wake', 'keep-awake', 'add-schedule', 'resize', 'open-create', 'open-page'] as const;

/**
 * The provider cannot serve at all right now for a reason the asker should see (sign-in expired, usage limit,
 * misconfigured bridge). The service does not retry it and shows `userReason` instead of the generic failure.
 */
export class ProviderUnavailableError extends Error {
  constructor(readonly userReason: string) {
    super(`provider unavailable: ${userReason}`);
    this.name = 'ProviderUnavailableError';
  }
}
