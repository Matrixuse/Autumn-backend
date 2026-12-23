import { useContext, useEffect, useRef, useState } from 'react'
import PlayerContext from './player-context'
import { getBestAudioUrl } from '../utils/mediaQuality'
import {
  configure as configureAudioEngine,
  getAudioElement,
  getState as getAudioEngineState,
  pause as enginePause,
  playIndex as enginePlayIndex,
  playNowWithResult as enginePlayWithResult,
  playNow as enginePlay,
  previous as enginePrevious,
  seekTo as engineSeekTo,
  setOptions as setAudioEngineOptions,
  setPreferredNext as setAudioEnginePreferredNext,
  setQueue as setAudioEngineQueue,
  stop as engineStop,
  togglePlay as engineTogglePlay
} from '../lib/audioEngine'
import {
  buildCollectionPlaybackQueue,
  claimRecommendationEventKey,
  resolveQueueSelection
} from '../utils/recommendationQueue'
import axiosInstance from '../api/axiosInstance'
import { fetchAccountData, importAccountData, patchAccountData } from '../api/accountData'
import { fetchRecommendationProfile, persistRecommendationEvents, requestUpNextQueue } from '../api/recommendations'
import { deleteLikedSong, fetchLikedSongs, importLikedSongs, saveLikedSong } from '../api/likedSongs'
import { getSongById } from '../api/songs'
import { mergeLikedSongMetadata, needsLikedSongMetadata, normalizeLikedSong, normalizeLikedSongs } from '../utils/likedSong'
import { setItemWithCacheEviction } from '../utils/storage'
import { mapWithConcurrency } from '../api/requestQueue'
import { hasResumedPlaybackAfterSeek } from '../utils/listeningProgress'

const HISTORY_LIMIT = 18
const PLAYER_PREFERENCES = {
  gapless: 'autumn_gapless_playback',
  dataSaving: 'autumn_data_saving',
  autoplay: 'autumn_autoplay'
}

const readBooleanPreference = (key, fallback) => {
  try {
    const value = localStorage.getItem(key)
    return value === null ? fallback : value === 'true'
  } catch {
    return fallback
  }
}
const logAutumnQueueEngine = (event, details = {}) => {
  if (!import.meta.env.DEV) return
  console.info('[AutumnQueueEngine]', event, {
    timestamp: new Date().toISOString(),
    ...details
  })
}
const getMonotonicTime = () => globalThis.performance.now()
const getPlaybackIdentity = (track) => String(track?.queueOccurrenceId || track?.id || '')
const RECOMMENDATION_EVENT_LIMIT = 500
const UPCOMING_QUEUE_TARGET = 50
const LIKED_SONG_METADATA_LOOKUP_LIMIT = 8
const SEARCH_HISTORY_KEY = 'autumn_search_history'
const ACCOUNT_DATA_CACHE_PREFIX = 'autumn_account_data:'
const ACCOUNT_DATA_MIGRATION_PREFIX = 'autumn_account_data_imported:'
const ACCOUNT_DATA_PENDING_PREFIX = 'autumn_account_data_pending:'
const LEGACY_ACCOUNT_DATA_IMPORTED_KEY = 'autumn_account_data_legacy_imported_v1'
const LEGACY_LIKED_SONGS_KEY = 'autumn_liked_songs'
const LEGACY_LIKED_SONGS_IMPORTED_KEY = 'autumn_liked_songs_legacy_imported_v1'
const getAccountLikedSongsKey = (userId) => `autumn_liked_songs:${userId}`
const getAccountLikedSongsMigrationKey = (userId) => `autumn_liked_songs_imported:${userId}`
const initialAudioState = getAudioEngineState()

const getRecommendationEventsStorageKey = () => `autumn_recommendation_events:${readLocalUserId() || 'anonymous'}`

const readHistory = () => {
  try {
    const raw = localStorage.getItem('autumn_listen_history')
    return raw ? JSON.parse(raw) : []
  } catch {
    return []
  }
}

const readStoredLikedSongs = (key) => {
  try {
    const raw = localStorage.getItem(key)
    const songs = raw ? JSON.parse(raw) : []
    return normalizeLikedSongs(songs)
  } catch {
    return []
  }
}

const readLikedSongs = (userId = readLocalUserId()) => {
  if (userId) {
    try {
      const accountSongs = localStorage.getItem(getAccountLikedSongsKey(userId))
      if (accountSongs !== null) return readStoredLikedSongs(getAccountLikedSongsKey(userId))
      if (localStorage.getItem(LEGACY_LIKED_SONGS_IMPORTED_KEY) === 'true') return []
    } catch {
      return []
    }
  }
  return readStoredLikedSongs(LEGACY_LIKED_SONGS_KEY)
}

const mergeLikedSongLists = (...lists) => {
  const songs = new Map()
  for (const list of lists) {
    for (const song of normalizeLikedSongs(list)) songs.set(song.id, song)
  }
  return [...songs.values()]
}

const readUserPlaylists = () => {
  try {
    const raw = localStorage.getItem('autumn_user_playlists')
    return raw ? JSON.parse(raw) : []
  } catch {
    return []
  }
}

const readStoredList = (key) => {
  try {
    const raw = localStorage.getItem(key)
    return raw ? JSON.parse(raw) : []
  } catch {
    return []
  }
}

const readRecommendationEvents = () => {
  try {
    const raw = localStorage.getItem(getRecommendationEventsStorageKey())
    const events = raw ? JSON.parse(raw) : []
    return Array.isArray(events) ? events.slice(0, RECOMMENDATION_EVENT_LIMIT) : []
  } catch {
    return []
  }
}

const readLocalUserId = () => {
  try {
    const userId = JSON.parse(localStorage.getItem('autumn_user') || 'null')?.id
    return userId == null ? '' : String(userId)
  } catch {
    return ''
  }
}

const getEmptyAccountData = () => ({
  listenHistory: [],
  userPlaylists: [],
  listenAgain: [],
  followedArtists: [],
  notInterested: [],
  preferences: { autoplay: true, gapless: false, dataSaving: false },
  searchHistory: [],
  feedback: []
})

const normalizeAccountData = (data = {}) => {
  const defaults = getEmptyAccountData()
  return {
    ...defaults,
    ...data,
    listenHistory: Array.isArray(data.listenHistory) ? data.listenHistory : defaults.listenHistory,
    userPlaylists: Array.isArray(data.userPlaylists) ? data.userPlaylists : defaults.userPlaylists,
    listenAgain: Array.isArray(data.listenAgain) ? data.listenAgain : defaults.listenAgain,
    followedArtists: Array.isArray(data.followedArtists) ? data.followedArtists : defaults.followedArtists,
    notInterested: Array.isArray(data.notInterested) ? data.notInterested.map(String) : defaults.notInterested,
    preferences: { ...defaults.preferences, ...(data.preferences || {}) },
    searchHistory: Array.isArray(data.searchHistory) ? data.searchHistory : defaults.searchHistory,
    feedback: Array.isArray(data.feedback) ? data.feedback : defaults.feedback
  }
}

const getLegacyAccountData = () => normalizeAccountData({
  listenHistory: readHistory(),
  userPlaylists: readUserPlaylists(),
  listenAgain: readStoredList('autumn_listen_again'),
  notInterested: readStoredList('autumn_not_interested').map((item) => String(item?.id || item)),
  preferences: {
    autoplay: readBooleanPreference(PLAYER_PREFERENCES.autoplay, true),
    gapless: readBooleanPreference(PLAYER_PREFERENCES.gapless, false),
    dataSaving: readBooleanPreference(PLAYER_PREFERENCES.dataSaving, false)
  },
  searchHistory: readStoredList(SEARCH_HISTORY_KEY),
  feedback: readStoredList('musious_feedbacks_v1')
})

const readAccountDataCache = (userId) => {
  try {
    const raw = localStorage.getItem(`${ACCOUNT_DATA_CACHE_PREFIX}${userId}`)
    return raw ? normalizeAccountData(JSON.parse(raw)) : null
  } catch {
    return null
  }
}

const readPendingAccountChanges = (userId) => {
  try {
    const raw = localStorage.getItem(`${ACCOUNT_DATA_PENDING_PREFIX}${userId}`)
    const changes = raw ? JSON.parse(raw) : {}
    return changes && typeof changes === 'object' && !Array.isArray(changes) ? changes : {}
  } catch {
    return {}
  }
}

const readInitialAccountData = () => {
  const userId = readLocalUserId()
  if (!userId) return getLegacyAccountData()
  const cached = readAccountDataCache(userId)
  if (cached) return cached
  return localStorage.getItem(LEGACY_ACCOUNT_DATA_IMPORTED_KEY) === 'true'
    ? getEmptyAccountData()
    : getLegacyAccountData()
}

const queueAccountDataPatch = (pendingRef, timerRef, userId, isReady, changes) => {
  if (!userId || !isReady) return
  if (pendingRef.current.userId !== userId) pendingRef.current = { userId, changes: {} }
  const pending = pendingRef.current
  const nextChanges = { ...pending.changes, ...changes }
  if (changes.preferences) {
    nextChanges.preferences = { ...(pending.changes.preferences || {}), ...changes.preferences }
  }
  pendingRef.current = { userId, changes: nextChanges }
  try {
    localStorage.setItem(`${ACCOUNT_DATA_PENDING_PREFIX}${userId}`, JSON.stringify(nextChanges))
  } catch {
    // Keep the write queued in memory if local storage is unavailable.
  }
  if (timerRef.current) window.clearTimeout(timerRef.current)
  timerRef.current = window.setTimeout(async () => {
    const request = pendingRef.current
    if (request.userId !== userId || !Object.keys(request.changes).length) return
    try {
      await patchAccountData(request.changes)
      if (pendingRef.current === request) {
        pendingRef.current = { userId, changes: {} }
        localStorage.removeItem(`${ACCOUNT_DATA_PENDING_PREFIX}${userId}`)
      }
    } catch {
      // Keep local changes queued for the next account refresh.
    }
  }, 350)
}

const pushHistory = (history, track) => {
  if (!track || !track.id) return history

  const next = history.filter((entry) => entry && entry.id !== track.id)
  const merged = [{ ...track }, ...next].slice(0, HISTORY_LIMIT)
  return merged
}

export const PlayerProvider = ({ children }) => {
  const [initialAccountData] = useState(readInitialAccountData)
  const [currentTrack, setCurrentTrack] = useState(initialAudioState.currentTrack)
  const [queue, setQueue] = useState(initialAudioState.queue)
  const [isQueueLoading, setIsQueueLoading] = useState(false)
  const [listenHistory, setListenHistory] = useState(() => initialAccountData.listenHistory)
  const [activeLikedUserId, setActiveLikedUserId] = useState(readLocalUserId)
  const [likedSongs, setLikedSongs] = useState(() => readLikedSongs())
  const [likesReady, setLikesReady] = useState(() => !readLocalUserId())
  const [accountDataReady, setAccountDataReady] = useState(() => !readLocalUserId())
  const [userPlaylists, setUserPlaylists] = useState(() => initialAccountData.userPlaylists)
  const [listenAgain, setListenAgain] = useState(() => initialAccountData.listenAgain)
  const [followedArtists, setFollowedArtists] = useState(() => initialAccountData.followedArtists)
  const [notInterested, setNotInterested] = useState(() => initialAccountData.notInterested)
  const [searchHistory, setSearchHistory] = useState(() => initialAccountData.searchHistory)
  const [feedbackHistory, setFeedbackHistory] = useState(() => initialAccountData.feedback)
  const [recommendationEvents, setRecommendationEvents] = useState(() => readRecommendationEvents())
  const [recommendationProfileReload, setRecommendationProfileReload] = useState(0)
  const [isPlaying, setIsPlaying] = useState(initialAudioState.isPlaying)
  const [progress, setProgress] = useState(initialAudioState.progress)
  const [duration, setDuration] = useState(initialAudioState.duration)
  const [volume, setVolume] = useState(initialAudioState.volume)
  const [isShuffleEnabled, setIsShuffleEnabled] = useState(initialAudioState.shuffle)
  const [isRepeatEnabled, setIsRepeatEnabled] = useState(initialAudioState.repeat === 'one' || initialAudioState.repeat === 'all')
  const [isAutoplayEnabled, setIsAutoplayEnabled] = useState(() => initialAudioState.autoplay ?? initialAccountData.preferences.autoplay)
  const [isGaplessPlaybackEnabled, setIsGaplessPlaybackEnabled] = useState(() => initialAccountData.preferences.gapless)
  const [isDataSavingEnabled, setIsDataSavingEnabled] = useState(() => initialAccountData.preferences.dataSaving)
  const [isQueueOpen, setIsQueueOpen] = useState(false)
  const [currentIndex, setCurrentIndex] = useState(initialAudioState.currentIndex)
  const shuffleEnabledRef = useRef(isShuffleEnabled)
  const repeatModeRef = useRef(initialAudioState.repeat)
  const metadataSyncedRef = useRef(false)
  const recommendationRequestRef = useRef(0)
  const recommendationAbortControllerRef = useRef(null)
  const queueMutationRevisionRef = useRef(0)
  const queueRef = useRef(queue)
  const playbackInitiatedAtRef = useRef(null)
  const recommendationProfileUserRef = useRef('')
  const playbackSessionRef = useRef(null)
  const playbackSessionSequenceRef = useRef(0)
  const activeLikedUserRef = useRef(activeLikedUserId)
  const pendingLikedChangesRef = useRef(new Map())
  const attemptedLikedMetadataRef = useRef(new Set())
  const pendingAccountChangesRef = useRef({ userId: activeLikedUserId, changes: readPendingAccountChanges(activeLikedUserId) })
  const accountPatchTimerRef = useRef(null)
  const recommendationEventSequenceRef = useRef(0)
  const recordedEventKeysRef = useRef(new Set())
  const shufflePlayedIdsRef = useRef(new Set())
  const recentlySeekedRef = useRef(null)
  const handoffPreparationRef = useRef(null)
  const gaplessPreloadRef = useRef(null)
  const preloadAudioRef = useRef(null)

  const invalidatePendingRecommendations = () => {
    recommendationRequestRef.current += 1
    recommendationAbortControllerRef.current?.abort()
    recommendationAbortControllerRef.current = null
    setIsQueueLoading(false)
    return recommendationRequestRef.current
  }
  const beginPlaybackGeneration = () => {
    const requestId = invalidatePendingRecommendations()
    const controller = new AbortController()
    recommendationAbortControllerRef.current = controller
    return { requestId, controller }
  }
  const commitQueue = (nextQueue) => {
    queueRef.current = nextQueue
    setQueue(nextQueue)
  }

  const persistLikedSongChange = (songId, song) => {
    const userId = activeLikedUserRef.current
    if (!userId) return
    const change = { userId, songId: String(songId), song: song ? normalizeLikedSong(song) : null }
    const key = `${userId}:${change.songId}`
    pendingLikedChangesRef.current.set(key, change)
    if (!likesReady) return
    const request = song ? saveLikedSong(song) : deleteLikedSong(change.songId)
    request.then(() => {
      if (pendingLikedChangesRef.current.get(key) === change) pendingLikedChangesRef.current.delete(key)
    }).catch(() => {})
  }

  const ensurePlaybackSession = (track) => {
    const trackId = String(track?.id || '')
    if (!trackId) return null
    if (playbackSessionRef.current?.trackId !== trackId) {
      playbackSessionSequenceRef.current += 1
      playbackSessionRef.current = {
        key: `${trackId}:${playbackSessionSequenceRef.current}`,
        trackId,
        started: false,
        progressRecorded: false,
        completionRecorded: false,
        replayCount: 0
      }
    }
    return playbackSessionRef.current
  }

  const recordRecommendationEvent = (track, type, details = {}, onceKey = '') => {
    if (!track?.id) return
    const session = ensurePlaybackSession(track)
    const stableKey = onceKey || (['track_started', 'meaningful_progress', 'track_completed', 'track_skipped']
      .includes(type) ? `${session?.key}:${type}:${track.id}` : '')
    if (stableKey && !claimRecommendationEventKey(recordedEventKeysRef.current, stableKey)) return

    recommendationEventSequenceRef.current += 1
    const eventId = globalThis.crypto?.randomUUID?.()
      || `${Date.now()}-${recommendationEventSequenceRef.current}`
    const event = {
      eventId,
      type,
      trackId: String(track.id),
      track: {
        title: String(track.title || track.name || '').slice(0, 250),
        artist: String(track.artist || track.subtitle || '').slice(0, 250),
        language: String(track.language || track.lang || '').slice(0, 64),
        genres: (Array.isArray(track.genre) ? track.genre : Array.isArray(track.genres) ? track.genres : [])
          .filter((genre) => typeof genre === 'string').slice(0, 20).map((genre) => genre.slice(0, 64))
      },
      occurredAt: new Date().toISOString(),
      ...details
    }
    setRecommendationEvents((events) => [event, ...events].slice(0, RECOMMENDATION_EVENT_LIMIT))
    if (activeLikedUserRef.current) {
      persistRecommendationEvents([event], axiosInstance).catch(() => {})
    }
  }
  useEffect(() => {
    if (!activeLikedUserId) setItemWithCacheEviction('autumn_listen_history', JSON.stringify(listenHistory))
  }, [activeLikedUserId, listenHistory])

  useEffect(() => {
    try {
      if (activeLikedUserId) return
      localStorage.setItem(PLAYER_PREFERENCES.gapless, String(isGaplessPlaybackEnabled))
      localStorage.setItem(PLAYER_PREFERENCES.dataSaving, String(isDataSavingEnabled))
      localStorage.setItem(PLAYER_PREFERENCES.autoplay, String(isAutoplayEnabled))
    } catch {
      // Playback preferences remain available in memory if storage is unavailable.
    }
  }, [activeLikedUserId, isAutoplayEnabled, isDataSavingEnabled, isGaplessPlaybackEnabled])

  useEffect(() => {
    if (!likesReady) return
    try {
      const storageKey = activeLikedUserId ? getAccountLikedSongsKey(activeLikedUserId) : LEGACY_LIKED_SONGS_KEY
      localStorage.setItem(storageKey, JSON.stringify(likedSongs))
    } catch {
      // The in-memory library remains available if local storage is unavailable.
    }
  }, [activeLikedUserId, likedSongs, likesReady])

  useEffect(() => {
    const userId = activeLikedUserId
    if (!userId) return undefined

    let active = true
    let refreshing = false
    const refreshLikedSongs = async () => {
      if (refreshing) return
      refreshing = true
      try {
        let songs = await fetchLikedSongs()
        const metadataCandidates = songs.filter((song) => {
          const lookupKey = `${userId}:${song.id}`
          return needsLikedSongMetadata(song) && !attemptedLikedMetadataRef.current.has(lookupKey)
        }).slice(0, LIKED_SONG_METADATA_LOOKUP_LIMIT)
        const metadataResults = await Promise.all(metadataCandidates.map(async (song) => {
          const lookupKey = `${userId}:${song.id}`
          attemptedLikedMetadataRef.current.add(lookupKey)
          try {
            return mergeLikedSongMetadata(song, await getSongById(song.id))
          } catch {
            return song
          }
        }))
        const resolvedById = new Map(metadataResults.filter(Boolean).map((song) => [song.id, song]))
        const updatedMetadata = metadataResults.filter((song) => {
          const original = songs.find((entry) => entry.id === song?.id)
          return original && (
            original.title !== song.title
            || original.artist !== song.artist
            || original.image !== song.image
            || original.duration !== song.duration
          )
        })
        songs = songs.map((song) => resolvedById.get(song.id) || song)
        if (active && activeLikedUserRef.current === userId && updatedMetadata.length) {
          await Promise.all(updatedMetadata.map((song) => saveLikedSong(song).catch(() => {})))
        }
        const accountMigrationKey = getAccountLikedSongsMigrationKey(userId)
        if (localStorage.getItem(accountMigrationKey) !== 'true') {
          const accountCache = readStoredLikedSongs(getAccountLikedSongsKey(userId))
          const legacySongs = localStorage.getItem(LEGACY_LIKED_SONGS_IMPORTED_KEY) === 'true'
            ? []
            : readStoredLikedSongs(LEGACY_LIKED_SONGS_KEY)
          const songsToImport = mergeLikedSongLists(accountCache, legacySongs)
          if (songsToImport.length) songs = await importLikedSongs(songsToImport)
          localStorage.setItem(accountMigrationKey, 'true')
          localStorage.setItem(LEGACY_LIKED_SONGS_IMPORTED_KEY, 'true')
        }

        const pending = [...pendingLikedChangesRef.current.entries()]
          .filter(([, change]) => change.userId === userId)
        for (const [key, change] of pending) {
          try {
            if (change.song) await saveLikedSong(change.song)
            else await deleteLikedSong(change.songId)
            if (pendingLikedChangesRef.current.get(key) === change) pendingLikedChangesRef.current.delete(key)
          } catch {
            // Keep failed changes queued for the next refresh.
          }
        }
        if (pending.length) songs = await fetchLikedSongs()

        const merged = new Map(songs.map((song) => [String(song.id), song]))
        for (const [, change] of pendingLikedChangesRef.current) {
          if (change.userId !== userId) continue
          if (change.song) merged.set(change.songId, change.song)
          else merged.delete(change.songId)
        }
        if (!active || activeLikedUserRef.current !== userId) return
        setLikedSongs([...merged.values()])
        setLikesReady(true)
      } catch {
        if (active && activeLikedUserRef.current === userId) setLikesReady(true)
      } finally {
        refreshing = false
      }
    }

    const refreshWhenVisible = () => {
      if (!document.hidden) refreshLikedSongs()
    }
    refreshLikedSongs()
    const intervalId = window.setInterval(refreshLikedSongs, 30_000)
    window.addEventListener('focus', refreshLikedSongs)
    document.addEventListener('visibilitychange', refreshWhenVisible)
    return () => {
      active = false
      window.clearInterval(intervalId)
      window.removeEventListener('focus', refreshLikedSongs)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
    }
  }, [activeLikedUserId])

  useEffect(() => {
    if (!activeLikedUserId) localStorage.setItem('autumn_user_playlists', JSON.stringify(userPlaylists))
  }, [activeLikedUserId, userPlaylists])

  useEffect(() => {
    if (!activeLikedUserId) localStorage.setItem('autumn_listen_again', JSON.stringify(listenAgain))
  }, [activeLikedUserId, listenAgain])

  useEffect(() => {
    if (!activeLikedUserId) localStorage.setItem('autumn_not_interested', JSON.stringify(notInterested))
  }, [activeLikedUserId, notInterested])

  useEffect(() => {
    if (!activeLikedUserId) localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(searchHistory))
  }, [activeLikedUserId, searchHistory])

  useEffect(() => {
    if (!activeLikedUserId) localStorage.setItem('musious_feedbacks_v1', JSON.stringify(feedbackHistory))
  }, [activeLikedUserId, feedbackHistory])

  useEffect(() => {
    const userId = activeLikedUserId
    if (!userId) return undefined
    let active = true
    let refreshing = false

    const refreshAccountData = async () => {
      if (refreshing) return
      refreshing = true
      try {
        let data = normalizeAccountData(await fetchAccountData())
        const migrationKey = `${ACCOUNT_DATA_MIGRATION_PREFIX}${userId}`
        if (localStorage.getItem(migrationKey) !== 'true') {
          const localData = readAccountDataCache(userId)
            || (localStorage.getItem(LEGACY_ACCOUNT_DATA_IMPORTED_KEY) === 'true' ? getEmptyAccountData() : getLegacyAccountData())
          data = normalizeAccountData(await importAccountData(localData))
          localStorage.setItem(migrationKey, 'true')
          localStorage.setItem(LEGACY_ACCOUNT_DATA_IMPORTED_KEY, 'true')
        }

        const pending = pendingAccountChangesRef.current
        if (pending.userId === userId && Object.keys(pending.changes).length) {
          data = normalizeAccountData({
            ...data,
            ...pending.changes,
            preferences: { ...data.preferences, ...(pending.changes.preferences || {}) }
          })
        }
        if (!active || activeLikedUserRef.current !== userId) return
        const updateIfChanged = (setter, value) => setter((current) => (
          JSON.stringify(current) === JSON.stringify(value) ? current : value
        ))
        updateIfChanged(setListenHistory, data.listenHistory)
        updateIfChanged(setUserPlaylists, data.userPlaylists)
        updateIfChanged(setListenAgain, data.listenAgain)
        updateIfChanged(setFollowedArtists, data.followedArtists)
        updateIfChanged(setNotInterested, data.notInterested)
        updateIfChanged(setSearchHistory, data.searchHistory)
        updateIfChanged(setFeedbackHistory, data.feedback)
        updateIfChanged(setIsAutoplayEnabled, data.preferences.autoplay)
        updateIfChanged(setIsGaplessPlaybackEnabled, data.preferences.gapless)
        updateIfChanged(setIsDataSavingEnabled, data.preferences.dataSaving)
        setAccountDataReady(true)
        if (pending.userId === userId && Object.keys(pending.changes).length) {
          queueAccountDataPatch(pendingAccountChangesRef, accountPatchTimerRef, userId, true, pending.changes)
        }
      } catch {
        if (active && activeLikedUserRef.current === userId) setAccountDataReady(true)
      } finally {
        refreshing = false
      }
    }

    const refreshWhenVisible = () => {
      if (!document.hidden) refreshAccountData()
    }
    refreshAccountData()
    const intervalId = window.setInterval(refreshAccountData, 30_000)
    window.addEventListener('focus', refreshAccountData)
    document.addEventListener('visibilitychange', refreshWhenVisible)
    return () => {
      active = false
      window.clearInterval(intervalId)
      window.removeEventListener('focus', refreshAccountData)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
    }
  }, [activeLikedUserId])

  useEffect(() => {
    if (!accountDataReady) return
    const data = {
      listenHistory,
      userPlaylists,
      listenAgain,
      followedArtists,
      notInterested,
      preferences: { autoplay: isAutoplayEnabled, gapless: isGaplessPlaybackEnabled, dataSaving: isDataSavingEnabled },
      searchHistory,
      feedback: feedbackHistory
    }
    try {
      if (activeLikedUserId) localStorage.setItem(`${ACCOUNT_DATA_CACHE_PREFIX}${activeLikedUserId}`, JSON.stringify(data))
    } catch {
      // The server remains the durable copy if browser storage is unavailable.
    }
  }, [activeLikedUserId, accountDataReady, feedbackHistory, followedArtists, isAutoplayEnabled, isDataSavingEnabled, isGaplessPlaybackEnabled, listenAgain, listenHistory, notInterested, searchHistory, userPlaylists])

  useEffect(() => {
    queueAccountDataPatch(pendingAccountChangesRef, accountPatchTimerRef, activeLikedUserId, accountDataReady, { listenHistory })
  }, [listenHistory, activeLikedUserId, accountDataReady])

  useEffect(() => {
    queueAccountDataPatch(pendingAccountChangesRef, accountPatchTimerRef, activeLikedUserId, accountDataReady, { userPlaylists })
  }, [userPlaylists, activeLikedUserId, accountDataReady])

  useEffect(() => {
    queueAccountDataPatch(pendingAccountChangesRef, accountPatchTimerRef, activeLikedUserId, accountDataReady, { listenAgain })
  }, [listenAgain, activeLikedUserId, accountDataReady])

  useEffect(() => {
    queueAccountDataPatch(pendingAccountChangesRef, accountPatchTimerRef, activeLikedUserId, accountDataReady, { followedArtists })
  }, [followedArtists, activeLikedUserId, accountDataReady])

  useEffect(() => {
    queueAccountDataPatch(pendingAccountChangesRef, accountPatchTimerRef, activeLikedUserId, accountDataReady, { notInterested })
  }, [notInterested, activeLikedUserId, accountDataReady])

  useEffect(() => {
    queueAccountDataPatch(pendingAccountChangesRef, accountPatchTimerRef, activeLikedUserId, accountDataReady, { searchHistory })
  }, [searchHistory, activeLikedUserId, accountDataReady])

  useEffect(() => {
    queueAccountDataPatch(pendingAccountChangesRef, accountPatchTimerRef, activeLikedUserId, accountDataReady, { feedback: feedbackHistory })
  }, [feedbackHistory, activeLikedUserId, accountDataReady])

  useEffect(() => {
    queueAccountDataPatch(pendingAccountChangesRef, accountPatchTimerRef, activeLikedUserId, accountDataReady, {
      preferences: { autoplay: isAutoplayEnabled, gapless: isGaplessPlaybackEnabled, dataSaving: isDataSavingEnabled }
    })
  }, [activeLikedUserId, accountDataReady, isAutoplayEnabled, isDataSavingEnabled, isGaplessPlaybackEnabled])

  useEffect(() => {
    try {
      localStorage.setItem(getRecommendationEventsStorageKey(), JSON.stringify(recommendationEvents))
    } catch {
      // Recommendations continue to work if browser storage is unavailable.
    }
  }, [recommendationEvents])

  useEffect(() => {
    const userId = readLocalUserId()
    if (!userId) {
      recommendationProfileUserRef.current = ''
      return
    }
    if (recommendationProfileUserRef.current === userId) return
    recommendationProfileUserRef.current = userId

    fetchRecommendationProfile(axiosInstance).then(async (response) => {
      if (recommendationProfileUserRef.current !== userId) return
      const remoteEvents = response.data?.data?.events
      if (!Array.isArray(remoteEvents)) return
      const localEvents = readRecommendationEvents()
      const remoteEventIds = new Set(remoteEvents.map((event) => String(event?.eventId || '')))
      const missingEvents = localEvents.filter((event) => event?.eventId && !remoteEventIds.has(String(event.eventId)))
      for (let index = 0; index < missingEvents.length; index += 50) {
        await persistRecommendationEvents(missingEvents.slice(index, index + 50), axiosInstance)
      }
      setRecommendationEvents((localEvents) => {
        const unique = new Map()
        for (const event of [...remoteEvents, ...localEvents]) {
          if (event?.eventId) unique.set(String(event.eventId), event)
        }
        return [...unique.values()]
          .sort((first, second) => String(second.occurredAt).localeCompare(String(first.occurredAt)))
          .slice(0, RECOMMENDATION_EVENT_LIMIT)
      })
    }).catch(() => {
      if (recommendationProfileUserRef.current === userId) recommendationProfileUserRef.current = ''
    })
  }, [currentTrack, recommendationProfileReload])

  useEffect(() => {
    const handleAuthChange = () => {
      const userId = readLocalUserId()
      if (activeLikedUserRef.current !== userId) {
        invalidatePendingRecommendations()
        queueMutationRevisionRef.current += 1
        activeLikedUserRef.current = userId
        setActiveLikedUserId(userId)
        setLikedSongs(userId ? readLikedSongs(userId) : [])
        setLikesReady(!userId)
        const accountData = userId
          ? readAccountDataCache(userId)
            || (localStorage.getItem(LEGACY_ACCOUNT_DATA_IMPORTED_KEY) === 'true' ? getEmptyAccountData() : getLegacyAccountData())
          : getEmptyAccountData()
        setListenHistory(accountData.listenHistory)
        setUserPlaylists(accountData.userPlaylists)
        setListenAgain(accountData.listenAgain)
        setFollowedArtists(accountData.followedArtists)
        setNotInterested(accountData.notInterested)
        setSearchHistory(accountData.searchHistory)
        setFeedbackHistory(accountData.feedback)
        setIsAutoplayEnabled(accountData.preferences.autoplay)
        setIsGaplessPlaybackEnabled(accountData.preferences.gapless)
        setIsDataSavingEnabled(accountData.preferences.dataSaving)
        setAccountDataReady(!userId)
        pendingAccountChangesRef.current = { userId, changes: userId ? readPendingAccountChanges(userId) : {} }
        if (accountPatchTimerRef.current) window.clearTimeout(accountPatchTimerRef.current)
      }
      recommendationProfileUserRef.current = ''
      setRecommendationEvents(readRecommendationEvents())
      setRecommendationProfileReload((count) => count + 1)
    }
    const handleStorageChange = (event) => {
      if (event.key === 'autumn_user') handleAuthChange()
    }
    window.addEventListener('autumn-auth-changed', handleAuthChange)
    window.addEventListener('storage', handleStorageChange)
    return () => {
      window.removeEventListener('autumn-auth-changed', handleAuthChange)
      window.removeEventListener('storage', handleStorageChange)
    }
  }, [])

  const selectTrackAudio = (track) => {
    const audio = getBestAudioUrl(track?.downloadUrl) || getBestAudioUrl(track?.audio)
    return audio ? { ...track, audio } : track
  }

  const buildQueueForSelection = async (sourceTrack, source, requestId, controller, accountId, queueRevision) => {
    const startedAt = Date.now()
    const { signal } = controller
    logAutumnQueueEngine('generation-started', {
      localGenerationId: requestId,
      seedSongId: String(sourceTrack.id),
      source,
      targetCount: UPCOMING_QUEUE_TARGET
    })

    try {
      const generated = await requestUpNextQueue(sourceTrack, source, {
        signal,
        targetCount: UPCOMING_QUEUE_TARGET,
        apiClient: axiosInstance,
        events: recommendationEvents,
        history: listenHistory,
        likedSongs
      })
      if (signal.aborted || requestId !== recommendationRequestRef.current || accountId !== readLocalUserId()) {
        logAutumnQueueEngine('stale-response-rejected', { localGenerationId: requestId, reason: 'generation-or-account-changed' })
        return
      }

      const resolvedSongs = await mapWithConcurrency(generated.songs, async (song) => {
        if (String(song.id || '') === String(sourceTrack.id)) return sourceTrack
        if (getBestAudioUrl(song.downloadUrl) || getBestAudioUrl(song.audio)) return selectTrackAudio(song)
        if (!song.id) return null
        try {
          const resolved = await getSongById(song.id, { signal })
          if (!resolved) return null
          return selectTrackAudio({
            ...song,
            ...resolved,
            id: song.id,
            image: song.image || getBestImageUrl(resolved.image) || resolved.image
          })
        } catch (error) {
          if (signal.aborted) throw error
          logAutumnQueueEngine('stream-resolution-failed', {
            localGenerationId: requestId,
            songId: song.id,
            status: error?.response?.status || null
          })
          return null
        }
      }, 4)

      const activeState = getAudioEngineState()
      if (
        signal.aborted
        || requestId !== recommendationRequestRef.current
        || accountId !== readLocalUserId()
        || String(activeState.currentTrack?.id || '') !== String(sourceTrack.id)
      ) {
        logAutumnQueueEngine('stale-response-rejected', { localGenerationId: requestId, reason: 'playback-or-account-changed' })
        return
      }

      const recommendations = resolvedSongs.slice(1)
        .filter((song) => song?.id && (getBestAudioUrl(song.downloadUrl) || getBestAudioUrl(song.audio)))
        .map((song) => ({
          ...song,
          queueSource: 'recommendation',
          queueOccurrenceId: `recommendation:${requestId}:${String(song.id)}`
        }))
      const complete = generated.complete && recommendations.length === UPCOMING_QUEUE_TARGET - 1
      let nextQueue

      if (queueRevision !== queueMutationRevisionRef.current) {
        const currentQueue = queueRef.current
        const currentSeedIndex = currentQueue.findIndex((song) => (
          song?.queueOccurrenceId === sourceTrack.queueOccurrenceId
          || (!song?.queueOccurrenceId && String(song?.id) === String(sourceTrack.id))
        ))
        if (currentSeedIndex < 0) {
          logAutumnQueueEngine('queue-mutation-conflict', {
            localGenerationId: requestId,
            mutationRevision: queueMutationRevisionRef.current
          })
          return
        }
        const existingIds = new Set(currentQueue.map((song) => String(song?.id || '')))
        nextQueue = [...currentQueue]
        for (const song of recommendations) {
          if (existingIds.has(String(song.id))) continue
          nextQueue.push(song)
          existingIds.add(String(song.id))
        }
      } else {
        nextQueue = [sourceTrack, ...recommendations]
      }

      let currentIndex = activeState.currentTrack?.queueOccurrenceId
        ? nextQueue.findIndex((song) => song?.queueOccurrenceId === activeState.currentTrack.queueOccurrenceId)
        : -1
      if (currentIndex < 0 && activeState.currentTrack?.id) {
        const currentIndexCandidate = activeState.currentIndex
        currentIndex = String(nextQueue[currentIndexCandidate]?.id || '') === String(activeState.currentTrack.id)
          ? currentIndexCandidate
          : nextQueue.findIndex((song) => String(song?.id || '') === String(activeState.currentTrack.id))
      }
      if (currentIndex < 0 || currentIndex >= nextQueue.length) {
        logAutumnQueueEngine('queue-update-rejected', {
          localGenerationId: requestId,
          reason: 'active-index-out-of-range',
          queueSize: nextQueue.length
        })
        return
      }

      commitQueue(nextQueue)
      setAudioEngineQueue(nextQueue, currentIndex)
      setCurrentIndex(currentIndex)

      const languageCounts = recommendations.reduce((counts, song) => {
        const language = String(song.language || song.lang || 'unknown').toLowerCase()
        counts[language] = (counts[language] || 0) + 1
        return counts
      }, {})
      logAutumnQueueEngine('generation-completed', {
        localGenerationId: requestId,
        serverRequestId: generated.requestId,
        seedSongId: String(sourceTrack.id),
        source,
        mode: 'intelligent_adaptive',
        status: generated.httpStatus,
        version: generated.version,
        returnedSongCount: generated.returnedSongCount,
        validatedSongCount: recommendations.length + 1,
        finalActualQueueSize: nextQueue.length,
        languageCounts,
        durationMs: Date.now() - startedAt,
        complete
      })
      if (!complete) {
        logAutumnQueueEngine('generation-incomplete', {
          localGenerationId: requestId,
          returnedSongCount: generated.returnedSongCount,
          validatedSongCount: recommendations.length + 1,
          finalActualQueueSize: nextQueue.length
        })
      }
    } catch (error) {
      if (!signal.aborted && requestId === recommendationRequestRef.current) {
        logAutumnQueueEngine('generation-failed', {
          localGenerationId: requestId,
          seedSongId: String(sourceTrack.id),
          source,
          status: error?.response?.status || null,
          message: error?.message || 'Queue generation failed.'
        })
      }
    } finally {
      if (requestId === recommendationRequestRef.current) {
        recommendationAbortControllerRef.current = null
        setIsQueueLoading(false)
      }
    }
  }

  const playTrack = (track, playbackContext = {}, pendingGeneration = null) => {
    if (!track) return
    const context = Array.isArray(playbackContext) ? {} : playbackContext || {}
    const generation = pendingGeneration || beginPlaybackGeneration()
    const { requestId, controller } = generation
    const accountId = generation.accountId ?? readLocalUserId()
    if (requestId !== recommendationRequestRef.current || accountId !== readLocalUserId()) return
    if (!pendingGeneration) {
      playbackInitiatedAtRef.current = {
        requestId,
        trackId: String(track.id || ''),
        source: context.source || 'quick_picks',
        startedAt: getMonotonicTime()
      }
    }
    if (!track.id) {
      logAutumnQueueEngine('selection-rejected', { localGenerationId: requestId, reason: 'missing-song-id' })
      controller.abort()
      recommendationAbortControllerRef.current = null
      return
    }

    if (!track.audio && !track.downloadUrl && track.id) {
      getSongById(track.id, { signal: controller.signal }).then((resolvedTrack) => {
        if (!resolvedTrack || requestId !== recommendationRequestRef.current || accountId !== readLocalUserId()) return
        playTrack({
          ...track,
          ...resolvedTrack,
          id: track.id,
          image: track.image || getBestImageUrl(resolvedTrack.image) || resolvedTrack.image,
          queueOccurrenceId: track.queueOccurrenceId
        }, context, { ...generation, accountId })
      }).catch((error) => {
        if (!controller.signal.aborted && requestId === recommendationRequestRef.current) {
          logAutumnQueueEngine('seed-stream-resolution-failed', {
            localGenerationId: requestId,
            seedSongId: String(track.id),
            status: error?.response?.status || null
          })
        }
      })
      return
    }

    const source = context.source || 'quick_picks'
    const mode = context.mode || (Array.isArray(context.collection) ? 'collection' : 'intelligent')
    if (mode === 'collection' || mode === 'direct') {
      const collection = Array.isArray(context.collection)
        ? context.collection
        : Array.isArray(context.queue) ? context.queue : [track]
      const selectedIndex = Number.isInteger(context.selectedIndex)
        ? context.selectedIndex
        : collection.findIndex((song) => song === track || (
          track.queueOccurrenceId && song?.queueOccurrenceId === track.queueOccurrenceId
        ))
      const orderedQueue = buildCollectionPlaybackQueue(
        collection,
        selectedIndex,
        `${source}:${context.collectionId || 'section'}`
      )
      if (!orderedQueue.length) {
        logAutumnQueueEngine('collection-playback-rejected', {
          localGenerationId: requestId,
          source,
          reason: 'selected-occurrence-not-found'
        })
        controller.abort()
        recommendationAbortControllerRef.current = null
        return
      }
      const nextQueue = orderedQueue.map((song, index) => ({
        ...selectTrackAudio(song),
        queueSource: index === 0 ? 'seed' : 'collection'
      }))
      queueMutationRevisionRef.current += 1
      commitQueue(nextQueue)
      setAudioEngineQueue(nextQueue, 0)
      setCurrentIndex(0)
      setListenHistory((history) => pushHistory(history, nextQueue[0]))
      setProgress(0)
      controller.abort()
      recommendationAbortControllerRef.current = null
      enginePlayIndex(0)
      return
    }

    const selection = resolveQueueSelection(queueRef.current, track)
    const selectedTrack = selectTrackAudio(selection.track)

    if (!selection.shouldRegenerate) {
      if (selectedTrack.queueSource === 'recommendation') recordRecommendationEvent(selectedTrack, 'recommendation_selected')
      setAudioEngineQueue(selection.queue, selection.currentIndex)
      if (isShuffleEnabled) shufflePlayedIdsRef.current.add(getPlaybackIdentity(selectedTrack))
      commitQueue(selection.queue)
      setCurrentIndex(selection.currentIndex)
      setListenHistory((history) => pushHistory(history, selectedTrack))
      setProgress(0)
      controller.abort()
      recommendationAbortControllerRef.current = null
      enginePlayIndex(selection.currentIndex)
      return
    }

    const sourceTrack = selectTrackAudio({
      ...track,
      queueSource: 'seed',
      queueOccurrenceId: `seed:${requestId}:${String(track.id)}`
    })
    const nextQueue = [sourceTrack]
    queueMutationRevisionRef.current += 1
    if (isShuffleEnabled) shufflePlayedIdsRef.current = new Set([getPlaybackIdentity(sourceTrack)])
    commitQueue(nextQueue)
    setAudioEngineQueue(nextQueue, 0)
    setCurrentIndex(0)
    setIsQueueLoading(true)
    setListenHistory((history) => pushHistory(history, sourceTrack))
    setProgress(0)
    enginePlayIndex(0)
    buildQueueForSelection(
      sourceTrack,
      source,
      requestId,
      controller,
      accountId,
      queueMutationRevisionRef.current
    )
  }
  const togglePlay = () => engineTogglePlay()
  const stopPlayback = () => {
    invalidatePendingRecommendations()
    engineStop()
    setCurrentTrack(null)
    commitQueue([])
    setCurrentIndex(-1)
    queueMutationRevisionRef.current += 1
    setProgress(0)
    setDuration(0)
  }
  const isLiked = (trackId) => likedSongs.some((song) => String(song.id) === String(trackId))
  const toggleFollowArtist = (artist) => {
    const id = String(artist?.id || artist?._id || '')
    if (!id) return
    setFollowedArtists((artists) => (
      artists.some((item) => String(item?.id || item?._id || '') === id)
        ? artists.filter((item) => String(item?.id || item?._id || '') !== id)
        : [...artists, { id, name: String(artist?.name || artist?.title || 'Artist') }].slice(-500)
    ))
  }
  const toggleLike = (track) => {
    const song = normalizeLikedSong(track)
    if (!song) return
    const wasLiked = likedSongs.some((item) => item.id === song.id)
    recordRecommendationEvent(song, wasLiked ? 'track_unliked' : 'track_liked')
    persistLikedSongChange(song.id, wasLiked ? null : song)

    setLikedSongs((songs) => {
      if (songs.some((item) => item.id === song.id)) {
        return songs.filter((item) => item.id !== song.id)
      }

      return [...songs, song]
    })
  }
  const addToQueue = (track, playNext = false) => {
    if (!track?.id) return

    const activeQueue = queueRef.current
    const activeTrack = getAudioEngineState().currentTrack
    const activeIdentity = getPlaybackIdentity(activeTrack)
    const withoutTrack = activeQueue.filter((item) => String(item.id) !== String(track.id))
    const activeIndex = withoutTrack.findIndex((item) => getPlaybackIdentity(item) === activeIdentity)
    const insertionIndex = activeIndex < 0 ? (playNext ? 0 : withoutTrack.length) : playNext ? activeIndex + 1 : withoutTrack.length
    const nextQueue = [...withoutTrack]
    nextQueue.splice(insertionIndex, 0, {
      ...track,
      queueSource: 'manual',
      queueOccurrenceId: `manual:${Date.now()}:${Math.random().toString(36).slice(2)}`
    })
    queueMutationRevisionRef.current += 1
    const nextIndex = nextQueue.findIndex((item) => getPlaybackIdentity(item) === activeIdentity)
    commitQueue(nextQueue)
    setAudioEngineQueue(nextQueue, nextIndex)
    if (nextIndex >= 0) setCurrentIndex(nextIndex)
  }
  const addTracksToQueue = (tracks, playNext = false) => {
    const validTracks = (Array.isArray(tracks) ? tracks : []).filter((track) => track?.id)
    if (!validTracks.length) return

    const activeQueue = queueRef.current
    const additions = validTracks
      .filter((track) => !activeQueue.some((item) => String(item.id) === String(track.id)))
      .map((track) => ({
        ...track,
        queueSource: 'manual',
        queueOccurrenceId: `manual:${Date.now()}:${Math.random().toString(36).slice(2)}`
      }))
    if (!additions.length) return
    const activeTrack = getAudioEngineState().currentTrack
    const activeIdentity = getPlaybackIdentity(activeTrack)
    const activeIndex = activeQueue.findIndex((item) => getPlaybackIdentity(item) === activeIdentity)
    const insertionIndex = activeIndex < 0 ? (playNext ? 0 : activeQueue.length) : playNext ? activeIndex + 1 : activeQueue.length
    const nextQueue = [...activeQueue]
    nextQueue.splice(insertionIndex, 0, ...additions)
    queueMutationRevisionRef.current += 1
    const nextIndex = nextQueue.findIndex((item) => getPlaybackIdentity(item) === activeIdentity)
    commitQueue(nextQueue)
    setAudioEngineQueue(nextQueue, nextIndex)
    if (nextIndex >= 0) setCurrentIndex(nextIndex)
  }
  const reorderQueue = (fromIndex, toIndex) => {
    const activeQueue = queueRef.current
    if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex)) return
    if (fromIndex < 0 || toIndex < 0 || fromIndex >= activeQueue.length || toIndex >= activeQueue.length || fromIndex === toIndex) return

    const playingIdentity = getPlaybackIdentity(getAudioEngineState().currentTrack)
    const nextQueue = [...activeQueue]
    const [movedTrack] = nextQueue.splice(fromIndex, 1)
    nextQueue.splice(toIndex, 0, movedTrack)
    queueMutationRevisionRef.current += 1

    const nextCurrentIndex = !playingIdentity
      ? -1
      : nextQueue.findIndex((track) => getPlaybackIdentity(track) === playingIdentity)
    commitQueue(nextQueue)
    setAudioEngineQueue(nextQueue, nextCurrentIndex)
    setCurrentIndex(nextCurrentIndex)
  }
  const addToListenAgain = (track) => {
    if (!track?.id) return
    setListenAgain((items) => [{ ...track }, ...items.filter((item) => String(item.id) !== String(track.id))].slice(0, HISTORY_LIMIT))
  }
  const isNotInterested = (item) => notInterested.includes(String(item?.id))
  const markNotInterested = (item) => {
    if (item?.id) {
      recordRecommendationEvent(item, 'track_disliked', {}, `feedback:${item.id}`)
      setNotInterested((items) => [...new Set([...items, String(item.id)])])
    }
  }
  const restoreInterest = (item) => {
    if (item?.id) {
      recordedEventKeysRef.current.delete(`feedback:${item.id}`)
      recordRecommendationEvent(item, 'track_undisliked')
      setNotInterested((items) => items.filter((id) => id !== String(item.id)))
    }
  }
  const addToLibrary = (item, type = 'song') => {
    if (!item?.id) return
    if (type === 'song') {
      toggleLike(item)
      return
    }
    setUserPlaylists((items) => {
      if (items.some((playlist) => String(playlist.sourceId || playlist.id) === String(item.id))) return items
      return [{ ...item, id: `saved-${type}-${item.id}`, sourceId: item.id, savedType: type, isSaved: true, songs: item.songs || [] }, ...items]
    })
  }
  const removeFromLibrary = (item, type = 'song') => {
    if (!item?.id) return
    if (type === 'song') {
      setLikedSongs((songs) => songs.filter((song) => String(song.id) !== String(item.id)))
      persistLikedSongChange(item.id, null)
      return
    }
    setUserPlaylists((items) => items.filter((playlist) => String(playlist.sourceId || playlist.id) !== String(item.id)))
  }
  const next = (manualSkip = true) => {
    const activeQueue = queueRef.current
    const activeCurrentIndex = getAudioEngineState().currentIndex
    let nextIndex
    let nextTrack
    const preloaded = gaplessPreloadRef.current
    if (isGaplessPlaybackEnabled && preloaded && String(activeQueue[preloaded.index]?.id || '') === preloaded.trackId) {
      nextIndex = preloaded.index
      nextTrack = activeQueue[nextIndex]
    } else if (isShuffleEnabled) {
      const candidates = activeQueue
        .map((track, index) => ({ track, index }))
        .filter(({ track }) => track?.id && !shufflePlayedIdsRef.current.has(getPlaybackIdentity(track)))
      if (!candidates.length) return
      const selection = candidates[Math.floor(Math.random() * candidates.length)]
      nextIndex = selection.index
      nextTrack = selection.track
      shufflePlayedIdsRef.current.add(getPlaybackIdentity(nextTrack))
    } else {
      nextIndex = activeCurrentIndex + 1
      nextTrack = activeQueue[nextIndex]
    }
    if (!nextTrack) return
    if (isShuffleEnabled) shufflePlayedIdsRef.current.add(getPlaybackIdentity(nextTrack))
    if (manualSkip && currentTrack) {
      const actualDuration = Number(audioRef.current?.duration) || Number(duration) || 0
      const actualProgress = Number(audioRef.current?.currentTime) || Number(progress) || 0
      const rapidSkip = !recentlySeekedRef.current && (actualDuration > 0
        ? actualProgress < Math.min(30, actualDuration * 0.25)
        : actualProgress < 20)
      if (rapidSkip) {
        recordRecommendationEvent(currentTrack, 'track_skipped', {
          progressSeconds: actualProgress,
          durationSeconds: actualDuration
        })
      }
    }
    invalidatePendingRecommendations()
    const selectedTrack = selectTrackAudio(nextTrack)
    const nextQueue = activeQueue.map((queuedTrack, index) => index === nextIndex ? selectedTrack : queuedTrack)
    commitQueue(nextQueue)
    setAudioEngineQueue(nextQueue, activeCurrentIndex)
    setListenHistory((history) => pushHistory(history, selectedTrack))
    enginePlayIndex(nextIndex)
  }
  const previous = () => {
    const activeQueue = queueRef.current
    const previousIndex = getAudioEngineState().currentIndex - 1
    const previousTrack = activeQueue[previousIndex]
    if (!previousTrack) return
    invalidatePendingRecommendations()
    enginePrevious()
  }
  const seek = (value) => {
    const requestedPosition = Number(value)
    if (!Number.isFinite(requestedPosition)) return
    const position = Math.max(0, Number.isFinite(duration) && duration > 0 ? Math.min(requestedPosition, duration) : requestedPosition)
    recentlySeekedRef.current = position
    setProgress(position)
    engineSeekTo(position)
  }
  const prepareTransferredPlayback = (snapshot, resolvedQueue) => new Promise((resolve, reject) => {
    invalidatePendingRecommendations()
    const tracks = Array.isArray(resolvedQueue) ? resolvedQueue : []
    const index = Math.max(0, Math.min(Number(snapshot.currentIndex) || 0, tracks.length - 1))
    const track = selectTrackAudio(tracks[index] || snapshot.track)
    const transferredTracks = tracks.map((queuedTrack, queuedIndex) => queuedIndex === index ? track : queuedTrack)
    commitQueue(transferredTracks)
    setAudioEngineQueue(transferredTracks, index)
    if (!track?.audio && !track?.downloadUrl) { resolve(false); return }
    if (handoffPreparationRef.current) {
      clearTimeout(handoffPreparationRef.current.timeout)
      if (handoffPreparationRef.current.seekHandler) audioRef.current?.removeEventListener('seeked', handoffPreparationRef.current.seekHandler)
      handoffPreparationRef.current.resolve(false)
    }
    const timeout = setTimeout(() => {
      if (!handoffPreparationRef.current) return
      if (handoffPreparationRef.current.seekHandler) audioRef.current?.removeEventListener('seeked', handoffPreparationRef.current.seekHandler)
      handoffPreparationRef.current = null
      reject(new Error('Timed out while loading the transferred audio source.'))
    }, 12000)
    handoffPreparationRef.current = { position: Math.max(0, snapshot.positionMs / 1000), resolve, reject, timeout }
    commitQueue(tracks)
    setAudioEngineQueue(tracks, index)
    enginePlayIndex(index, { shouldPlay: false, position: Math.max(0, snapshot.positionMs / 1000), handoff: true })
    setProgress(Math.max(0, snapshot.positionMs / 1000))
    setIsPlaying(false)
    setIsShuffleEnabled(Boolean(snapshot.shuffle))
    repeatModeRef.current = snapshot.repeat === true
      ? 'one'
      : typeof snapshot.repeat === 'string' && snapshot.repeat !== 'false' ? snapshot.repeat : 'off'
    setIsRepeatEnabled(repeatModeRef.current !== 'off')
    setIsAutoplayEnabled(Boolean(snapshot.autoplay))
  })
  const setPlaybackPaused = (paused) => paused ? enginePause() : enginePlay()
  const pauseForHandoff = () => {
    invalidatePendingRecommendations()
    const position = Number(audioRef.current?.currentTime) || progress || 0
    setProgress(position)
    enginePause()
    return position
  }
  const startPreparedPlayback = async () => {
    const audio = audioRef.current
    if (!audio || !currentTrack) return { ok: false, error: new Error('No prepared audio source is available.') }
    const initialPosition = Number(audio.currentTime) || 0
    const result = await enginePlayWithResult()
    if (!result.ok) {
      setIsPlaying(false)
      return result
    }
    const advanced = await new Promise((resolve) => {
      let timeout
      const cleanup = () => {
        clearTimeout(timeout)
        audio.removeEventListener('timeupdate', checkProgress)
        audio.removeEventListener('playing', checkProgress)
      }
      const checkProgress = () => {
        if (!audio.paused && Number(audio.currentTime) > initialPosition + 0.05) {
          cleanup()
          resolve(true)
        }
      }
      audio.addEventListener('timeupdate', checkProgress)
      audio.addEventListener('playing', checkProgress)
      timeout = setTimeout(() => {
        cleanup()
        resolve(false)
      }, 3000)
      checkProgress()
    })
    if (!advanced) {
      enginePause()
      setIsPlaying(false)
      return { ok: false, error: new Error('Audio started but its playback position did not advance.') }
    }
    return { ok: true }
  }
  const handleTimeUpdate = (position, actualDuration, track = currentTrack) => {
    setProgress(Number(position) || 0)
    if (Number(actualDuration) > 0) setDuration(Number(actualDuration))
    if (recentlySeekedRef.current !== null) {
      if (!hasResumedPlaybackAfterSeek(recentlySeekedRef.current, Number(position))) return
      recentlySeekedRef.current = null
    }
    const session = ensurePlaybackSession(track)
    if (session?.started && !session.progressRecorded && actualDuration > 0
      && position >= Math.min(30, actualDuration * 0.2)) {
      session.progressRecorded = true
      recordRecommendationEvent(track, 'meaningful_progress', {
        progressSeconds: position,
        durationSeconds: actualDuration
      })
    }
  }
  const handlePlaybackStart = (track = currentTrack) => {
    const initiated = playbackInitiatedAtRef.current
    if (initiated && initiated.trackId === String(track?.id || '')) {
      logAutumnQueueEngine('playback-started', {
        localGenerationId: initiated.requestId,
        seedSongId: initiated.trackId,
        source: initiated.source,
        playbackLatencyMs: getMonotonicTime() - initiated.startedAt
      })
      playbackInitiatedAtRef.current = null
    }
    const session = ensurePlaybackSession(track)
    if (!session || session.started) return
    session.started = true
    recordRecommendationEvent(track, 'track_started')
  }
  const handleLoadedMetadata = (event) => {
    setDuration(Number(event.currentTarget?.duration) || 0)
    if (handoffPreparationRef.current) {
      const preparation = handoffPreparationRef.current
      const audioElement = event.currentTarget
      const position = Math.max(0, Math.min(preparation.position, Number(audioElement?.duration) || preparation.position))
      const finishSeek = () => {
        if (handoffPreparationRef.current !== preparation || audioElement.seeking) return
        const restoredPosition = Number(audioElement.currentTime) || 0
        if (Math.abs(restoredPosition - position) > 0.5) return
        handoffPreparationRef.current = null
        audioElement.removeEventListener('seeked', preparation.seekHandler)
        clearTimeout(preparation.timeout)
        setProgress(restoredPosition)
        preparation.resolve({ position: restoredPosition })
      }
      preparation.seekHandler = finishSeek
      audioElement.addEventListener('seeked', finishSeek)
      try {
        audioElement.currentTime = position
        finishSeek()
      } catch (error) {
        audioElement.removeEventListener('seeked', finishSeek)
        handoffPreparationRef.current = null
        clearTimeout(preparation.timeout)
        preparation.reject(error)
      }
    }
  }
  const handleAudioError = () => {
    const preparation = handoffPreparationRef.current
    if (!preparation) return
    handoffPreparationRef.current = null
    clearTimeout(preparation.timeout)
    if (preparation.seekHandler) audioRef.current?.removeEventListener('seeked', preparation.seekHandler)
    const mediaError = audioRef.current?.error
    const error = new Error(`The transferred audio source failed to load${mediaError?.code ? ` (media error ${mediaError.code})` : ''}.`)
    error.name = 'NotSupportedError'
    preparation.reject(error)
  }
  const handlePlaybackEnded = (track, position, actualDuration) => {
    const session = ensurePlaybackSession(track)
    if (session && !session.completionRecorded) {
      session.completionRecorded = true
      recordRecommendationEvent(track, 'track_completed', {
        progressSeconds: Number(position) || Number(actualDuration) || 0,
        durationSeconds: Number(actualDuration) || Number(duration) || 0
      })
    }
    if (getAudioEngineState().repeat === 'one' && session) {
      session.replayCount += 1
      recordRecommendationEvent(track, 'track_replayed', {
        progressSeconds: Number(position) || Number(actualDuration) || 0,
        durationSeconds: Number(actualDuration) || Number(duration) || 0
      }, `${session.key}:replay:${session.replayCount}`)
    }
  }
  const toggleShuffle = () => {
    const nextEnabled = !isShuffleEnabled
    shufflePlayedIdsRef.current = nextEnabled && currentTrack?.id
      ? new Set([getPlaybackIdentity(currentTrack)])
      : new Set()
    setIsShuffleEnabled(nextEnabled)
  }
  const toggleRepeat = () => {
    const nextEnabled = !isRepeatEnabled
    repeatModeRef.current = nextEnabled ? 'one' : 'off'
    setIsRepeatEnabled(nextEnabled)
  }
  const setAutoplayEnabled = (enabled) => setIsAutoplayEnabled(Boolean(enabled))
  const setGaplessPlaybackEnabled = (enabled) => setIsGaplessPlaybackEnabled(Boolean(enabled))
  const setDataSavingEnabled = (enabled) => setIsDataSavingEnabled(Boolean(enabled))
  const toggleQueue = () => setIsQueueOpen((open) => !open)
  const closeQueue = () => setIsQueueOpen(false)
  const audioRef = { current: getAudioElement() }

  useEffect(() => {
    const preloadAudio = preloadAudioRef.current
    if (!preloadAudio) return
    if (!isGaplessPlaybackEnabled || !isAutoplayEnabled || !currentTrack || currentIndex < 0 || !queue.length) {
      gaplessPreloadRef.current = null
      setAudioEnginePreferredNext(-1, '')
      preloadAudio.removeAttribute('src')
      preloadAudio.load()
      return
    }

    let nextIndex = currentIndex + 1
    if (isShuffleEnabled) {
      const candidates = queue.map((track, index) => ({ track, index }))
        .filter(({ track }) => track?.id && !shufflePlayedIdsRef.current.has(getPlaybackIdentity(track)))
      if (!candidates.length) {
        gaplessPreloadRef.current = null
        setAudioEnginePreferredNext(-1, '')
        preloadAudio.removeAttribute('src')
        preloadAudio.load()
        return
      }
      nextIndex = candidates[Math.floor(Math.random() * candidates.length)].index
    }

    const nextTrack = queue[nextIndex]
    const audioUrl = nextTrack
      ? getBestAudioUrl(nextTrack.downloadUrl) || getBestAudioUrl(nextTrack.audio)
      : null
    if (!audioUrl || !nextTrack?.id) {
      gaplessPreloadRef.current = null
      setAudioEnginePreferredNext(-1, '')
      preloadAudio.removeAttribute('src')
      preloadAudio.load()
      return
    }

    const trackId = String(nextTrack.id)
    gaplessPreloadRef.current = { index: nextIndex, trackId }
    setAudioEnginePreferredNext(nextIndex, trackId)
    if (preloadAudio.src !== audioUrl) {
      preloadAudio.src = audioUrl
      preloadAudio.load()
    }
  }, [currentIndex, currentTrack, isAutoplayEnabled, isGaplessPlaybackEnabled, isShuffleEnabled, queue])

  useEffect(() => {
    shuffleEnabledRef.current = isShuffleEnabled
  }, [isShuffleEnabled])

  useEffect(() => {
    configureAudioEngine({
      onTrackChanged: (song, index) => {
        const state = getAudioEngineState()
        queueRef.current = state.queue
        setQueue(state.queue)
        setCurrentIndex(index)
        setCurrentTrack(song)
        setProgress(state.progress)
        setDuration(state.duration)
        if (shuffleEnabledRef.current && song?.id) shufflePlayedIdsRef.current.add(getPlaybackIdentity(song))
        if (song) setListenHistory((history) => pushHistory(history, song))
      },
      onStateChange: (state) => {
        setIsPlaying(state.isPlaying)
        setProgress(state.progress)
        setDuration(state.duration)
      },
      onProgress: handleTimeUpdate,
      onLoadedMetadata: handleLoadedMetadata,
      onPlaybackStart: handlePlaybackStart,
      onPlaybackEnded: handlePlaybackEnded,
      onError: handleAudioError
    })
    const audio = getAudioElement()
    if (!metadataSyncedRef.current && audio?.readyState >= 1) {
      metadataSyncedRef.current = true
      handleLoadedMetadata({ currentTarget: audio })
    }
  })

  useEffect(() => {
    setAudioEngineQueue(queue, currentIndex)
  }, [currentIndex, queue])

  useEffect(() => {
    setAudioEngineOptions({
      autoplay: isAutoplayEnabled,
      shuffle: isShuffleEnabled,
      repeat: isRepeatEnabled ? (repeatModeRef.current === 'all' ? 'all' : 'one') : 'off',
      volume,
      playedIds: [...shufflePlayedIdsRef.current]
    })
  }, [isAutoplayEnabled, isRepeatEnabled, isShuffleEnabled, volume])

  return (
    <PlayerContext.Provider value={{ currentTrack, queue, currentIndex, isQueueLoading, isAutoplayEnabled, setIsAutoplayEnabled: setAutoplayEnabled, isGaplessPlaybackEnabled, setIsGaplessPlaybackEnabled: setGaplessPlaybackEnabled, isDataSavingEnabled, setIsDataSavingEnabled: setDataSavingEnabled, listenHistory, likedSongs, followedArtists, toggleFollowArtist, recommendationEvents, isLiked, toggleLike, addToQueue, addTracksToQueue, reorderQueue, listenAgain, addToListenAgain, isNotInterested, markNotInterested, restoreInterest, addToLibrary, removeFromLibrary, userPlaylists, setUserPlaylists, searchHistory, setSearchHistory, feedbackHistory, setFeedbackHistory, isPlaying, progress, duration, volume, setVolume, isShuffleEnabled, isRepeatEnabled, repeatMode: repeatModeRef.current, isQueueOpen, playTrack, togglePlay, stopPlayback, next, previous, seek, toggleShuffle, toggleRepeat, toggleQueue, closeQueue, prepareTransferredPlayback, pauseForHandoff, setPlaybackPaused, startPreparedPlayback }}>
        {children}
        <audio ref={preloadAudioRef} preload="auto" aria-hidden="true" className="hidden" />
    </PlayerContext.Provider>
  )
}

export const usePlayer = () => useContext(PlayerContext)