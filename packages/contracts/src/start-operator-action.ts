/** Start failures requiring an operator correction, on both spot and on-demand boxes. */
export const START_OPERATOR_ACTIONS = {
  not_found: 'Check that the subscription and VM still exist and the account has access',
  provider_not_registered: 'Ask a subscription owner to register the required Azure resource provider',
  cli_unavailable: 'Check the configured provider adapter; Azure CLI is unavailable',
  wif_disabled: 'Enable the configured workload identity authentication path',
  wif_config: 'Correct the account workload identity configuration',
  wif_source_unavailable: 'Restore the workload identity assertion source',
  wif_uami_disabled: 'Enable the permitted managed identity path or choose another account credential',
} as const;
export type StartOperatorAction = keyof typeof START_OPERATOR_ACTIONS;
export function isStartOperatorAction(value: string | null | undefined): value is StartOperatorAction {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(START_OPERATOR_ACTIONS, value);
}
