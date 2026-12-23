import test from 'node:test'
import assert from 'node:assert/strict'
import { requestUpNextQueue } from './recommendations.js'

const seed = {
  id: 'seed-1',
  title: 'Seed',
  artist: 'Artist',
  image: 'https://image.example/seed.jpg',
  audio: 'https://audio.example/seed.mp3'
}

const makeResponse = (songs, overrides = {}) => ({
  success: true,
  data: {
    mode: 'intelligent_adaptive',
    seedSongId: seed.id,
    source: 'quick_picks',
    requestId: 'server-request-1',
    version: 'acaqe-v2',
    diagnostics: { seedLanguage: 'english' },
    songs,
    ...overrides
  }
})

const makeSongs = (count = 50) => [
  seed,
  ...Array.from({ length: count - 1 }, (_, index) => ({
    id: `song-${index}`,
    title: `Song ${index}`,
    artist: `Artist ${index}`,
    language: 'english',
    audio: `https://audio.example/${index}.mp3`
  }))
]

test('UP NEXT posts only the documented seed, source, and target count through the supplied client', async () => {
  let request
  const events = [{ eventId: 'event-1', type: 'track_started', trackId: seed.id }]
  const history = [{ id: 'history-1', title: 'History', artist: 'Artist' }]
  const likedSongs = [{ id: 'liked-1', title: 'Liked', artist: 'Artist' }]
  const apiClient = {
    post: async (...args) => {
      request = args
      return { status: 200, data: makeResponse(makeSongs()) }
    }
  }
  const controller = new AbortController()

  const result = await requestUpNextQueue(seed, 'quick_picks', {
    apiClient,
    signal: controller.signal,
    events,
    history,
    likedSongs
  })

  assert.equal(request[0], '/recommendations/up-next')
  assert.deepEqual(request[1], {
    seedSong: {
      id: seed.id,
      title: seed.title,
      artist: seed.artist,
      image: seed.image,
      audio: seed.audio
    },
    source: 'quick_picks',
    targetCount: 50,
    events,
    history,
    likedSongs
  })
  assert.equal(request[2].signal, controller.signal)
  assert.equal(result.complete, true)
  assert.equal(result.songs.length, 50)
  assert.equal(result.songs[0].id, seed.id)
  assert.equal(result.seedLanguage, 'english')
})

test('UP NEXT bounds context arrays to the backend request limits', async () => {
  let requestBody
  const apiClient = {
    post: async (_url, body) => {
      requestBody = body
      return { status: 200, data: makeResponse(makeSongs()) }
    }
  }
  const context = {
    events: Array.from({ length: 60 }, (_, index) => ({ eventId: `event-${index}` })),
    history: Array.from({ length: 220 }, (_, index) => ({ id: `history-${index}` })),
    likedSongs: Array.from({ length: 220 }, (_, index) => ({ id: `liked-${index}` }))
  }

  await requestUpNextQueue(seed, 'quick_picks', { apiClient, ...context })

  assert.equal(requestBody.events.length, 50)
  assert.equal(requestBody.history.length, 200)
  assert.equal(requestBody.likedSongs.length, 200)
})

test('UP NEXT keeps cached seed artwork when the response omits it and marks incomplete queues', async () => {
  const apiClient = {
    post: async () => ({
      status: 200,
      data: makeResponse([
        { id: seed.id, title: seed.title, artist: seed.artist, image: '', audio: '' },
        { id: 'song-1', title: 'One', artist: 'Artist', language: 'english', audio: 'https://audio.example/one.mp3' },
        { id: 'song-1', title: 'Duplicate', artist: 'Artist', language: 'english', audio: 'https://audio.example/duplicate.mp3' }
      ])
    })
  }

  const result = await requestUpNextQueue(seed, 'quick_picks', { apiClient })

  assert.equal(result.songs[0].image, seed.image)
  assert.equal(result.songs[0].audio, seed.audio)
  assert.deepEqual(result.songs.map((song) => song.id), [seed.id, 'song-1'])
  assert.equal(result.rejectedSongCount, 1)
  assert.equal(result.complete, false)
})

test('UP NEXT rejects mismatched seed responses and undocumented source values', async () => {
  const mismatchedSeedClient = {
    post: async () => ({
      status: 200,
      data: makeResponse(makeSongs(), { seedSongId: 'another-song' })
    })
  }
  const missingSourceClient = {
    post: async () => ({
      status: 200,
      data: makeResponse(makeSongs(), { source: undefined })
    })
  }

  await assert.rejects(requestUpNextQueue(seed, 'quick_picks', { apiClient: mismatchedSeedClient }), /seed does not match/)
  await assert.rejects(requestUpNextQueue(seed, 'quick_picks', { apiClient: missingSourceClient }), /source does not match/)
  await assert.rejects(requestUpNextQueue(seed, 'listen_again', { apiClient: mismatchedSeedClient }), /Unsupported UP NEXT playback source/)
})

test('UP NEXT preserves backend order while rejecting unknown and cross-language recommendations', async () => {
  const apiClient = {
    post: async () => ({
      status: 200,
      data: makeResponse([
        { ...seed, language: 'english' },
        { id: 'english-1', title: 'English One', artist: 'Artist', language: 'ENGLISH', audio: 'https://audio.example/one.mp3' },
        { id: 'wrong-language', title: 'Hindi Track', artist: 'Artist', language: 'hindi', audio: 'https://audio.example/wrong.mp3' },
        { id: 'unknown-language', title: 'Unknown Track', artist: 'Artist', language: 'unknown', audio: 'https://audio.example/unknown.mp3' },
        { id: 'english-2', title: 'English Two', artist: 'Artist', language: 'english', audio: 'https://audio.example/two.mp3' }
      ])
    })
  }

  const result = await requestUpNextQueue(seed, 'quick_picks', { apiClient })

  assert.deepEqual(result.songs.map((song) => song.id), [seed.id, 'english-1', 'english-2'])
  assert.deepEqual(result.songs.slice(1).map((song) => song.language), ['english', 'english'])
  assert.equal(result.rejectedSongCount, 2)
  assert.equal(result.complete, false)
})

test('UP NEXT retains only the seed when no backend language can be verified', async () => {
  const apiClient = {
    post: async () => ({
      status: 200,
      data: makeResponse(makeSongs(), { diagnostics: { seedLanguage: 'unknown' } })
    })
  }

  const result = await requestUpNextQueue(seed, 'quick_picks', { apiClient })

  assert.deepEqual(result.songs.map((song) => song.id), [seed.id])
  assert.equal(result.seedLanguage, null)
  assert.equal(result.complete, false)
})

test('UP NEXT rejects contradictory seed-language metadata', async () => {
  const apiClient = {
    post: async () => ({
      status: 200,
      data: makeResponse(makeSongs(), {
        songs: [{ ...seed, language: 'hindi' }, ...makeSongs().slice(1)],
        diagnostics: { seedLanguage: 'english' }
      })
    })
  }

  await assert.rejects(
    requestUpNextQueue(seed, 'quick_picks', { apiClient }),
    /contradictory seed language metadata/
  )
})

test('UP NEXT uses verified seed language when diagnostics language is unknown', async () => {
  const apiClient = {
    post: async () => ({
      status: 200,
      data: makeResponse([
        { ...seed, language: 'english' },
        { ...makeSongs(2)[1], language: 'english' }
      ], { diagnostics: { seedLanguage: 'unknown' } })
    })
  }

  const result = await requestUpNextQueue(seed, 'quick_picks', { apiClient })

  assert.equal(result.seedLanguage, 'english')
  assert.deepEqual(result.songs.map((song) => song.id), [seed.id, 'song-0'])
})

test('UP NEXT rejects backend language that conflicts with the selected seed', async () => {
  const apiClient = {
    post: async () => ({
      status: 200,
      data: makeResponse([
        { ...seed, language: 'hindi' },
        { ...makeSongs(2)[1], language: 'hindi' }
      ], { diagnostics: { seedLanguage: 'hindi' } })
    })
  }

  await assert.rejects(
    requestUpNextQueue({ ...seed, language: 'english' }, 'quick_picks', { apiClient }),
    /seed language does not match/
  )
})
