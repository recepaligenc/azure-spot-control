// Type declarations for the deep per-icon module imports used by `src/icons.ts`.
//
// @tabler/icons-react 3.x ships no `exports` subpath map and no per-icon `.d.ts` beside the `.mjs`
// files, so under `moduleResolution: bundler` an import of
// '@tabler/icons-react/dist/esm/icons/IconX.mjs' resolves at runtime (Vite reads the .mjs) but has NO
// types — `tsc` errors. Every icon module default-exports the same Tabler icon component, so declare
// that one shape for the whole family via a single wildcard ambient module.
declare module '@tabler/icons-react/dist/esm/icons/*.mjs' {
  import type { Icon } from '@tabler/icons-react';
  const component: Icon;
  export default component;
}
