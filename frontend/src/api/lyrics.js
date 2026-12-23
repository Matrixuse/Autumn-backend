const LYRICS_CACHE_TTL_MS = 10 * 60 * 1000
const lyricsCache = new Map()
const pendingLyricsRequests = new Map()
const definitiveStatuses = new Set(['available', 'unavailable'])
const knownStatuses = new Set(['available', 'unavailable', 'identifier_missing', 'partial', 'unknown', 'provider_disabled'])
const knownLyricsTypes = new Set(['synchronized', 'static', 'none'])

export const shouldRequestLyrics = () => true

export const getActiveLyricIndex = (lines, positionSeconds) => {
  if (!Array.isArray(lines) || !lines.length) return -1
  const positionMs = Math.max(0, Number(positionSeconds) || 0) * 1000
  let low = 0
  let high = lines.length - 1
  let activeIndex = -1

  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    if (Number(lines[middle]?.timeMs) <= positionMs) {
      activeIndex = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }

  return activeIndex
}

export const scrollActiveLyricIntoView = (element, reducedMotion = false) => {
  if (typeof element?.scrollIntoView !== 'function') return
  element.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' })
}

export const fetchSongLyrics = async (songId, apiClient) => {
  const id = String(songId || '').trim()
  if (!id) throw new Error('A song ID is required to fetch lyrics.')
  if (!apiClient || typeof apiClient.get !== 'function') {
    throw new Error('A configured API client is required to fetch lyrics.')
  }

  const cached = lyricsCache.get(id)
  if (cached && cached.expiresAt > Date.now()) return cached.value
  if (cached) lyricsCache.delete(id)
  if (pendingLyricsRequests.has(id)) return pendingLyricsRequests.get(id)

  const request = apiClient.get(`/songs/${encodeURIComponent(id)}/lyrics`)
    .then((response) => {
      const body = response.data
      const data = body?.data
      if (body?.success !== true || !data || typeof data.lyrics !== 'string') {
        throw new Error('The lyrics service returned an invalid response.')
      }

      let status = knownStatuses.has(data.status)
        ? data.status
        : data.lyrics.trim() ? 'available' : 'unknown'
      if (status === 'available' && !data.lyrics.trim()) status = 'unknown'
      if (status === 'unavailable' && data.hasLyrics !== false) status = 'unknown'
      const syncedLyrics = Array.isArray(data.syncedLyrics)
        ? data.syncedLyrics.filter((line) => Number.isFinite(line?.timeMs) && line.timeMs >= 0 && typeof line.text === 'string')
        : []
      const lyricsType = knownLyricsTypes.has(data.lyricsType)
        ? data.lyricsType
        : syncedLyrics.length ? 'synchronized' : data.lyrics.trim() ? 'static' : 'none'
      const result = {
        lyrics: data.lyrics,
        hasLyrics: data.hasLyrics === true,
        status,
        copyright: typeof data.copyright === 'string' ? data.copyright : null,
        lyricsType,
        syncedLyrics
      }
      if (definitiveStatuses.has(status)) {
        lyricsCache.set(id, { value: result, expiresAt: Date.now() + LYRICS_CACHE_TTL_MS })
      }
      return result
    })
    .finally(() => {
      if (pendingLyricsRequests.get(id) === request) pendingLyricsRequests.delete(id)
    })

  pendingLyricsRequests.set(id, request)
  return request
}