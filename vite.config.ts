import { fileURLToPath } from 'node:url'
import { defineConfig, loadEnv, type ProxyOptions } from 'vite'
import { claudeSubtitles } from './server/claude.mjs'

const root = fileURLToPath(new URL('.', import.meta.url))
const publicSettings = [
  'VITE_STT_MODEL', 'VITE_STT_LANGUAGE', 'VITE_STT_SILENCE_RMS', 'VITE_TARGET_LANGUAGE',
  'VITE_SUB_SOURCE', 'VITE_SUB_TARGET', 'VITE_TIMELINE_POLL_MS', 'VITE_DRIFT_WINDOW_MS',
  'VITE_SERVICE_BASE',
]

// Each credential goes only to its configured provider and route.
function provider(endpoint: string, headers: Record<string, string>): ProxyOptions {
  const upstream = new URL(endpoint)
  return {
    target: upstream.origin, changeOrigin: true, headers, proxyTimeout: 15000,
    rewrite(path) {
      const query = new URL(path, 'http://localhost').searchParams
      for (const [key, value] of upstream.searchParams) query.set(key, value)
      return upstream.pathname + (query.size ? '?' + query.toString() : '')
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, root, ['VITE_', 'ANTHROPIC_']), ...process.env }
  const apiKey = env.ANTHROPIC_API_KEY?.trim()
  const translate = claudeSubtitles({
    apiKey, workspaceId: env.ANTHROPIC_WORKSPACE_ID?.trim(),
    cacheDir: env.EVEN_SUBTITLE_CACHE_DIR || undefined,
    model: env.ANTHROPIC_MODEL?.trim() || undefined, language: env.VITE_TARGET_LANGUAGE?.trim() || undefined,
  })
  const beta = env.VITE_BETA_ACCESS === '1'
  const flags = {
    VITE_BETA_ACCESS: beta ? '1' : '',
    VITE_HAS_STT: (beta ? env.VITE_HAS_STT === '1' : Boolean(env.VITE_STT_API_KEY)) ? '1' : '',
    VITE_HAS_SUB_REST: (beta ? env.VITE_HAS_SUB_REST === '1' : Boolean(env.VITE_SUB_API_KEY)) ? '1' : '',
  }
  const settings = Object.fromEntries(publicSettings.map(k => [k, env[k] || '']))
  const proxy = {
    '^/api/speech(?:\\?|$)': provider(env.VITE_STT_ENDPOINT || 'https://api.deepgram.com/v1/listen', {
      Authorization: 'Token ' + (env.VITE_STT_API_KEY || ''),
    }),
    '^/opensubtitles/api/v1/(subtitles|download)(?:\\?|$)': {
      target: 'https://api.opensubtitles.com', changeOrigin: true, proxyTimeout: 15000,
      headers: { 'Api-Key': env.VITE_SUB_API_KEY || '', 'User-Agent': 'RealtimeSubtitles v0.1' },
      rewrite: (path: string) => path.replace(/^\/opensubtitles/, ''),
    },
  }
  return {
    base: './',
    plugins: [{
      name: 'claude-subtitle-service',
      configureServer(server) { server.middlewares.use(translate) },
      configurePreviewServer(server) { server.middlewares.use(translate) },
    }],
    // Explicitly allow only public settings into Vite's client environment.
    envPrefix: [],
    define: Object.fromEntries(Object.entries({ ...settings, ...flags }).map(([k, v]) => [
      'import.meta.env.' + k, JSON.stringify(v),
    ])),
    server: { host: '127.0.0.1', port: 5173, proxy },
    preview: { host: '127.0.0.1', proxy },
    build: { target: 'esnext' },
  }
})
