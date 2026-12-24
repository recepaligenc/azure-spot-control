import { useId, useState } from 'react';
import { Anchor, Button, Group, Stack, Text, TextInput } from '@mantine/core';

/** Input guidance only; the API resolves a directory and binds authorization to its canonical tenant ID. */
export function azureDirectoryError(value: string): string | undefined {
  const directory = value.trim();
  if (!directory) return undefined;
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const domain = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  if (!guid.test(directory) && !domain.test(directory)) return 'Enter an Azure directory domain or directory ID, not an email address or URL.';
  if (directory.toLowerCase() === '9188040d-6c67-4c5b-b112-36a304b66dad') return 'Use the Azure directory that contains your subscription.';
  return undefined;
}

export function AzureDirectoryFields({ directory, onDirectoryChange, disabled = false, knownDirectory = false, required = false }: {
  directory: string;
  onDirectoryChange: (value: string) => void;
  disabled?: boolean;
  knownDirectory?: boolean;
  required?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const fieldsId = useId();
  if (knownDirectory) return <Text size="xs" c="dimmed">The selected Azure directory will be used. Microsoft will confirm your access.</Text>;
  const fields = <Stack gap="xs" mt="xs">
    <TextInput
      label="Azure directory domain or ID"
      placeholder="e.g. contoso.onmicrosoft.com"
      description={required ? 'Use the Azure directory that contains your subscription.' : 'Optional. Use this to connect as a guest or choose another Azure directory.'}
      required={required} value={directory} disabled={disabled}
      onChange={event => onDirectoryChange(event.currentTarget.value)} error={azureDirectoryError(directory)}
      maxLength={253} autoComplete="off" spellCheck={false}
    />
    <Text size="xs" c="dimmed">
      Find the Primary domain in Azure Portal → Microsoft Entra ID → Overview. This is the Azure directory, not the domain in your email address. A directory ID is also accepted.{' '}
      At Microsoft, use your Microsoft account sign-in address or alias. Your account must already have access to the Azure directory and subscription.
    </Text>
    <Group gap="md">
      <Anchor size="sm" href="https://portal.azure.com/#view/Microsoft_AAD_IAM/ActiveDirectoryMenuBlade/~/Overview" target="_blank" rel="noopener noreferrer">Open Azure Portal to find your directory</Anchor>
      <Anchor size="sm" href="https://learn.microsoft.com/en-us/entra/fundamentals/how-to-find-tenant" target="_blank" rel="noopener noreferrer">How to find the directory ID</Anchor>
    </Group>
    {required && <Text size="xs" c="dimmed">In Azure Portal, use the same Microsoft account and switch to the directory containing your subscription. If no subscription is visible, ask its administrator to give this account access.</Text>}
  </Stack>;
  return required ? fields : <div>
    <Button variant="subtle" size="xs" disabled={disabled} aria-expanded={expanded} aria-controls={fieldsId} onClick={()=>setExpanded(value=>!value)}>Choose an Azure directory (optional)</Button>
    <div id={fieldsId}>{expanded && fields}</div>
    {!expanded && azureDirectoryError(directory) && <Text size="sm" c="red" role="alert">{azureDirectoryError(directory)} Open the directory field to correct or clear it.</Text>}
  </div>;
}
