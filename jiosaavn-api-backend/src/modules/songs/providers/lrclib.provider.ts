import process from 'node:process'
import {
  isCompatibleLyricsCandidate,
  isLyricsLanguageCompatible,
  normalizeLyricsText,
  parseLrcLyrics,
  scoreLyricsCandidate,
  type LyricsCandidate,
  type RecordingMetadata,
  type TimedLyricLine
} from '#modules/songs/helpers/lyrics.helper'

type LrclibRecord = {
  id?: number | string
  trackName?: unknown
  artistName?: unknown
  albumName?: unknown
  duration?: unknown
  language?: unknown
  instrumental?: unknown
  plainLyrics?: unknown
  syncedLyrics?: unknown
  hasWordSync?: unknown
}

type ProviderFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export type LyricsProviderResult = {
  lyrics: string
  syncedLyrics: TimedLyricLine[]
  lyricsType: 'synchronized' | 'static' | 'none'
  status: 'available' | 'unavailable' | 'unknown'
}

const EMPTY_RESULT: LyricsProviderResult = {
  lyrics: '',
  syncedLyrics: [],
  lyricsType: 'none',
  status: 'unknown'
}

const readDuration = (value: unknown) => {
  const duration = Number(value)
  return Number.isFinite(duration) && duration > 0 ? duration : null
}

const toCandidate = (record: LrclibRecord): LyricsCandidate => ({
  id: record.id,
  title: typeof record.trackName === 'string' ? record.trackName : '',
  artist: typeof record.artistName === 'string' ? record.artistName : '',
  album: typeof record.albumName === 'string' ? record.albumName : null,
  duration: readDuration(record.duration),
  language: typeof record.language === 'string' ? record.language : null,
  instrumental: record.instrumental === true
})

const toRecording = (song: RecordingMetadata): RecordingMetadata => ({
  ...song,
  duration: readDuration(song.duration)
})

const parseRetryAfter = (value: string | null) => {
  if (!value) return 0
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0
}

const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds))

export class LrclibProvider {
  private readonly fetcher: ProviderFetch
  private readonly cacheTtlMs: number
  private readonly minimumIntervalMs: number
  private readonly cache = new Map<string, { expiresAt: number; result: LyricsProviderResult }>()
  private readonly pending = new Map<string, Promise<LyricsProviderResult>>()
  private queue: Promise<void> = Promise.resolve()
  private lastRequestAt = 0

  constructor(options: { fetcher?: ProviderFetch; cacheTtlMs?: number; minimumIntervalMs?: number } = {}) {
    this.fetcher = options.fetcher || fetch
    const configuredCacheTtl = Number(process.env.AUTUMN_LYRICS_CACHE_TTL_MS)
    this.cacheTtlMs = options.cacheTtlMs ?? (process.env.AUTUMN_LYRICS_CACHE_TTL_MS
      ? Math.max(0, Number.isFinite(configuredCacheTtl) ? configuredCacheTtl : 600_000)
      : 600_000)
    this.minimumIntervalMs = options.minimumIntervalMs ?? 250
  }

  getLyrics(recording: RecordingMetadata): Promise<LyricsProviderResult> {
    const canonical = toRecording(recording)
    const key = JSON.stringify(canonical)
    const cached = this.cache.get(key)
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.result)
    if (cached) this.cache.delete(key)
    const pending = this.pending.get(key)
    if (pending) return pending

    const request = this.resolveLyrics(canonical)
      .then((result) => {
        if (this.cacheTtlMs > 0) {
          this.cache.set(key, { result, expiresAt: Date.now() + this.cacheTtlMs })
          if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value as string)
        }
        return result
      })
      .finally(() => {
        if (this.pending.get(key) === request) this.pending.delete(key)
      })
    this.pending.set(key, request)
    return request
  }

  private requestJson(url: URL): Promise<unknown> {
    const execute = async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const spacing = this.minimumIntervalMs - (Date.now() - this.lastRequestAt)
        if (spacing > 0) await wait(spacing)

        let response: Response
        try {
          response = await this.fetcher(url, {
            headers: {
              Accept: 'application/json',
              'User-Agent': 'Autumn Player/2.0 (https://github.com/Matrixuse/Autumn-backend)'
            },
            signal: AbortSignal.timeout(10_000)
          })
        } catch (error) {
          if (error instanceof Error && error.name === 'TimeoutError') throw error
          throw new Error('LRCLIB request failed')
        } finally {
          this.lastRequestAt = Date.now()
        }

        if (response.ok) return response.json()
        if ((response.status === 429 || response.status === 503) && attempt < 2) {
            const retryDelay = parseRetryAfter(response.headers.get('Retry-After'))
          await wait(retryDelay + Math.floor(Math.random() * retryDelay * 0.3))
          continue
        }
        const error = new Error(`LRCLIB responded with ${response.status}`)
        error.name = response.status === 404 ? 'NotFoundError' : response.status === 429 ? 'RateLimitError' : 'ProviderError'
        throw error
      }

      throw new Error('LRCLIB request failed')
    }

    const request = this.queue.then(execute)
    this.queue = request.then(() => undefined, () => undefined)
    return request
  }

  private async resolveLyrics(recording: RecordingMetadata): Promise<LyricsProviderResult> {
    const searchUrl = new URL('https://lrclib.net/api/v2/search')
    searchUrl.searchParams.set('track_name', recording.title)
    searchUrl.searchParams.set('artist_name', recording.artist)
    if (recording.album) searchUrl.searchParams.set('album_name', recording.album)
    const searchResult = await this.requestJson(searchUrl)
    if (!Array.isArray(searchResult)) return EMPTY_RESULT

    const candidates = (searchResult as LrclibRecord[])
      .map((record) => ({ record, candidate: toCandidate(record) }))
      .filter(({ candidate }) => isCompatibleLyricsCandidate(recording, candidate))
      .sort((first, second) => scoreLyricsCandidate(recording, second.candidate).score - scoreLyricsCandidate(recording, first.candidate).score)

    for (const { record } of candidates) {
      if (record.id == null) continue
      let detail: LrclibRecord
      try {
        detail = await this.requestJson(new URL(`https://lrclib.net/api/get/${encodeURIComponent(String(record.id))}`)) as LrclibRecord
      } catch (error) {
        if (error instanceof Error && error.name === 'NotFoundError') continue
        throw error
      }
      const detailCandidate = toCandidate(detail)
      if (!isCompatibleLyricsCandidate(recording, detailCandidate)) continue

      const plainLyrics = normalizeLyricsText(detail.plainLyrics)
      const hasWordSync = detail.hasWordSync === true
      const syncedLyrics = hasWordSync ? [] : parseLrcLyrics(detail.syncedLyrics)
      const lyrics = plainLyrics || (syncedLyrics.length ? syncedLyrics.map((line) => line.text).join('\n') : '')
      if (!lyrics || !isLyricsLanguageCompatible(recording.language, lyrics)) continue

      return {
        lyrics,
        syncedLyrics,
        lyricsType: syncedLyrics.length ? 'synchronized' : 'static',
        status: 'available'
      }
    }

    return EMPTY_RESULT
  }
}