/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BETA_ACCESS?: string
  readonly VITE_HAS_STT?: string
  readonly VITE_HAS_SUB_REST?: string
  readonly VITE_SERVICE_BASE?: string
  readonly VITE_STT_MODEL?: string
  readonly VITE_STT_LANGUAGE?: string
  readonly VITE_STT_SILENCE_RMS?: string
  readonly VITE_TARGET_LANGUAGE?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
