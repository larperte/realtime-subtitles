import { BETA_ACCESS, SERVICE_BASE, TRANSLATION_ENDPOINT } from './config'

let accessCode = ''
let onRejected: (() => void) | undefined

export function hasServiceAccess() {
  return !BETA_ACCESS || Boolean(accessCode)
}

export function setBetaCode(code: string) {
  accessCode = code
}

export function onBetaCodeRejected(fn: () => void) {
  onRejected = fn
}

const methods: Record<string, string[]> = {
  '/api/speech': ['POST'],
  '/api/translate-track': ['GET', 'POST'],
  '/opensubtitles/api/v1/subtitles': ['GET'],
  '/opensubtitles/api/v1/download': ['POST'],
}

export function betaServiceBase() {
  const url = new URL(SERVICE_BASE || '/', location.href)
  return url.origin + url.pathname.replace(/\/+$/, '')
}

function authorizedFetch(url: string, init: RequestInit, code: string) {
  const target = new URL(url, location.href)
  const base = betaServiceBase()
  const endpoint = target.origin + target.pathname
  const method = (init.method || 'GET').toUpperCase()
  const allowed = Object.entries(methods).some(([path, verbs]) => endpoint === base + path && verbs.includes(method))
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
  if (!allowed || target.username || target.password ||
      (target.protocol !== 'https:' && !(loopback && target.protocol === 'http:'))) {
    throw new Error('Beta 服务地址无效')
  }
  const headers = new Headers(init.headers)
  headers.set('Authorization', 'Bearer ' + code)
  return fetch(target.href, { ...init, headers, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' })
}

// Only the four service endpoints use this wrapper. Catalogue and downloaded
// SRT URLs come from third parties and always use a separate, plain fetch.
export async function serviceFetch(url: string, init: RequestInit = {}) {
  if (!BETA_ACCESS) return fetch(url, init)
  const code = accessCode
  if (!code) throw new Error('请先输入 Beta 访问码')
  const res = await authorizedFetch(url, init, code)
  if (res.status === 401) {
    const body = await res.clone().json().catch(() => null)
    if (body?.error === 'unauthorized' && accessCode === code) {
      accessCode = ''
      onRejected?.()
    }
  }
  return res
}

export function validateBetaCode(code: string, signal: AbortSignal) {
  return authorizedFetch(TRANSLATION_ENDPOINT, { cache: 'no-store', signal }, code)
}
