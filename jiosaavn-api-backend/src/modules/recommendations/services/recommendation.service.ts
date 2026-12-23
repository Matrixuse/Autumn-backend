import { ObjectId, type Collection } from 'mongodb'
import { getDatabase } from '#common/database'
import type { RecommendationEvent } from '#modules/recommendations/models'
import type { UserTasteProfile } from '#modules/recommendations/models/user-taste-profile.model'
import { SearchSongsUseCase } from '#modules/search/use-cases/search-songs/search-songs.use-case'
import { GetSongSuggestionsUseCase } from '#modules/songs/use-cases/get-song-suggestions/get-song-suggestions.use-case'
import { AccountDataService } from '#modules/account-data/services'
import { LikedSongService } from '#modules/liked-songs/services'

interface RecommendationEventDocument {
  _id: ObjectId
  userId: ObjectId
  eventId: string
  type: RecommendationEvent['type']
  trackId: string
  track?: RecommendationEvent['track']
  progressSeconds?: number
  durationSeconds?: number
  occurredAt: Date
}

interface PastPlaysSnapshotDocument {
  _id: ObjectId
  userId: ObjectId
  dateKey: string
  generatedAt: Date
  version: string
  songs: Array<Record<string, unknown>>
}

interface SongMixesSnapshotDocument {
  _id: ObjectId
  userId: ObjectId
  dateKey: string
  generatedAt: Date
  version: string
  songs: Array<Record<string, unknown>>
  diagnostics?: Record<string, unknown>
}

interface UserTasteProfileDocument extends Omit<UserTasteProfile, 'userId'> {
  _id: ObjectId
  userId: ObjectId
}

export const MAX_RECOMMENDATION_EVENTS_PER_USER = 1000
const PAST_PLAYS_TARGET = 24
const PAST_PLAYS_MIN_HISTORY = 5
const PAST_PLAYS_INACTIVE_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000

export const AUTUMN_MOODS = [
  'Energise',
  'Feel good',
  'Focus',
  'Party',
  'Relax',
  'Romance',
  'Sad',
  'Sleep',
  'Workout'
] as const

const HALF_LIVES_DAYS = {
  search: 7,
  mood: 14,
  listening: 30,
  artist: 60,
  genre: 60,
  skip: 14
}

let recommendationIndexesPromise: Promise<void> | undefined
let pastPlaysIndexesPromise: Promise<void> | undefined
let songMixesIndexesPromise: Promise<void> | undefined
let tasteProfileIndexesPromise: Promise<void> | undefined

const normalizeTrackId = (value: unknown) => String(value ?? '').trim()
const normalizeArtist = (value: unknown) =>
  String(value ?? '')
    .replaceAll(/\s+/g, ' ')
    .trim()

const getDateKey = (date = new Date()) => {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

const getTrackIdentifier = (track: Record<string, unknown> | undefined, fallbackId?: string) =>
  normalizeTrackId(track?.id ?? track?.trackId ?? fallbackId)

const getTrackDescriptor = (track: Record<string, unknown> | undefined = {}, fallbackId = '') => ({
  id: getTrackIdentifier(track, fallbackId),
  title: String(track?.title ?? track?.name ?? 'Unknown track').slice(0, 200),
  artist: normalizeArtist(track?.artist ?? track?.subtitle ?? track?.primaryArtists ?? 'Unknown artist').slice(0, 200),
  image: typeof track?.image === 'string' ? track.image : typeof track?.imageUrl === 'string' ? track.imageUrl : '',
  audio: typeof track?.audio === 'string' ? track.audio : typeof track?.audioUrl === 'string' ? track.audioUrl : '',
  album: String(track?.album ?? track?.albumName ?? '').slice(0, 200),
  language: String(track?.language ?? 'hindi').toLowerCase().slice(0, 64),
  duration: Number(track?.duration ?? track?.durationSeconds ?? 0),
  year: String(track?.year ?? ''),
  ...track
})

const shuffleOnce = <T>(items: T[]) => {
  const next = [...items]
  for (let index = next.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1))
    ;[next[index], next[swapIndex]] = [next[swapIndex], next[index]]
  }
  return next
}

const sortTracks = (tracks: Array<{ id: string; score: number; song: Record<string, unknown> }>) =>
  [...tracks].sort((first, second) => second.score - first.score || String(first.id).localeCompare(String(second.id)))

const calculateTimeDecay = (occurredAt: Date, halfLifeDays: number): number => {
  const ageInDays = Math.max(0, (Date.now() - occurredAt.getTime()) / DAY_MS)
  return Math.max(0.01, 2 ** (-ageInDays / halfLifeDays))
}

const classifyTextMoods = (text: string): string[] => {
  const lower = text.toLowerCase()
  const matched = new Set<string>()

  if (/\b(energise|energy|dance|edm|fast|rock|upbeat|hype|gym|workout)\b/.test(lower)) matched.add('Energise')
  if (/\b(happy|feel\s*good|sunshine|smile|summer|vibe|positive|joy)\b/.test(lower)) matched.add('Feel good')
  if (/\b(focus|lofi|study|calm|instrumental|piano|ambient|concentration)\b/.test(lower)) matched.add('Focus')
  if (/\b(party|club|punjabi|bhangra|dj|remix|banger|night)\b/.test(lower)) matched.add('Party')
  if (/\b(relax|chill|lounge|peaceful|soft|easy|acoustic|unwind)\b/.test(lower)) matched.add('Relax')
  if (/\b(romance|love|romantic|heart|soul|arijit|pritam|couples)\b/.test(lower)) matched.add('Romance')
  if (/\b(sad|emotional|heartbreak|breakup|tear|alone|pain|cry)\b/.test(lower)) matched.add('Sad')
  if (/\b(sleep|bedtime|rain|lullaby|peaceful|night)\b/.test(lower)) matched.add('Sleep')
  if (/\b(workout|fitness|running|beast|motivation|power|push)\b/.test(lower)) matched.add('Workout')

  return [...matched]
}

const getHourTimeSlot = (date = new Date()): string => {
  const hour = date.getHours()
  if (hour >= 5 && hour < 9) return '05-09'
  if (hour >= 9 && hour < 13) return '09-13'
  if (hour >= 13 && hour < 17) return '13-17'
  if (hour >= 17 && hour < 21) return '17-21'
  if (hour >= 21) return '21-00'
  return '00-05'
}

const calculateSongAttributeSimilarity = (a: Record<string, unknown>, b: Record<string, unknown>): number => {
  let score = 0
  const artistA = normalizeArtist(a.artist).toLowerCase()
  const artistB = normalizeArtist(b.artist).toLowerCase()
  if (artistA && artistB && (artistA.includes(artistB) || artistB.includes(artistA))) score += 0.5

  const albumA = String(a.album ?? '').toLowerCase()
  const albumB = String(b.album ?? '').toLowerCase()
  if (albumA && albumB && albumA === albumB) score += 0.3

  const langA = String(a.language ?? '').toLowerCase()
  const langB = String(b.language ?? '').toLowerCase()
  if (langA && langB && langA === langB) score += 0.2

  return Math.min(1.0, score)
}

const derivePastPlaysCandidates = (events: RecommendationEvent[], history: Array<Record<string, unknown>>) => {
  const trackMap = new Map<
    string,
    {
      id: string
      song: Record<string, unknown>
      lastPlayedAt: Date | null
      eventCount: number
      completed: number
      recent7: number
      recent30: number
      skipped: number
      replays: number
      meaningfulProgress: number
    }
  >()

  history.forEach((song) => {
    const id = getTrackIdentifier(song as Record<string, unknown>, '')
    if (!id) return
    trackMap.set(id, {
      id,
      song: getTrackDescriptor(song as Record<string, unknown>, id),
      lastPlayedAt: null,
      eventCount: 0,
      completed: 0,
      recent7: 0,
      recent30: 0,
      skipped: 0,
      replays: 0,
      meaningfulProgress: 0
    })
  })

  events.forEach((event) => {
    const id = normalizeTrackId(event.trackId)
    if (!id) return
    const existing = trackMap.get(id) ?? {
      id,
      song: getTrackDescriptor(event.track as Record<string, unknown>, id),
      lastPlayedAt: null,
      eventCount: 0,
      completed: 0,
      recent7: 0,
      recent30: 0,
      skipped: 0,
      replays: 0,
      meaningfulProgress: 0
    }
    if (event.track)
      existing.song = { ...existing.song, ...getTrackDescriptor(event.track as Record<string, unknown>, id) }
    const occurredAt = new Date(event.occurredAt)
    if (!Number.isNaN(occurredAt.getTime())) {
      const deltaDays = (Date.now() - occurredAt.getTime()) / DAY_MS
      if (deltaDays <= 7) existing.recent7 += 1
      if (deltaDays <= 30) existing.recent30 += 1
      if (!existing.lastPlayedAt || occurredAt.getTime() > existing.lastPlayedAt.getTime())
        existing.lastPlayedAt = occurredAt
    }
    if (event.type === 'track_started' || event.type === 'meaningful_progress') existing.eventCount += 1
    if (event.type === 'track_completed') existing.completed += 1
    if (event.type === 'track_skipped') existing.skipped += 1
    if (event.type === 'track_replayed') existing.replays += 1
    if (event.type === 'meaningful_progress') existing.meaningfulProgress += 1
    trackMap.set(id, existing)
  })

  const candidates: Array<{ id: string; score: number; song: Record<string, unknown> }> = []
  for (const entry of trackMap.values()) {
    const historicalActivity = Math.max(entry.eventCount, entry.completed, entry.replays)
    if (historicalActivity < PAST_PLAYS_MIN_HISTORY) continue
    if (!entry.lastPlayedAt || (Date.now() - entry.lastPlayedAt.getTime()) / DAY_MS < PAST_PLAYS_INACTIVE_DAYS) continue
    if (entry.recent7 > Math.max(1, Math.round(historicalActivity * 0.4))) continue

    const completionRate = entry.eventCount > 0 ? entry.completed / entry.eventCount : 0
    const skipRate = entry.eventCount > 0 ? entry.skipped / entry.eventCount : 0
    const daysSinceLastPlay = entry.lastPlayedAt
      ? (Date.now() - entry.lastPlayedAt.getTime()) / DAY_MS
      : Number.POSITIVE_INFINITY
    const historicalAffinity = clamp(
      (historicalActivity / 12) * 35 + completionRate * 35 * 100 + entry.replays * 8 + entry.meaningfulProgress * 6,
      0,
      100
    )
    const dormancy = clamp((daysSinceLastPlay / 60) * 100 + (entry.recent30 === 0 ? 20 : 0), 0, 100)
    const currentDisinterest = clamp(
      (historicalActivity > 0 ? ((historicalActivity - entry.recent30) / historicalActivity) * 100 : 0) +
        skipRate * 40 +
        (completionRate < 0.5 ? 10 : 0) +
        (daysSinceLastPlay >= 30 ? 12 : 0),
      0,
      100
    )
    const score = 0.45 * historicalAffinity + 0.3 * dormancy + 0.25 * currentDisinterest

    candidates.push({
      id: entry.id,
      song: { ...entry.song },
      score: Number(score.toFixed(2))
    })
  }

  return sortTracks(candidates).slice(0, PAST_PLAYS_TARGET * 3)
}

export class RecommendationService {
  private readonly searchSongsUseCase: SearchSongsUseCase
  private readonly getSongSuggestionsUseCase: GetSongSuggestionsUseCase
  private readonly accountDataService: AccountDataService
  private readonly likedSongService: LikedSongService

  constructor(
    searchSongsUseCase = new SearchSongsUseCase(),
    getSongSuggestionsUseCase = new GetSongSuggestionsUseCase(),
    accountDataService = new AccountDataService(),
    likedSongService = new LikedSongService()
  ) {
    this.searchSongsUseCase = searchSongsUseCase
    this.getSongSuggestionsUseCase = getSongSuggestionsUseCase
    this.accountDataService = accountDataService
    this.likedSongService = likedSongService
  }

  private async getEventsCollection(): Promise<Collection<RecommendationEventDocument>> {
    const database = await getDatabase()
    const collection = database.collection<RecommendationEventDocument>('recommendation_events')
    recommendationIndexesPromise ??= Promise.all([
      collection.createIndex({ userId: 1, eventId: 1 }, { unique: true }),
      collection.createIndex({ userId: 1, occurredAt: -1 })
    ])
      .then(() => undefined)
      .catch((error) => {
        recommendationIndexesPromise = undefined
        throw error
      })
    await recommendationIndexesPromise
    return collection
  }

  private async getPastPlaysCollection(): Promise<Collection<PastPlaysSnapshotDocument>> {
    const database = await getDatabase()
    const collection = database.collection<PastPlaysSnapshotDocument>('past_plays_snapshots')
    pastPlaysIndexesPromise ??= Promise.all([
      collection.createIndex({ userId: 1, dateKey: 1 }, { unique: true }),
      collection.createIndex({ userId: 1, generatedAt: -1 })
    ])
      .then(() => undefined)
      .catch((error) => {
        pastPlaysIndexesPromise = undefined
        throw error
      })
    await pastPlaysIndexesPromise
    return collection
  }

  private async getSongMixesCollection(): Promise<Collection<SongMixesSnapshotDocument>> {
    const database = await getDatabase()
    const collection = database.collection<SongMixesSnapshotDocument>('song_mixes_snapshots')
    songMixesIndexesPromise ??= Promise.all([
      collection.createIndex({ userId: 1, dateKey: 1 }, { unique: true }),
      collection.createIndex({ userId: 1, generatedAt: -1 })
    ])
      .then(() => undefined)
      .catch((error) => {
        songMixesIndexesPromise = undefined
        throw error
      })
    await songMixesIndexesPromise
    return collection
  }

  private async getTasteProfilesCollection(): Promise<Collection<UserTasteProfileDocument>> {
    const database = await getDatabase()
    const collection = database.collection<UserTasteProfileDocument>('user_taste_profiles')
    tasteProfileIndexesPromise ??= collection
      .createIndex({ userId: 1 }, { unique: true })
      .then(() => undefined)
      .catch((error) => {
        tasteProfileIndexesPromise = undefined
        throw error
      })
    await tasteProfileIndexesPromise
    return collection
  }

  async recordEvents(userId: string, events: RecommendationEvent[]) {
    if (!ObjectId.isValid(userId)) throw new Error('Invalid user ID')
    if (!events.length) return { acceptedCount: 0 }

    const databaseUserId = new ObjectId(userId)
    const collection = await this.getEventsCollection()
    const uniqueEvents = [...new Map(events.map((event) => [event.eventId, event])).values()]
    const operations = uniqueEvents.map((event) => ({
      updateOne: {
        filter: { userId: databaseUserId, eventId: event.eventId },
        update: {
          $setOnInsert: {
            userId: databaseUserId,
            eventId: event.eventId,
            type: event.type,
            trackId: event.trackId,
            track: event.track,
            progressSeconds: event.progressSeconds,
            durationSeconds: event.durationSeconds,
            occurredAt: new Date(event.occurredAt)
          }
        },
        upsert: true
      }
    }))

    const result = await collection.bulkWrite(operations, { ordered: false })
    const overflow = await collection
      .find({ userId: databaseUserId })
      .sort({ occurredAt: -1, _id: -1 })
      .skip(MAX_RECOMMENDATION_EVENTS_PER_USER)
      .project({ _id: 1 })
      .toArray()

    if (overflow.length) {
      await collection.deleteMany({ _id: { $in: overflow.map((event) => event._id) } })
    }

    return { acceptedCount: result.upsertedCount }
  }

  async getProfile(userId: string) {
    if (!ObjectId.isValid(userId)) throw new Error('Invalid user ID')
    const collection = await this.getEventsCollection()
    const events = await collection
      .find({ userId: new ObjectId(userId) })
      .sort({ occurredAt: -1, _id: -1 })
      .limit(MAX_RECOMMENDATION_EVENTS_PER_USER)
      .toArray()

    return {
      events: events
        .reverse()
        .map(({ eventId, type, trackId, track, progressSeconds, durationSeconds, occurredAt }) => ({
          eventId,
          type,
          trackId,
          track,
          progressSeconds,
          durationSeconds,
          occurredAt: occurredAt.toISOString()
        }))
    }
  }

  async getPastPlaysSnapshot(
    userId: string,
    events: RecommendationEvent[],
    history: Array<Record<string, unknown>> = []
  ) {
    if (!ObjectId.isValid(userId)) throw new Error('Invalid user ID')

    const dateKey = getDateKey()
    const snapshotCollection = await this.getPastPlaysCollection()
    const existing = await snapshotCollection.findOne({ userId: new ObjectId(userId), dateKey })
    if (existing) {
      return {
        dateKey: existing.dateKey,
        generatedAt: existing.generatedAt.toISOString(),
        version: existing.version,
        songs: existing.songs
      }
    }

    const candidates = derivePastPlaysCandidates(events, history)
    const selected = shuffleOnce(candidates).slice(0, PAST_PLAYS_TARGET)
    const snapshot = {
      userId: new ObjectId(userId),
      dateKey,
      generatedAt: new Date(),
      version: 'past-plays-v1',
      songs: selected.map((candidate) => candidate.song)
    }

    await snapshotCollection.updateOne(
      { userId: new ObjectId(userId), dateKey },
      { $setOnInsert: snapshot },
      { upsert: true }
    )

    return {
      dateKey,
      generatedAt: snapshot.generatedAt.toISOString(),
      version: snapshot.version,
      songs: snapshot.songs
    }
  }

  /**
   * Builds or updates the AHRE User Taste Profile for an authenticated user.
   */
  async buildUserTasteProfile(
    userId: string,
    events: RecommendationEvent[] = [],
    history: Array<Record<string, unknown>> = [],
    likedSongs: Array<Record<string, unknown>> = [],
    accountData?: any
  ): Promise<UserTasteProfile> {
    const songScores: Record<string, { score: number; lastUpdated: string }> = {}
    const artistScores: Record<string, { score: number; lastUpdated: string }> = {}
    const genreScores: Record<string, { score: number; lastUpdated: string }> = {}
    const languageScores: Record<string, { score: number; lastUpdated: string }> = {}
    const moodScores: Record<string, { score: number; lastUpdated: string }> = {}
    const albumScores: Record<string, { score: number; lastUpdated: string }> = {}
    const timePatternScores: Record<string, { score: number; lastUpdated: string }> = {}

    const addAffinity = (
      dict: Record<string, { score: number; lastUpdated: string }>,
      key: string,
      points: number,
      date = new Date(),
      halfLifeDays = HALF_LIVES_DAYS.listening
    ) => {
      const normKey = key.trim().toLowerCase()
      if (!normKey) return
      const decay = calculateTimeDecay(date, halfLifeDays)
      const current = dict[normKey]?.score ?? 0
      // Diminishing returns: new points added decrease as current score grows
      const addedPoints = (points * decay) / (1 + 0.1 * Math.abs(current))
      dict[normKey] = {
        score: Math.max(-50, Math.min(200, current + addedPoints)),
        lastUpdated: date.toISOString()
      }
    }

    // 1. Process Liked Songs (+10 points)
    likedSongs.forEach((song) => {
      const descriptor = getTrackDescriptor(song)
      if (descriptor.id) addAffinity(songScores, descriptor.id, 10)
      if (descriptor.artist) addAffinity(artistScores, descriptor.artist, 8, new Date(), HALF_LIVES_DAYS.artist)
      if (descriptor.album) addAffinity(albumScores, descriptor.album, 5)
      if (descriptor.language) addAffinity(languageScores, descriptor.language, 6, new Date(), HALF_LIVES_DAYS.genre)
    })

    // 2. Process User Playlists (+8 points)
    const playlists = accountData?.userPlaylists ?? []
    playlists.forEach((pl: any) => {
      const songs = Array.isArray(pl.songs) ? pl.songs : []
      songs.forEach((song: any) => {
        const descriptor = getTrackDescriptor(song)
        if (descriptor.id) addAffinity(songScores, descriptor.id, 8)
        if (descriptor.artist) addAffinity(artistScores, descriptor.artist, 6, new Date(), HALF_LIVES_DAYS.artist)
      })
    })

    // 3. Process Followed Artists (+4 points)
    const followed = accountData?.followedArtists ?? []
    followed.forEach((art: any) => {
      const artName = typeof art === 'string' ? art : art?.name ?? art?.artist
      if (artName) addAffinity(artistScores, artName, 4, new Date(), HALF_LIVES_DAYS.artist)
    })

    // 4. Process Search History (+2 points)
    const searches = accountData?.searchHistory ?? []
    searches.forEach((query: string) => {
      const lower = query.toLowerCase()
      addAffinity(artistScores, lower, 2, new Date(), HALF_LIVES_DAYS.search)
      const moods = classifyTextMoods(lower)
      moods.forEach((m) => addAffinity(moodScores, m, 3, new Date(), HALF_LIVES_DAYS.mood))
    })

    // 5. Process Listening History (+6 to +3 points)
    history.forEach((song, idx) => {
      const descriptor = getTrackDescriptor(song)
      const points = idx < 10 ? 6 : idx < 30 ? 4 : 2
      if (descriptor.id) addAffinity(songScores, descriptor.id, points)
      if (descriptor.artist) addAffinity(artistScores, descriptor.artist, Math.max(1, points - 1), new Date(), HALF_LIVES_DAYS.artist)
      if (descriptor.language) addAffinity(languageScores, descriptor.language, 2, new Date(), HALF_LIVES_DAYS.genre)
    })

    // 6. Process Recommendation Events
    const occurrencesMap = new Map<string, number>()
    events.forEach((ev) => {
      const trackId = normalizeTrackId(ev.trackId)
      const occurredAt = new Date(ev.occurredAt)
      const timeSlot = getHourTimeSlot(occurredAt)
      const descriptor = ev.track ? getTrackDescriptor(ev.track as Record<string, unknown>, trackId) : null

      const count = occurrencesMap.get(trackId) ?? 0
      occurrencesMap.set(trackId, count + 1)

      let pts = 0
      if (ev.type === 'track_liked') pts = 10
      else if (ev.type === 'track_completed') pts = 6
      else if (ev.type === 'meaningful_progress') pts = 3
      else if (ev.type === 'track_replayed') pts = 5
      else if (ev.type === 'recommendation_selected') pts = 4
      else if (ev.type === 'track_skipped') {
        pts = ev.progressSeconds && ev.progressSeconds < 10 ? -4 : -2
      }

      if (pts !== 0 && trackId) {
        addAffinity(songScores, trackId, pts, occurredAt)
        addAffinity(timePatternScores, timeSlot, Math.abs(pts) > 3 ? 2 : 1, occurredAt)
        if (descriptor?.artist) {
          addAffinity(artistScores, descriptor.artist, pts > 0 ? 3 : -2, occurredAt, HALF_LIVES_DAYS.artist)
        }
        if (descriptor?.title) {
          const matchedMoods = classifyTextMoods(`${descriptor.title} ${descriptor.artist}`)
          matchedMoods.forEach((m) => addAffinity(moodScores, m, pts > 0 ? 2 : -1, occurredAt, HALF_LIVES_DAYS.mood))
        }
      }
    })

    const totalEventsCount = events.length + history.length + likedSongs.length
    const stage: UserTasteProfile['stage'] =
      totalEventsCount < 2 ? 'cold_start' : totalEventsCount <= 5 ? 'early' : totalEventsCount <= 20 ? 'developing' : 'established'

    const profile: UserTasteProfile = {
      userId,
      version: 'ahre-v1',
      updatedAt: new Date().toISOString(),
      affinities: {
        songs: songScores,
        artists: artistScores,
        genres: genreScores,
        languages: languageScores,
        moods: moodScores,
        albums: albumScores,
        eras: {},
        timePatterns: timePatternScores
      },
      signalWeights: {
        listeningHistory: 0.25,
        likedSongs: 0.20,
        searchHistory: 0.15,
        moodCompatibility: 0.15,
        artistGenreLanguage: 0.10,
        freshDiscovery: 0.10,
        rediscovery: 0.05
      },
      stage,
      totalEventsCount
    }

    if (ObjectId.isValid(userId)) {
      try {
        const collection = await this.getTasteProfilesCollection()
        await collection.updateOne(
          { userId: new ObjectId(userId) },
          { $set: { ...profile, userId: new ObjectId(userId), updatedAt: new Date() } },
          { upsert: true }
        )
      } catch (_: unknown) {}
    }

    return profile
  }

  /**
   * Main AHRE Recommendation Engine for Song Mixes.
   */
  async getSongMixesSnapshot(
    userId: string,
    events: RecommendationEvent[] = [],
    history: Array<Record<string, unknown>> = [],
    likedSongs: Array<Record<string, unknown>> = [],
    refresh = false
  ) {
    if (!ObjectId.isValid(userId)) throw new Error('Invalid user ID')

    const startTime = Date.now()
    const dateKey = getDateKey()
    const snapshotCollection = await this.getSongMixesCollection()

    // Cache First check unless explicit refresh is requested
    if (!refresh) {
      const existing = await snapshotCollection.findOne({ userId: new ObjectId(userId), dateKey })
      if (existing && Array.isArray(existing.songs) && existing.songs.length > 0) {
        return {
          dateKey: existing.dateKey,
          generatedAt: existing.generatedAt.toISOString(),
          version: existing.version,
          songs: existing.songs,
          diagnostics: existing.diagnostics
        }
      }
    }

    // Load account data for blacklists, search history, followed artists, etc.
    let accountData: any = {}
    try {
      accountData = await this.accountDataService.get(userId)
    } catch (_: unknown) {}

    const notInterestedSet = new Set<string>((accountData?.notInterested ?? []).map(normalizeTrackId).filter(Boolean))

    // 1. Build User Taste Profile
    const tasteProfile = await this.buildUserTasteProfile(userId, events, history, likedSongs, accountData)

    // 2. Candidate Generation (Target pool: 150-300 unique songs)
    const candidateMap = new Map<
      string,
      {
        id: string
        song: Record<string, unknown>
        sources: Set<string>
        primaryCategory: 'taste' | 'mood' | 'search' | 'discovery' | 'rediscovery' | 'related'
      }
    >()

    const addCandidateSong = (
      song: Record<string, unknown>,
      sourceCategory: 'taste' | 'mood' | 'search' | 'discovery' | 'rediscovery' | 'related'
    ) => {
      const id = getTrackIdentifier(song)
      if (!id || notInterestedSet.has(id)) return
      const descriptor = getTrackDescriptor(song, id)
      const existing = candidateMap.get(id)
      if (existing) {
        existing.sources.add(sourceCategory)
        existing.song = { ...existing.song, ...descriptor }
      } else {
        candidateMap.set(id, {
          id,
          song: descriptor,
          sources: new Set([sourceCategory]),
          primaryCategory: sourceCategory
        })
      }
    }

    // A. Liked Songs
    likedSongs.forEach((song) => addCandidateSong(song, 'taste'))

    // B. Listening History
    history.forEach((song, idx) => {
      const cat = idx > 15 ? 'rediscovery' : 'taste'
      addCandidateSong(song, cat)
    })

    // C. Events
    events.forEach((ev) => {
      if (ev.track) {
        const cat = ev.type === 'mood_playback' ? 'mood' : ev.type === 'search_selected' ? 'search' : 'taste'
        addCandidateSong(ev.track as Record<string, unknown>, cat)
      }
    })

    // D. Top Artists & Followed Artists Catalogue Searches
    const topArtistEntries = Object.entries(tasteProfile.affinities.artists)
      .sort((a, b) => b[1].score - a[1].score)
      .slice(0, 5)

    const followedArtists = accountData?.followedArtists ?? []
    const artistSearchQueries = [
      ...topArtistEntries.map(([art]) => art),
      ...followedArtists.map((f: any) => (typeof f === 'string' ? f : f?.name ?? f?.artist)).filter(Boolean)
    ].slice(0, 6)

    for (const artName of artistSearchQueries) {
      if (candidateMap.size >= 250) break
      try {
        const searchRes = await this.searchSongsUseCase.execute({ query: `${artName} songs`, page: 0, limit: 15 })
        if (searchRes?.results) {
          searchRes.results.forEach((s) => addCandidateSong(s as Record<string, unknown>, 'related'))
        }
      } catch (_: unknown) {}
    }

    // E. Search-Based Candidates
    const searchQueries = (accountData?.searchHistory ?? []).slice(0, 5)
    for (const sq of searchQueries) {
      if (candidateMap.size >= 250) break
      try {
        const searchRes = await this.searchSongsUseCase.execute({ query: String(sq), page: 0, limit: 12 })
        if (searchRes?.results) {
          searchRes.results.forEach((s) => addCandidateSong(s as Record<string, unknown>, 'search'))
        }
      } catch (_: unknown) {}
    }

    // F. Mood-Based Candidates
    const topMoods = Object.entries(tasteProfile.affinities.moods)
      .sort((a, b) => b[1].score - a[1].score)
      .slice(0, 3)
      .map(([m]) => m)

    const moodsToQuery = topMoods.length ? topMoods : ['Feel good', 'Relax', 'Energise']
    for (const mood of moodsToQuery) {
      if (candidateMap.size >= 250) break
      try {
        const searchRes = await this.searchSongsUseCase.execute({ query: `${mood} songs music`, page: 0, limit: 15 })
        if (searchRes?.results) {
          searchRes.results.forEach((s) => addCandidateSong(s as Record<string, unknown>, 'mood'))
        }
      } catch (_: unknown) {}
    }

    // G. Fresh Discovery Candidates (Catalogue Popular Hits / Trending)
    if (candidateMap.size < 200) {
      const discoveryQueries = ['Arijit Singh Pritam Anirudh', 'Top Trending Bollywood Pop', 'Acoustic Indie Hits', 'Punjabi Dance Hits']
      for (const dq of discoveryQueries) {
        if (candidateMap.size >= 250) break
        try {
          const searchRes = await this.searchSongsUseCase.execute({ query: dq, page: 0, limit: 15 })
          if (searchRes?.results) {
            searchRes.results.forEach((s) => addCandidateSong(s as Record<string, unknown>, 'discovery'))
          }
        } catch (_: unknown) {}
      }
    }

    // H. Song Suggestions for Top Track
    const topSongId = history[0] ? getTrackIdentifier(history[0]) : likedSongs[0] ? getTrackIdentifier(likedSongs[0]) : ''
    if (topSongId) {
      try {
        const suggestions = await this.getSongSuggestionsUseCase.execute({ songId: topSongId, limit: 20 })
        if (Array.isArray(suggestions)) {
          suggestions.forEach((s) => addCandidateSong(s as Record<string, unknown>, 'taste'))
        }
      } catch (_: unknown) {}
    }

    // 3. Scoring & Sub-Score Calculation
    const allCandidates = [...candidateMap.values()]

    // Calculate normalized Sub-Scores L, F, S, M, A, D, R
    const scoredCandidates = allCandidates.map((cand) => {
      const song = cand.song
      const id = cand.id
      const artist = normalizeArtist(song.artist).toLowerCase()
      const title = String(song.title ?? '').toLowerCase()
      const lang = String(song.language ?? 'hindi').toLowerCase()

      // L: Listening relevance
      const songAffinity = tasteProfile.affinities.songs[id.toLowerCase()]?.score ?? 0
      const L = clamp(songAffinity * 10, 0, 100)

      // F: Liked songs similarity
      const isLiked = likedSongs.some((ls) => getTrackIdentifier(ls) === id)
      const F = isLiked ? 100 : likedSongs.some((ls) => normalizeArtist(ls.artist).toLowerCase() === artist) ? 60 : 0

      // S: Search history relevance
      const isSearched = cand.sources.has('search') || (accountData?.searchHistory ?? []).some((q: string) => title.includes(q.toLowerCase()) || artist.includes(q.toLowerCase()))
      const S = isSearched ? 85 : 0

      // M: Mood compatibility
      const matchedMoods = classifyTextMoods(`${title} ${artist}`)
      let moodScoreSum = 0
      matchedMoods.forEach((m) => {
        moodScoreSum += tasteProfile.affinities.moods[m.toLowerCase()]?.score ?? 0
      })
      const M = clamp(moodScoreSum * 15, 0, 100)

      // A: Artist/Genre/Language affinity
      const artistAffinity = tasteProfile.affinities.artists[artist]?.score ?? 0
      const langAffinity = tasteProfile.affinities.languages[lang]?.score ?? 0
      const A = clamp(artistAffinity * 8 + langAffinity * 5, 0, 100)

      // D: Fresh discovery potential
      const isUnplayed = !history.some((h) => getTrackIdentifier(h) === id)
      const D = isUnplayed ? 80 : 10

      // R: Rediscovery potential
      const isOldHistory = history.slice(15).some((h) => getTrackIdentifier(h) === id)
      const R = isOldHistory ? 85 : 0

      // Dynamic signal weight redistribution if signal is unavailable
      let wL = tasteProfile.signalWeights.listeningHistory
      let wF = tasteProfile.signalWeights.likedSongs
      let wS = tasteProfile.signalWeights.searchHistory
      let wM = tasteProfile.signalWeights.moodCompatibility
      let wA = tasteProfile.signalWeights.artistGenreLanguage
      let wD = tasteProfile.signalWeights.freshDiscovery
      let wR = tasteProfile.signalWeights.rediscovery

      if (S === 0) wS = 0
      if (M === 0) wM = 0
      if (F === 0) wF = 0
      const sumW = wL + wF + wS + wM + wA + wD + wR || 1.0
      wL /= sumW
      wF /= sumW
      wS /= sumW
      wM /= sumW
      wA /= sumW
      wD /= sumW
      wR /= sumW

      let baseScore = wL * L + wF * F + wS * S + wM * M + wA * A + wD * D + wR * R

      // Apply Penalties
      // Overplay penalty: played frequently in recent history
      const recentPlayCount = history.slice(0, 10).filter((h) => getTrackIdentifier(h) === id).length
      if (recentPlayCount >= 2) baseScore -= 12

      // Skip penalty: skipped events
      const skipEventsCount = events.filter((e) => e.trackId === id && e.type === 'track_skipped').length
      if (skipEventsCount > 0) baseScore -= Math.min(30, skipEventsCount * 10)

      return {
        id,
        song,
        baseScore: Number(clamp(baseScore, 5, 100).toFixed(2)),
        category: cand.primaryCategory,
        artist: normalizeArtist(song.artist),
        album: String(song.album ?? '')
      }
    })

    // Filter out invalid candidates
    const validCandidates = scoredCandidates.filter((c) => c.id && c.song.title && c.song.artist)

    // 4. Maximal Marginal Relevance (MMR) & Composition Reranking
    const quotas: Record<string, number> = {
      taste: 8,
      mood: 5,
      search: 4,
      discovery: 3,
      rediscovery: 2,
      related: 2
    }

    let previousSongs: Array<Record<string, unknown>> = []
    if (refresh) {
      const lastSnapshot = await snapshotCollection.findOne({ userId: new ObjectId(userId) }, { sort: { generatedAt: -1 } })
      if (lastSnapshot?.songs) previousSongs = lastSnapshot.songs
    }

    const selectedSongs: Array<Record<string, unknown>> = []
    const selectedDescriptors: Array<Record<string, unknown>> = []
    const artistCounts = new Map<string, number>()
    const albumCounts = new Map<string, number>()

    // For manual refresh: Retain ~70% (16-18) of previous high-scoring valid tracks, replace 25-30%
    if (refresh && previousSongs.length >= 12) {
      const retainCount = Math.min(16, previousSongs.length)
      const retained = previousSongs.slice(0, retainCount)
      retained.forEach((song) => {
        const id = getTrackIdentifier(song)
        if (id && !notInterestedSet.has(id)) {
          selectedSongs.push(song)
          selectedDescriptors.push(getTrackDescriptor(song, id))
          const art = normalizeArtist(song.artist)
          const alb = String(song.album ?? '')
          artistCounts.set(art, (artistCounts.get(art) ?? 0) + 1)
          if (alb) albumCounts.set(alb, (albumCounts.get(alb) ?? 0) + 1)
        }
      })
    }

    // Select candidates per category with MMR
    for (const [cat, targetCount] of Object.entries(quotas)) {
      const categoryCandidates = validCandidates
        .filter((c) => c.category === cat && !selectedDescriptors.some((s) => getTrackIdentifier(s) === c.id))
        .sort((a, b) => b.baseScore - a.baseScore)

      for (const cand of categoryCandidates) {
        if (selectedDescriptors.length >= PAST_PLAYS_TARGET) break

        const artCount = artistCounts.get(cand.artist) ?? 0
        const albCount = albumCounts.get(cand.album) ?? 0

        // Diversity constraints: max 3 per artist, max 2 per album
        if (artCount >= 3 || albCount >= 2) continue

        // Calculate similarity to already selected songs
        let maxSim = 0
        for (const sel of selectedDescriptors) {
          const sim = calculateSongAttributeSimilarity(cand.song, sel)
          if (sim > maxSim) maxSim = sim
        }

        const mmrScore = 0.8 * cand.baseScore - 0.2 * (maxSim * 100)
        if (mmrScore >= 5) {
          selectedSongs.push(cand.song)
          selectedDescriptors.push(cand.song)
          artistCounts.set(cand.artist, artCount + 1)
          if (cand.album) albumCounts.set(cand.album, albCount + 1)

          const catCount = selectedDescriptors.filter((s) => (s as any).category === cat).length
          if (catCount >= targetCount) break
        }
      }
    }

    // Fill remaining up to 24 with top remaining candidates
    if (selectedDescriptors.length < PAST_PLAYS_TARGET) {
      const remaining = validCandidates
        .filter((c) => !selectedDescriptors.some((s) => getTrackIdentifier(s) === c.id))
        .sort((a, b) => b.baseScore - a.baseScore)

      for (const cand of remaining) {
        if (selectedDescriptors.length >= PAST_PLAYS_TARGET) break
        const artCount = artistCounts.get(cand.artist) ?? 0
        if (artCount >= 4) continue // relaxed constraint for filler
        selectedSongs.push(cand.song)
        selectedDescriptors.push(cand.song)
        artistCounts.set(cand.artist, artCount + 1)
      }
    }

    // Interleave songs to ensure no consecutive same artist
    const finalOrderedSongs: Array<Record<string, unknown>> = []
    const pool = [...selectedSongs]
    while (pool.length > 0) {
      const lastArtist = finalOrderedSongs.length > 0 ? normalizeArtist(finalOrderedSongs[finalOrderedSongs.length - 1].artist) : ''
      const idx = pool.findIndex((s) => normalizeArtist(s.artist) !== lastArtist)
      if (idx !== -1) {
        finalOrderedSongs.push(pool.splice(idx, 1)[0])
      } else {
        finalOrderedSongs.push(pool.shift()!)
      }
    }

    const finalSongs = finalOrderedSongs.slice(0, PAST_PLAYS_TARGET)

    const generationDurationMs = Date.now() - startTime
    const diagnostics = {
      name: 'AutumnSongMixes',
      tasteProfileStage: tasteProfile.stage,
      totalCandidates: allCandidates.length,
      deduplicatedCandidates: validCandidates.length,
      excludedCount: notInterestedSet.size,
      finalSelectedCount: finalSongs.length,
      uniqueArtistsCount: artistCounts.size,
      uniqueAlbumsCount: albumCounts.size,
      cacheHit: false,
      generationDurationMs
    }

    const snapshot = {
      userId: new ObjectId(userId),
      dateKey,
      generatedAt: new Date(),
      version: 'ahre-song-mixes-v1',
      songs: finalSongs,
      diagnostics
    }

    await snapshotCollection.updateOne(
      { userId: new ObjectId(userId), dateKey },
      { $set: snapshot },
      { upsert: true }
    )

    return {
      dateKey,
      generatedAt: snapshot.generatedAt.toISOString(),
      version: snapshot.version,
      songs: snapshot.songs,
      diagnostics
    }
  }

  /**
   * Centralized ACAQE Queue Generation Endpoint for UpNext Queue
   */
  async generateUpNextQueue(
    userId: string,
    seedSong: Record<string, unknown>,
    source = 'intelligent_adaptive',
    collection: Array<Record<string, unknown>> = [],
    selectedIndex = -1,
    events: RecommendationEvent[] = [],
    history: Array<Record<string, unknown>> = [],
    likedSongs: Array<Record<string, unknown>> = [],
    targetCount = 50
  ) {
    if (!ObjectId.isValid(userId)) throw new Error('Invalid user ID')

    const seedId = getTrackIdentifier(seedSong)
    const seedDescriptor = getTrackDescriptor(seedSong, seedId)

    const isCollectionMode = ['album', 'playlist', 'liked_music', 'saved_library_collection'].includes(source) || collection.length > 1

    if (isCollectionMode && collection.length > 0) {
      const idx = selectedIndex in collection ? selectedIndex : collection.findIndex((s) => getTrackIdentifier(s) === seedId)
      if (idx === -1) {
        return {
          mode: 'collection',
          songs: [seedDescriptor, ...collection.map((s) => getTrackDescriptor(s))]
        }
      }

      const selectedOcc = getTrackDescriptor(collection[idx])
      const reordered = [
        selectedOcc,
        ...collection.slice(0, idx).map((s) => getTrackDescriptor(s)),
        ...collection.slice(idx + 1).map((s) => getTrackDescriptor(s))
      ]

      return {
        mode: 'collection',
        songs: reordered
      }
    }

    // Intelligent Adaptive Mode (50 songs total: seed track at index 0 + 49 recommended)
    const snapshotResult = await this.getSongMixesSnapshot(userId, events, history, likedSongs, true)
    const seedLang = ((seedDescriptor as any).language as string)?.toLowerCase().trim()
    const recommendedSongs = (snapshotResult.songs ?? []).filter((s) => {
      if (getTrackIdentifier(s) === seedId) return false
      if (seedLang) {
        const sLang = ((s as any).language as string)?.toLowerCase().trim()
        if (sLang && sLang !== seedLang) return false
      }
      return true
    })
    const finalQueue = [seedDescriptor, ...recommendedSongs].slice(0, targetCount)

    return {
      mode: 'intelligent_adaptive',
      requestId: `req-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      seedSongId: seedId,
      source,
      version: 'acaqe-v1',
      generatedAt: new Date().toISOString(),
      songs: finalQueue,
      diagnostics: {
        name: 'AutumnQueueEngine',
        seedSongId: seedId,
        playbackSource: source,
        queueMode: 'intelligent_adaptive',
        finalActualQueueSize: finalQueue.length,
        generationDurationMs: snapshotResult.diagnostics?.generationDurationMs ?? 0
      }
    }
  }
}
