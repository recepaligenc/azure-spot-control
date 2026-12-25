// `defineConfig` from vitest/config (not vite) so the `test` block below is typed regardless of the package-manager's
// node_modules layout — the `/// <reference>` augmentation didn't merge under Yarn's hoisting (it did under pnpm).
import os from 'node:os';
import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Cap vitest worker threads. Vitest defaults to one worker per core; on a many-core dev box
// that over-subscribes this suite's jsdom setup/teardown — which both SLOWS it (thread thrash)
// and RACES a `window`-touching async teardown into intermittent failures (`ReferenceError:
// window is not defined` / 5s test timeouts that vanish at a lower worker count). min(8, cpus)
// is measurably faster AND stable here, and collapses to `cpus` on small CI runners so it never
// over-subscribes there. (Reducing the trigger, not the underlying leaky async teardown — see
// the SaasCreate ipify egress-IP path, tracked separately.)
const TEST_WORKERS = Math.max(1, Math.min(8, os.availableParallelism()));

// In dev (`pnpm dev:web`) proxy /api to the local Nest API so the SPA works
// without Caddy. In production Caddy does the routing and this is unused.
// The proxy target is env-overridable so the same config works BOTH on the host
// (default localhost:3000) AND inside the `web-dev` container (VITE_API_PROXY_TARGET
// = http://api-dev:3000 over the compose network — see docker-compose.dev.yml).
const API_PROXY_TARGET = process.env.VITE_API_PROXY_TARGET || 'http://localhost:3000';

export default defineConfig({
  plugins: [react()],
  // A STATIC boolean (not a runtime env lookup) so rollup constant-folds the
  // `if (__MOCK__)` seams and dead-code-eliminates the @idlezero/web-mock dynamic
  // import from a production build (VITE_MOCK unset → false → mock chunk dropped).
  // Verified by grepping dist/ for mock markers (deploy-safety, §4.0).
  define: {
    // A VALUE, not mere presence: `!!process.env.VITE_MOCK` made `VITE_MOCK=0` and `VITE_MOCK=false` mean ON,
    // so a shell that exported either would silently run the real-build profile as a mock one (round-5 review).
    __MOCK__: JSON.stringify(!['', '0', 'false', undefined].includes(process.env.VITE_MOCK)),
  },
  // Workspace packages ship raw TS (consumed as source) — don't pre-bundle them so
  // vite/esbuild transpiles them on the fly.
  optimizeDeps: {
    exclude: ['@idlezero/web-mock', '@idlezero/contracts'],
    // Pre-bundle the heavy deps EAGERLY at startup so Vite never has to RE-optimize them mid-session
    // (a mid-session re-optimize mints a fresh `browserHash` and 502s/ERR_FAILs the stale chunk URLs an
    // already-loaded tab still holds). NOTE: @tabler/icons-react is deliberately NOT here — the app never
    // imports its ~4,700-icon barrel; icons come from `src/icons.ts`, which deep-imports only the ~31 used
    // icon modules (see that file). Barrel-optimizing tabler is what exploded dev into thousands of
    // chunk-*.js requests → net::ERR_FAILED storm.
    include: ['@mantine/core', '@mantine/hooks', '@mantine/notifications'],
  },
  server: {
    port: Number(process.env.VITE_PORT) || 5173,
    // This machine only by default (SEC-P2-013): a development server has no business on the local network
    // unless the developer says so. DEV_BIND_HOST=0.0.0.0 in the private environment opens it (a reverse proxy
    // in a container needs that); a `--host` flag still wins, which is how the web-dev container listens on
    // every interface of the container. HMR still connects to the page origin unless overridden below.
    host: process.env.DEV_BIND_HOST || '127.0.0.1',
    // When served behind a proxied domain (e.g. dev-local.idlezero.example via NPM → host.docker.internal:21000),
    // Vite must ALLOW that Host header, and its HMR websocket must target the public origin (wss://<domain>:443)
    // instead of the page-origin default. All env-gated so localhost dev is untouched when unset.
    allowedHosts: process.env.VITE_ALLOWED_HOSTS ? process.env.VITE_ALLOWED_HOSTS.split(',') : undefined,
    hmr: process.env.VITE_HMR_HOST
      ? { host: process.env.VITE_HMR_HOST, protocol: process.env.VITE_HMR_PROTOCOL || 'wss', clientPort: Number(process.env.VITE_HMR_CLIENT_PORT) || 443 }
      : undefined,
    // Docker bind mounts don't forward inotify events, so Vite's watcher misses edits
    // (no HMR). In the container we set VITE_USE_POLLING=1 to poll instead; on the host
    // it stays event-based (fast). Vite reads this from config, NOT from CHOKIDAR_USEPOLLING.
    watch: process.env.VITE_USE_POLLING
      ? { usePolling: true, interval: 300 }
      : undefined,
    proxy: {
      '/api': {
        target: API_PROXY_TARGET,
        changeOrigin: true,
      },
    },
  },
  build: {
    manifest: true,
    outDir: 'dist',
    sourcemap: false,
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: './src/test/setup.ts',
    /**
     * A HANG detector, not a load detector (2026-07-27).
     *
     * `verify.sh` runs several suites concurrently, and the api step now includes a static gate that type-checks the
     * whole api in one pass — real CPU. Under that load four multi-step wizard tests that finish in about a second on
     * an idle box were starved past vitest's 5s default and reported as timeouts, failing a run in which every
     * assertion was fine. Raising the ceiling does not hide a hang: a genuinely stuck test still fails, just at 15s.
     * The alternative — lowering verify's concurrency — would slow every run to protect four tests.
     */
    testTimeout: 15_000,
    css: false,
    // The visual harness and its `node:test` files (the browser audit runs via `test:visual`) are not vitest suites:
    // collected by the default glob they fail with "No test suite found" (2026-10-28, caught by verify's web-unit step).
    exclude: [...configDefaults.exclude, 'visual/**'],
    // Inline the workspace TS packages so vitest transpiles them (not externalized).
    server: { deps: { inline: ['@idlezero/web-mock', '@idlezero/contracts'] } },
    // (No `minWorkers`: it adds nothing over the cap here and was removed in Vitest 4 — leaving it
    // out keeps the upgrade clean. scripts/verify.sh passes --maxWorkers explicitly, which wins.)
    maxWorkers: TEST_WORKERS,
  },
});
