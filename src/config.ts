// Centralized runtime configuration. Everything reads from Vite env so the app
// can be pointed at its service without embedding provider credentials.
// Copy `.env.example` to `.env.local` and fill in the keys.

const env = import.meta.env as Record<string, string | undefined>

/** Read a Vite env var with a default. Returns '' when both are unset. */
export function getViteEnv(key: string, fallback = ''): string {
  const v = env[key]
  return v === undefined || v === '' ? fallback : v
}

// The dev/preview server owns provider credentials. A separately hosted phone
// build may point these same routes at its own service origin and path prefix.
export const SERVICE_BASE = getViteEnv('VITE_SERVICE_BASE').replace(/\/+$/, '')
export const BETA_ACCESS = getViteEnv('VITE_BETA_ACCESS') === '1'
export const STT_ENDPOINT = SERVICE_BASE + '/api/speech'
export const TRANSLATION_ENDPOINT = SERVICE_BASE + '/api/translate-track'
export const HAS_STT = getViteEnv('VITE_HAS_STT') === '1'
export const HAS_SUB_REST = getViteEnv('VITE_HAS_SUB_REST') === '1'

// Human-readable target language for the subtitle translator.
export const TARGET_LANGUAGE = getViteEnv('VITE_TARGET_LANGUAGE', 'Chinese (Simplified)')

// Subtitle files and manual alignment.
// ISO 639-1 code of the subtitle track to fetch for DISPLAY (e.g. "zh", "en", "ja").
export const SUB_TARGET = getViteEnv('VITE_SUB_TARGET', 'zh')
// Initial dialogue language in the movie picker, used for calibration and source subtitles.
export const SUB_SOURCE = getViteEnv('VITE_SUB_SOURCE', 'en')
// Poll the subtitle timeline this often (ms).
export const TIMELINE_POLL_MS = Number(getViteEnv('VITE_TIMELINE_POLL_MS', '200')) || 200
// How wide (ms) the drift-correction search looks around the current time.
export const DRIFT_WINDOW_MS = Number(getViteEnv('VITE_DRIFT_WINDOW_MS', '90000')) || 90_000
