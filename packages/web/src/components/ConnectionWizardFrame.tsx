import { useEffect, useRef, type ReactNode } from 'react';
import { Box, Button, Card, Grid, Group, Stack, Text, Title, VisuallyHidden } from '@mantine/core';
import { MICROSOFT_STEPS, type MicrosoftWizardStep } from '../ui-model/microsoftWizard';

/** Shared by the real application and its mock data build. This frame never advances backend state. */
export function ConnectionWizardFrame({ active, title, description, children, summary, onClose, closeLabel = 'Back to accounts', skipped = [], attention = [], visible = true }: {
  active: MicrosoftWizardStep;
  visible?: boolean;
  title: string;
  description?: string;
  children: ReactNode;
  summary?: ReactNode;
  onClose?: () => void;
  closeLabel?: string;
  skipped?: readonly MicrosoftWizardStep[];
  attention?: readonly MicrosoftWizardStep[];
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (visible) heading.current?.focus(); }, [active, title, visible]);
  return <Stack gap="lg" aria-label="Microsoft connection wizard">
    <Group justify="space-between" align="flex-start">
      <div><Title order={2}>Connect Microsoft account</Title><Text size="sm" c="dimmed">One connection. Five clear steps.</Text></div>
      {onClose && <Button variant="subtle" size="sm" onClick={onClose}>{closeLabel}</Button>}
    </Group>
    <Box component="ol" aria-label="Connection progress" style={{ display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', gap: 8, listStyle: 'none', padding: 0, margin: 0 }}>
      {MICROSOFT_STEPS.map((label, index) => {
        const omitted = skipped.includes(index as MicrosoftWizardStep);
        const incomplete = attention.includes(index as MicrosoftWizardStep);
        const completed = index < active && !omitted && !incomplete;
        const current = index === active;
        return <Box component="li" key={label} aria-current={current ? 'step' : undefined}>
          <Stack gap={6} align="center">
            <Box aria-hidden="true" style={{ width: 28, height: 28, borderRadius: '50%', display: 'grid', placeItems: 'center', border: '1px solid var(--mantine-color-default-border)', background: current || completed ? 'var(--mantine-primary-color-filled)' : 'var(--mantine-color-body)', color: current || completed ? 'white' : 'var(--mantine-color-text)', fontWeight: 700 }}>{incomplete ? '!' : omitted ? '–' : completed ? '✓' : index + 1}</Box>
            <Text size="xs" fw={current ? 700 : 400} ta="center">{label}<VisuallyHidden>{incomplete ? ' — needs attention' : omitted ? ' — not needed for session-only access' : completed ? ' — completed' : ''}</VisuallyHidden></Text>
          </Stack>
        </Box>;
      })}
    </Box>
    <Grid gutter="lg">
      <Grid.Col span={{ base: 12, md: summary ? 9 : 12 }}>
        <Card withBorder padding="lg">
          <Stack gap="md">
            <div><Text size="xs" fw={700} c="dimmed" tt="uppercase" mb={6}>Step {active + 1} · {MICROSOFT_STEPS[active]}</Text><Title order={3} ref={heading} tabIndex={-1}>{title}</Title>{description && <Text size="sm" c="dimmed" mt="xs">{description}</Text>}</div>
            {children}
          </Stack>
        </Card>
      </Grid.Col>
      {summary && <Grid.Col span={{ base: 12, md: 3 }}><Card withBorder padding="md" aria-label="Your connection"><Text size="xs" fw={700} tt="uppercase" c="dimmed" mb="md">Your connection</Text>{summary}</Card></Grid.Col>}
    </Grid>
  </Stack>;
}
