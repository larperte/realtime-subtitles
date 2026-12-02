import { serviceFetch } from '../service'
import { HAS_SUB_REST, SERVICE_BASE } from '../config'

export interface MovieChoice {
  imdbId: string
  title: string
  year: number | null
}

export const OS_BASE = SERVICE_BASE + '/opensubtitles/api/v1'

export function movieLabel(movie: MovieChoice): string {
  return movie.year ? `${movie.title} (${movie.year})` : movie.title
}

export async function searchMovies(query: string, signal?: AbortSignal): Promise<MovieChoice[]> {
  const title = query.trim()
  if (!title) return []
  try {
    const url = `https://v3-cinemeta.strem.io/catalog/movie/top/search=${encodeURIComponent(title)}.json`
    const res = await fetch(url, { signal })
    if (!res.ok) throw new Error(`Cinemeta HTTP ${res.status}`)
    const json = await res.json() as { metas: { id: string; name: string; releaseInfo?: string }[] }
    const choices = json.metas
      .filter(m => /^tt\d+$/.test(m.id) && m.name)
      .slice(0, 12)
      .map(m => ({ imdbId: m.id, title: m.name, year: parseInt(m.releaseInfo ?? '', 10) || null }))
    if (choices.length || !HAS_SUB_REST) return choices
  } catch (err) {
    if (signal?.aborted || !HAS_SUB_REST) throw err
  }

  const params = new URLSearchParams({ query: title, type: 'movie' })
  const res = await serviceFetch(`${OS_BASE}/subtitles?${params}`, { signal })
  if (!res.ok) throw new Error(`OpenSubtitles HTTP ${res.status}`)
  const json = await res.json() as {
    data: { attributes: { feature_details?: { imdb_id?: number; title?: string; year?: number } } }[]
  }
  const choices = new Map<string, MovieChoice>()
  for (const row of json.data) {
    const feature = row.attributes.feature_details
    if (!feature?.imdb_id || !feature.title) continue
    const imdbId = 'tt' + String(feature.imdb_id).padStart(7, '0')
    choices.set(imdbId, { imdbId, title: feature.title, year: feature.year || null })
  }
  return Array.from(choices.values()).slice(0, 12)
}
