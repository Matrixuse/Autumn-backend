import { getBestAudioUrl, getBestImageUrl } from '../utils/mediaQuality.js'

export const UP_NEXT_SOURCES = Object.freeze([
  'album',
  'playlist',
  'liked_music',
  'saved_library_collection',
  'quick_picks',
  'song_mixes',
  'search',
  'saved_library_individual'
])

const firstText = (...values) => values.find((value) => typeof value === 'string' && value.trim())?.trim()
const normalizeLanguage = (value) => String(value || '').trim().toLowerCase()
const isVerifiedLanguage = (value) => {
  const language = normalizeLanguage(value)
  return Boolean(language && !['unknown', 'various', 'null', 'undefined', 'multi'].includes(language))
}

const toArtistText = (value) => {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(toArtistText).filter(Boolean).join(', ')
  if (value && typeof value === 'object') return firstText(value.name, value.title)
  return ''
}

const getArtist = (song) => {
  const artists = song?.artists?.primary || song?.artists?.all
  const listedArtists = Array.isArray(artists)
    ? artists.map((artist) => firstText(artist?.name, artist?.title)).filter(Boolean).join(', ')
    : ''
  return firstText(toArtistText(song?.artist), listedArtists, song?.primaryArtists, song?.subtitle)
}

export const normalizeUpNextSong = (song = {}) => {
  const rawId = [song.id, song._id, song.musicId, song.trackId].find((value) => (
    (typeof value === 'string' && value.trim()) || (typeof value === 'number' && Number.isFinite(value))
  ))
  const id = rawId == null ? '' : String(rawId).trim()
  const title = firstText(song.title, song.name)
  const artist = getArtist(song)
  const image = getBestImageUrl(song.image || song.imageUrl || song.cover || song.artwork || song.thumbnail || song.images || [])
  const audio = getBestAudioUrl(song.audio || song.downloadUrl || song.more_info?.downloadUrl)
  const rawImage = firstText(song.image, song.imageUrl, song.cover, song.artwork, song.thumbnail)
  const rawAudio = firstText(song.audio, song.downloadUrl, song.more_info?.downloadUrl)
  const album = firstText(
    typeof song.album === 'string' ? song.album : song.album?.name,
    song.more_info?.album
  )
  const duration = Number(song.duration ?? song.more_info?.duration)
  const language = firstText(song.language, song.lang, song.more_info?.language)

  const normalized = { ...song }
  if (id) normalized.id = id
  else delete normalized.id
  if (title) normalized.title = title
  else delete normalized.title
  if (artist) normalized.artist = artist
  else delete normalized.artist
  if (image || rawImage) normalized.image = image || rawImage
  else delete normalized.image
  if (audio || rawAudio) normalized.audio = audio || rawAudio
  else delete normalized.audio
  if (album) normalized.album = album
  if (language) normalized.language = language
  else delete normalized.language
  if (Number.isFinite(duration) && duration > 0) normalized.duration = duration
  else delete normalized.duration
  return normalized
}

export const requestUpNextQueue = async (
  seedSong,
  source,
  { signal, targetCount = 50, apiClient, events = [], history = [], likedSongs = [] } = {}
) => {
  const normalizedSeed = normalizeUpNextSong(seedSong)
  if (!normalizedSeed.id || !normalizedSeed.title || !normalizedSeed.artist) {
    throw new Error('The selected song is missing an ID, title, or artist required for queue generation.')
  }
  if (!UP_NEXT_SOURCES.includes(source)) {
    throw new Error(`Unsupported UP NEXT playback source: ${String(source || '')}`)
  }
  if (!Number.isInteger(targetCount) || targetCount < 1) {
    throw new Error('UP NEXT targetCount must be a positive integer.')
  }
  if (!apiClient || typeof apiClient.post !== 'function') {
    throw new Error('UP NEXT requires the configured authenticated API client.')
  }

  const requestSeed = {
    id: normalizedSeed.id,
    title: normalizedSeed.title,
    artist: normalizedSeed.artist,
    ...(normalizedSeed.image ? { image: normalizedSeed.image } : {}),
    ...(normalizedSeed.audio ? { audio: normalizedSeed.audio } : {}),
    ...(normalizedSeed.album ? { album: normalizedSeed.album } : {}),
    ...(normalizedSeed.language ? { language: normalizedSeed.language } : {}),
    ...(Number.isFinite(normalizedSeed.duration) && normalizedSeed.duration > 0 ? { duration: normalizedSeed.duration } : {})
  }
  const response = await apiClient.post('/recommendations/up-next', {
    seedSong: requestSeed,
    source,
    targetCount,
    events: Array.isArray(events) ? events.slice(0, 50) : [],
    history: Array.isArray(history) ? history.slice(0, 200) : [],
    likedSongs: Array.isArray(likedSongs) ? likedSongs.slice(0, 200) : []
  }, { signal })
  const body = response.data
  const data = body?.data

  if (body?.success !== true || data?.mode !== 'intelligent_adaptive') {
    throw new Error('The UP NEXT service returned an unsuccessful or non-intelligent queue response.')
  }
  if (String(data.seedSongId || '') !== normalizedSeed.id) {
    throw new Error('The UP NEXT response seed does not match the selected song.')
  }
  if (data.source !== source) {
    throw new Error('The UP NEXT response source does not match the request.')
  }
  if (!Array.isArray(data.songs) || !data.songs.length) {
    throw new Error('The UP NEXT response did not contain a song queue.')
  }

  const responseSeed = normalizeUpNextSong(data.songs[0])
  if (responseSeed.id !== normalizedSeed.id) {
    throw new Error('The selected seed song is not first in the UP NEXT response.')
  }

  const responseSeedLanguage = normalizeLanguage(responseSeed.language)
  const diagnosticSeedLanguage = normalizeLanguage(data.diagnostics?.seedLanguage)
  if (
    isVerifiedLanguage(responseSeedLanguage)
    && isVerifiedLanguage(diagnosticSeedLanguage)
    && responseSeedLanguage !== diagnosticSeedLanguage
  ) {
    throw new Error('The UP NEXT response contains contradictory seed language metadata.')
  }
  const reportedSeedLanguage = isVerifiedLanguage(diagnosticSeedLanguage)
    ? diagnosticSeedLanguage
    : responseSeedLanguage
  const requestedSeedLanguage = normalizeLanguage(normalizedSeed.language)
  if (
    isVerifiedLanguage(requestedSeedLanguage)
    && isVerifiedLanguage(reportedSeedLanguage)
    && requestedSeedLanguage !== reportedSeedLanguage
  ) {
    throw new Error('The UP NEXT response seed language does not match the selected song.')
  }
  const seedLanguage = isVerifiedLanguage(diagnosticSeedLanguage)
    ? diagnosticSeedLanguage
    : isVerifiedLanguage(responseSeedLanguage)
      ? responseSeedLanguage
      : isVerifiedLanguage(requestedSeedLanguage) ? requestedSeedLanguage : ''
  const songs = [{
    ...normalizedSeed,
    ...responseSeed,
    ...(seedLanguage ? { language: seedLanguage } : {})
  }]
  const seenIds = new Set([normalizedSeed.id])
  let rejectedCount = 0

  for (const rawSong of data.songs.slice(1)) {
    const song = normalizeUpNextSong(rawSong)
    const language = normalizeLanguage(song.language)
    if (
      !song.id
      || !song.title
      || !song.artist
      || seenIds.has(song.id)
      || songs.length >= targetCount
      || !isVerifiedLanguage(seedLanguage)
      || !isVerifiedLanguage(language)
      || language !== seedLanguage
    ) {
      rejectedCount += 1
      continue
    }
    seenIds.add(song.id)
    songs.push({ ...song, language })
  }

  return {
    songs,
    requestId: typeof data.requestId === 'string' ? data.requestId : null,
    version: typeof data.version === 'string' ? data.version : null,
    generatedAt: typeof data.generatedAt === 'string' ? data.generatedAt : null,
    seedLanguage: seedLanguage || null,
    diagnostics: data.diagnostics && typeof data.diagnostics === 'object' ? data.diagnostics : null,
    httpStatus: response.status || 200,
    returnedSongCount: data.songs.length,
    rejectedSongCount: rejectedCount,
    complete: data.songs.length === targetCount && songs.length === targetCount && rejectedCount === 0
  }
}

const getResponseSongs = (response) => {
  if (Array.isArray(response.data)) return response.data
  const data = response.data?.data
  if (Array.isArray(data)) return data
  const results = data?.results || response.data?.results || []
  return Array.isArray(results) ? results : []
}

export const fetchRecommendationCandidates = async (track, apiClient, onCandidates) => {
  let candidates = []

  try {
    const response = await apiClient.get(`/songs/${encodeURIComponent(String(track.id))}/suggestions`, {
      params: { limit: 20 }
    })
    candidates = getResponseSongs(response)
  } catch {
    candidates = []
  }
  if (onCandidates?.(candidates, 'suggestions')) return candidates

  if (candidates.length < 10) {
    const primaryArtist = track.artists?.primary?.[0]
    const artist = primaryArtist?.name || primaryArtist?.title || track.primaryArtists || track.artist || track.subtitle || ''
    if (!artist.trim()) return candidates

    try {
      const response = await apiClient.get('/search/songs', {
        params: { query: artist.trim(), page: 0, limit: 20 }
      })
      const artistCandidates = getResponseSongs(response)
      candidates = [...candidates, ...artistCandidates]
      onCandidates?.(artistCandidates, 'artist search')
    } catch {
      if (!candidates.length) return []
    }
  }

  return candidates
}

export const fetchRecommendationProfile = (apiClient) => apiClient.get('/recommendations/profile')

export const fetchPastPlaysSnapshot = (history = [], events = [], apiClient) => {
  if (!apiClient || typeof apiClient.post !== 'function') {
    throw new Error('Past plays requires the configured authenticated API client.')
  }
  const payloadHistory = Array.isArray(history) ? history.slice(0, 200) : []
  const payloadEvents = Array.isArray(events) ? events.slice(0, 500) : []
  return apiClient.post('/recommendations/past-plays', {
    history: payloadHistory,
    events: payloadEvents
  }, { withCredentials: true })
}

export const persistRecommendationEvents = (events, apiClient) => apiClient.post('/recommendations/events', { events })