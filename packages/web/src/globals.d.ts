// Build-time constant injected by vite (`define` in vite.config.ts): true only when
// VITE_MOCK is set at vite startup. A static literal so the production build
// dead-code-eliminates the dev-only @idlezero/web-mock import (proven mock-free).
declare const __MOCK__: boolean;
