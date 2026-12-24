import type { ReactNode } from 'react';
import { Alert, Button, Center, Loader, Stack, Text } from '@mantine/core';

// Shared loading/error/empty wrapper so every screen handles states consistently,
// with a retry on error and a guided empty message (PROTOTYPE-PLAN §0.4 / no dead ends).
export function StateWrapper({
  loading,
  error,
  empty,
  emptyLabel,
  onRetry,
  children,
}: {
  loading?: boolean;
  error?: boolean;
  empty?: boolean;
  emptyLabel?: string;
  onRetry?: () => void;
  children: ReactNode;
}) {
  if (loading) {
    return (
      <Center mih={200}>
        <Loader />
      </Center>
    );
  }
  if (error) {
    return (
      <Alert color="red" variant="light" title="Couldn’t load">
        Something went wrong fetching this data.
        {onRetry && (
          <Button size="xs" variant="light" mt="sm" onClick={onRetry}>
            Retry
          </Button>
        )}
      </Alert>
    );
  }
  if (empty) {
    return (
      <Center mih={160}>
        <Stack align="center" gap={4}>
          <Text c="dimmed" size="sm">
            {emptyLabel ?? 'Nothing here yet.'}
          </Text>
        </Stack>
      </Center>
    );
  }
  return <>{children}</>;
}
