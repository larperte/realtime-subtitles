export const editionLabels = {
  auto: '自动', theatrical: '院线版', extended: '加长版', director: '导演剪辑版',
} as const

export type FilmEdition = keyof typeof editionLabels
type NamedEdition = Exclude<FilmEdition, 'auto'>
export type CutTag = NamedEdition | 'unknown' | 'nonextended' | 'other' | 'conflict'

export interface SubtitleFileOption {
  id: string
  label: string
  language: string
}
export type EditionSelection = FilmEdition | SubtitleFileOption

function words(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/['’]/g, '').replace(/[._\-()[\]{}]+/g, ' ').replace(/\s+/g, ' ').trim()
}

/** A disc format, download rank or a missing label cannot identify a film cut. */
export function releaseCut(release: string, filename = '', title = ''): CutTag {
  const movieTitle = words(title)
  let text = [release, filename].map(field => {
    const normalized = words(field)
    return movieTitle ? (' ' + normalized + ' ').replace(' ' + movieTitle + ' ', ' ') : normalized
  }).join(' ')
  // “Not Extended” identifies an excluded cut, not which one was used.
  const nonExtended = /\b(?:not|non)\s+(?:the\s+)?extended\b|(?:非|不是|非屬|非属)(?:加長|加长|延長|延长)版?/gu
  const positive = text.replace(nonExtended, ' ')
  const excludesExtended = positive !== text
  text = positive.replace(/\b(?:not|non)\s+(?:the\s+)?(?:theatrical|directors? (?:cut|edition|version))\b/g, ' ')
    .replace(/(?:非|不是)(?:院線|院线|影院|公映)版|(?:非|不是)(?:導演|导演)剪[輯辑]版?/gu, ' ')
  const found: NamedEdition[] = []
  if (/\btheatrical\b|\bcinema(?:tic)? (?:cut|version|edition)\b|(?:院線|院线|公映|影院|普通|標準|标准)版/u.test(text)) found.push('theatrical')
  if (/\bextended\b|(?:加長|加长|延長|延长)(?:剪[輯辑])?版/u.test(text)) found.push('extended')
  if (/\bdirectors? (?:cut|edition|version)\b|導演剪[輯辑]|导演剪[辑輯]/u.test(text)) found.push('director')
  if (found.length > 1 || (excludesExtended && found.includes('extended'))) return 'conflict'
  if (found.length) return found[0]
  if (/\b(?:unrated|uncut|final cut|ultimate cut|special edition)\b|未分[級级]|未[刪删][減减]|最終剪輯|最终剪辑/u.test(text)) return 'other'
  return excludesExtended ? 'nonextended' : 'unknown'
}
