import { Component, type ReactNode } from 'react';
import { Alert, Button, Container, Stack, Text, Title } from '@mantine/core';
import { IconAlertTriangle } from '../icons';

interface Props {
  children: ReactNode;
}
interface State {
  error: Error | null;
}

/**
 * Top-level safety net: a thrown error in any child renders this fallback instead
 * of white-screening the whole app (e.g. a header widget hitting an unexpected API
 * shape must not take down the dashboard). Caught a real gap in the vision audit.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error): void {
    // Surface it for diagnostics; never swallow silently.
    console.error('UI error boundary caught:', error);
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <Container size="sm" py="xl">
        <Stack>
          <Title order={3}>Something went wrong</Title>
          <Alert
            color="red"
            variant="light"
            icon={<IconAlertTriangle size={16} />}
            title="The interface hit an unexpected error"
          >
            <Text size="sm">{error.message || 'Unknown error'}</Text>
          </Alert>
          <Button variant="default" w="fit-content" onClick={() => window.location.reload()}>
            Reload
          </Button>
        </Stack>
      </Container>
    );
  }
}
