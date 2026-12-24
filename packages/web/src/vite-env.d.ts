/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** When set ("1"/"true"), the app installs the mock-fetch layer and runs on mock data. */
  readonly VITE_MOCK?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
