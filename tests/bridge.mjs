// Test double for the device boundary. Each browser context gets fresh storage.
const listeners = new Set()
const device = window.testGlasses = {
  mic: false, micRequests: [], micChanges: [], closeReplies: [], rebuilds: 0, containers: {}, frames: [],
  samplingReplies: [], samplingWrites: 0, statusAtMicOpen: [],
  installPage(page) {
    if (page.containerTotalNum !== page.textObject.length) throw new Error('Wrong count of text containers')
    this.containers = {}
    for (const container of page.textObject) {
      this.containers[container.containerName] = { ...container }
      this.render(container)
    }
  },
  render({ containerID, containerName, content }) {
    const container = this.containers[containerName]
    if (!container || container.containerID !== containerID) throw new Error('Unknown text container: ' + containerName)
    container.content = content
    this.frames.push({ containerName, content, time: performance.now() })
  },
  emit(event) { for (const listener of listeners) listener(event) },
  audio(speechChunks = 8, silentChunks = 8, amplitude = 1500) {
    const speech = new Int16Array(1600)
    for (let i = 0; i < speech.length; i++) speech[i] = i % 20 < 10 ? amplitude : -amplitude
    for (let i = 0; i < speechChunks + silentChunks; i++) {
      if (this.mic) this.emit({ audioEvent: { audioPcm: i < speechChunks ? new Uint8Array(speech.buffer) : new Uint8Array(3200) } })
    }
  },
  speak() {
    if (!this.mic) return
    const capture = this.micChanges.length
    this.audio(1, 0)
    for (let i = 1; i < 34; i++) {
      window.setTimeout(() => {
        if (this.micChanges.length === capture) this.audio(i < 18 ? 1 : 0, i < 18 ? 0 : 1)
      }, i * 100)
    }
  },
}
const bridge = {
  async audioControl(on) {
    device.micRequests.push(on)
    if (on) device.statusAtMicOpen.push(device.containers.calibration?.content)
    if (on && device.pendingMicPermission) await device.pendingMicPermission
    if (on && window.denyMic) return false
    const reply = !on && device.closeReplies.shift()
    if (reply === 'throw') throw new Error('Device disconnected')
    if (reply === 'refused') return false
    device.mic = on
    device.micChanges.push(on)
    return window.micReportsState ? on : true
  },
  async createStartUpPageContainer(page) {
    if (window.testStartupResult === 1) {
      // The simulator keeps this native container when its WebView reloads.
      device.installPage({ containerTotalNum: 1, textObject: [
        { containerID: 1, containerName: 'subtitle', content: '旧版字幕' },
      ] })
    }
    if (window.testStartupResult) return window.testStartupResult
    device.installPage(page)
    return 0
  },
  async rebuildPageContainer(page) {
    device.rebuilds++
    if (window.testRebuildFailure) return false
    device.installPage(page)
    return true
  },
  async textContainerUpgrade(update) {
    if (update.containerName === 'calibration' && update.content === '采样中') {
      device.samplingWrites++
      const reply = device.samplingReplies.shift()
      if (reply === 'throw') throw new Error('Display bridge unavailable')
      if (reply === false) return false
    }
    device.render(update)
    return true
  },
  async getLocalStorage(key) {
    if (window.deviceStorageFailure === 'throw') throw new Error('Storage unavailable')
    if (window.deviceStorageFailure === 'deny') return ''
    return localStorage.getItem(key) || ''
  },
  async setLocalStorage(key, value) {
    if (window.deviceStorageFailure === 'throw') throw new Error('Storage unavailable')
    if (window.deviceStorageFailure === 'deny') return false
    await window.deviceStorageWait
    localStorage.setItem(key, value)
    return true
  },
  onEvenHubEvent(listener) { listeners.add(listener); return () => listeners.delete(listener) },
  async shutDownPageContainer() { return true },
}
export async function waitForEvenAppBridge() { return bridge }
export class TextContainerProperty { constructor(data) { Object.assign(this, data) } }
export class CreateStartUpPageContainer extends TextContainerProperty {}
export class RebuildPageContainer extends TextContainerProperty {}
export class TextContainerUpgrade extends TextContainerProperty {}
export const OsEventTypeList = { CLICK_EVENT: 0, DOUBLE_CLICK_EVENT: 3, SYSTEM_EXIT_EVENT: 7, ABNORMAL_EXIT_EVENT: 6 }
