import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { betaServiceBase, hasServiceAccess, onBetaCodeRejected, setBetaCode, validateBetaCode } from './service'

export async function mountBetaAccess(bridge: EvenAppBridge, changed: () => void) {
  const panel = document.createElement('details')
  panel.className = 'card beta-access'
  panel.innerHTML = `
    <summary>连接 Beta 服务</summary>
    <form>
      <label class="label" for="betaCode">Beta 访问码</label>
      <input id="betaCode" class="movie-input" type="password" autocomplete="off" autocapitalize="none"
             spellcheck="false" required maxlength="1024">
      <div class="beta-actions">
        <button type="submit">连接</button>
        <button type="button" hidden>清除访问码</button>
      </div>
      <span class="beta-result" role="status"></span>
    </form>`
  const form = panel.querySelector('form')!
  const summary = panel.querySelector('summary')!
  const input = panel.querySelector('input')!
  const save = panel.querySelector<HTMLButtonElement>('button[type=submit]')!
  const clear = panel.querySelector<HTMLButtonElement>('button[type=button]')!
  const result = panel.querySelector<HTMLElement>('.beta-result')!
  const storageKey = 'beta-access/' + betaServiceBase()
  let writes = Promise.resolve(true)
  function persist(code: string) {
    writes = writes.then(() => bridge.setLocalStorage(storageKey, code)).catch(() => false)
    return writes
  }
  function render() {
    const connected = hasServiceAccess()
    summary.textContent = connected ? 'Beta 访问码已设置' : '连接 Beta 服务'
    save.textContent = connected ? '更换访问码' : '连接'
    clear.hidden = !connected
    panel.open = !connected
    input.value = ''
  }
  let revision = 0
  // This panel is inserted after local storage has been read, so a late read
  // cannot overwrite a tester's freshly entered code.
  const saved = await bridge.getLocalStorage(storageKey).catch(() => '')
  setBetaCode(saved || '')
  render()
  document.getElementById('seekForm')!.after(panel)
  onBetaCodeRejected(() => {
    revision++
    render()
    save.disabled = false
    result.textContent = '访问码已失效，请重新输入'
    void persist('')
    changed()
  })
  input.addEventListener('input', () => {
    revision++
    save.disabled = false
    result.textContent = ''
  })
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const code = input.value.trim()
    if (!code || /\s/.test(code)) { result.textContent = '访问码格式有误'; return }
    const attempt = ++revision
    save.disabled = true
    result.textContent = '正在验证…'
    try {
      const res = await validateBetaCode(code, AbortSignal.timeout(10000))
      if (attempt !== revision) return
      if (res.status === 401) { result.textContent = '访问码无效'; return }
      if (res.status !== 200 || typeof (await res.json())?.configured !== 'boolean') throw new Error('Service unavailable')
      if (attempt !== revision) return
      setBetaCode(code)
      render()
      result.textContent = ''
      changed()
      if (!await persist(code) && attempt === revision) {
        panel.open = true
        result.textContent = '已连接，本次访问码未保存'
      }
    } catch {
      if (attempt === revision) result.textContent = '无法连接 Beta 服务，请重试'
    } finally {
      if (attempt === revision) save.disabled = false
    }
  })
  clear.addEventListener('click', async () => {
    const attempt = ++revision
    setBetaCode('')
    render()
    save.disabled = false
    result.textContent = ''
    changed()
    if (!await persist('') && attempt === revision) {
      result.textContent = '本次已断开，设备未确认清除'
      clear.hidden = false
    }
  })
}
