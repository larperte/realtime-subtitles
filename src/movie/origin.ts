// What an upload's name, flags and notes say about where its text came from.
// OpenSubtitles has no "official" flag, so this is evidence rather than proof.

/** Where the text given to the translator came from. */
export type SourceOrigin = 'playback' | 'official' | 'unconfirmed'

export const originLabels: Record<SourceOrigin, string> = {
  playback: '片源自带字幕', official: '上传者标为官方或 CC', unconfirmed: '来源未确认',
}

export interface UploadFacts {
  release?: string
  filename?: string
  comments?: string
  hearingImpaired?: boolean
  trusted?: boolean
  aiTranslated?: boolean
  machineTranslated?: boolean
}

export interface UploadOrigin {
  /** 2: marked official or CC. 1: trusted uploader. 0: unknown. */
  tier: 0 | 1 | 2
  machine: boolean
}

export function uploadOrigin(facts: UploadFacts): UploadOrigin {
  const text = [facts.release, facts.filename, facts.comments].filter(Boolean).join(' \n ')
    .normalize('NFKC').toLowerCase().replace(/[._]+/g, ' ')
    // “not AI-generated”, “no SDH” and “非官方” deny what follows them.
    .replace(/\b(?:not|non|no|without)\b[^,;\n]{0,30}/g, ' ').replace(/非官方|不是官方/g, ' ')
  const machine = Boolean(facts.aiTranslated || facts.machineTranslated) ||
    /\b(?:ai|machine|google|deepl|chat ?gpt|gpt|auto(?:matic(?:ally)?)?)[ -]*(?:translat|generat|transcri)|\bwhisper(?:x| ai)?\b|机翻|機翻|机器翻译|機器翻譯|机器生成|ai ?(?:翻译|翻譯|字幕)|自動生成|自动生成/.test(text)
  // Typed by ear by the uploader: such a file can also carry the hearing-impaired flag.
  const transcribed = /\btranscri(?:bed|pts?|ption)\b|听译|聽譯|自制|自製|自作|作成/.test(text)
  // A versioned private file is not a disc or streaming release just because it describes sounds.
  const homemade = /\bv ?\d+\b|変更点|変更しました/.test(text)
  const marked = /\bretail\b|\bofficial\b|\bsdh\b|\[cc\]|\bclosed[ -]*captions?\b|官方/.test(text)
  const tier = machine || transcribed ? 0 : marked || (facts.hearingImpaired && !homemade) ? 2 : facts.trusted ? 1 : 0
  return { tier, machine }
}

/** One disc of a film split into several files, such as “CD1” or “2of3”. */
export function namesOnePart(...names: string[]): boolean {
  const text = names.join(' ').toLowerCase()
  const parts = new Set(Array.from(text.matchAll(/(?:^|[^a-z0-9])(?:cd|dis[ck])[ ._-]?([1-9])(?![0-9])/g), m => m[1]))
  for (const m of text.matchAll(/(?:^|[^0-9])([1-9])[ ._-]?of[ ._-]?([2-9])(?![0-9])/g)) parts.add(m[1])
  return parts.size === 1
}
