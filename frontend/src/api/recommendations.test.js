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
    version: 'acaqe-v1',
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
    audio: `https://audio.example/${index}.mp3`
  }))
]

test('UP NEXT posts only the documented seed, source, and target count through the supplied client', async () => {
  let request
  const apiClient = {
    post: async (...args) => {
      request = args
      return { status: 200, data: makeResponse(makeSongs()) }
    }
  }
  const controller = new AbortController()

  const result = await requestUpNextQueue(seed, 'quick_picks', { apiClient, signal: controller.signal })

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
    targetCount: 50
  })
  assert.equal(request[2].signal, controller.signal)
  assert.equal(result.complete, true)
  assert.equal(result.songs.length, 50)
  assert.equal(result.songs[0].id, seed.id)
})

test('UP NEXT keeps cached seed artwork when the response omits it and marks incomplete queues', async () => {
  const apiClient = {
    post: async () => ({
      status: 200,
      data: makeResponse([
        { id: seed.id, title: seed.title, artist: seed.artist, image: '', audio: '' },
        { id: 'song-1', title: 'One', artist: 'Artist', audio: 'https://audio.example/one.mp3' },
        { id: 'song-1', title: 'Duplicate', artist: 'Artist', audio: 'https://audio.example/duplicate.mp3' }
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
