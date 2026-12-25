import React from 'react';
import ReactDOM from 'react-dom/client';
import { MantineProvider } from '@mantine/core';
import { ModalsProvider } from '@mantine/modals';
import { Notifications } from '@mantine/notifications';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@mantine/core/styles.css';
import '@mantine/dates/styles.css';
import '@mantine/notifications/styles.css';
import '@mantine/spotlight/styles.css';
// After Mantine's own styles, so it can correct them without !important (see the file).
import './list-layout.css';
// Nunito — the orion brand typeface (self-hosted via @fontsource, no CDN dependency
// for this air-gapped control plane). Weights match the orion design system: 400 body,
// 500 nav/medium, 600 semibold, 700 bold/headings, 800 extra-bold headings.
import '@fontsource/nunito/400.css';
import '@fontsource/nunito/500.css';
import '@fontsource/nunito/600.css';
import '@fontsource/nunito/700.css';
import '@fontsource/nunito/800.css';
import { theme, aaContrastResolver } from './theme';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { migrateLegacyStorage } from './lib/legacyStorage';

const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchInterval: 15_000, retry: 1 } },
});

async function bootstrap(): Promise<void> {
  // First, so every later read of a renamed storage key already finds the value saved before the rename.
  migrateLegacyStorage();
  // Mock-data prototype layer — dev-only package, dynamically imported ONLY when
  // __MOCK__ is true. __MOCK__ is a build-time literal, so this whole block (and the
  // import) is dead-code-eliminated from the production build.
  if (__MOCK__) {
    await import('@idlezero/web-mock').then((m) => m.installMockFetch());
  }
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <MantineProvider
        theme={theme}
        defaultColorScheme="light"
        cssVariablesResolver={aaContrastResolver}
      >
        <Notifications position="top-right" />
        <ModalsProvider>
          <QueryClientProvider client={queryClient}>
            <ErrorBoundary>
              <App />
            </ErrorBoundary>
          </QueryClientProvider>
        </ModalsProvider>
      </MantineProvider>
    </React.StrictMode>,
  );
}

void bootstrap();
