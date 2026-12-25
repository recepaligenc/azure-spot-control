import { Injectable } from '@nestjs/common';
import { PolicyInsightsClient } from '@azure/arm-policyinsights';
import type { VmPolicyCompliance } from '@idlezero/contracts';
import { AccountRef, credentialFor } from './azure-credential';
import { safeAzureMessage } from './azure-error';

const MAX_STATES = 2000; // bound the scan; if hit, the result is flagged `truncated` (never a false "compliant")

/** Azure POLICY-compliance reads (S6 — the other half of "locks/Policy awareness"). Surfaces whether a
 *  managed VM violates org Azure Policies (a governance signal). Read-only; tests inject a mock. */
@Injectable()
export class AzurePolicyService {
  private clientFor(account: AccountRef): PolicyInsightsClient {
    return new PolicyInsightsClient(credentialFor(account), account.subscriptionId);
  }

  /** Latest policy-compliance for one resource: counts evaluated vs non-compliant policy states. */
  async getCompliance(account: AccountRef, resourceId: string): Promise<VmPolicyCompliance> {
    try {
      // DEDUPE by policy identity (codex): an initiative assignment emits MANY states per assignment, so a raw
      // state count would over-report "policies". Key on assignment + definition so each policy counts once.
      const evaluated = new Set<string>();
      const nonCompliant = new Set<string>();
      let scanned = 0;
      let truncated = false;
      for await (const s of this.clientFor(account).policyStates.listQueryResultsForResource('latest' as never, resourceId)) {
        if (scanned >= MAX_STATES) { truncated = true; break; } // flagged, not silently dropped → no false "compliant"
        scanned++;
        const key = `${s.policyAssignmentId ?? ''}:${s.policyDefinitionReferenceId ?? s.policyDefinitionId ?? scanned}`;
        evaluated.add(key);
        if (s.complianceState === 'NonCompliant' || s.isCompliant === false) nonCompliant.add(key);
      }
      return { compliant: nonCompliant.size === 0, nonCompliantPolicies: nonCompliant.size, evaluatedPolicies: evaluated.size, truncated };
    } catch (err) {
      throw new Error(`read policy compliance failed: ${safeAzureMessage(err)}`);
    }
  }
}
