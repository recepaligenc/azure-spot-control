import { useState } from 'react';
import { Button, List, Paper, Text, TextInput } from '@mantine/core';

/**
 * Typed-name confirmation for irreversible/destructive actions (global §4.0 canon table 4,
 * design/UI-CONSISTENCY.md §4 — owner rule 2026-07-04): the user RE-TYPES the target's exact
 * name; the confirm button stays disabled until it matches EXACTLY (no trim, no case-fold —
 * "exact" is the contract), and the consequences are listed up front. AUDIT F8 fix.
 */
export function TypedNameConfirm({
  name,
  title,
  actionLabel,
  consequences,
  busy,
  blockedReason,
  onConfirm,
}: {
  /** The exact string the user must re-type (e.g. the account name). */
  name: string;
  title: string;
  actionLabel: string;
  consequences: string[];
  busy?: boolean;
  /** When set, the action stays disabled and this says why (e.g. a required choice is not made yet). */
  blockedReason?: string | null;
  onConfirm: () => void;
}) {
  const [typed, setTyped] = useState('');
  const matches = typed === name;
  return (
    <Paper withBorder p="sm" style={{ borderColor: 'var(--mantine-color-red-3)' }}>
      <Text size="sm" fw={600} c="red" mb={4}>{title}</Text>
      <List size="xs" spacing={2} mb="xs">
        {consequences.map((c) => <List.Item key={c}><Text size="xs" c="dimmed">{c}</Text></List.Item>)}
      </List>
      <TextInput
        size="xs"
        label={`Type “${name}” to confirm`}
        placeholder={name}
        value={typed}
        disabled={!!blockedReason} // the design keeps the name input closed too until the choice is made
        onChange={(e) => setTyped(e.currentTarget.value)}
        mb="xs"
      />
      {blockedReason ? <Text size="xs" fw={600} mb={4}>{blockedReason}</Text> : null}
      <Button
        size="xs"
        color="red"
        variant="light"
        disabled={!matches || !!blockedReason}
        loading={busy}
        onClick={() => { if (typed === name && !blockedReason) onConfirm(); }}
      >
        {actionLabel}
      </Button>
    </Paper>
  );
}
