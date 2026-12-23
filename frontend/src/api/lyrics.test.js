import test from 'node:test'
import assert from 'node:assert/strict'
import {
  fetchSongLyrics,
  getActiveLyricIndex,
  scrollActiveLyricIntoView,
  shouldRequestLyrics
} from './lyrics.js'

const response = (data) => ({ data: { success: true, data } })

test('lyrics requests are deduplicated while a song request is pending', async () => {
  let resolveRequest
  let requestCount = 0
  const apiClient = {
    get: () => {
      requestCount += 1
      return new Promise((resolve) => { resolveRequest = resolve })
    }
  }

  const first = fetchSongLyrics('lyrics-dedupe-test', apiClient)
  const second = fetchSongLyrics('lyrics-dedupe-test', apiClient)
  resolveRequest(response({ lyrics: 'Example text', hasLyrics: true, status: 'available' }))

  assert.deepEqual(await first, await second)
  assert.equal(requestCount, 1)
})

test('only definitive lyric results are cached', async () => {
  let missingIdRequests = 0
  const missingIdClient = {
    get: async () => {
      missingIdRequests += 1
      return response({ lyrics: '', hasLyrics: true, status: 'identifier_missing', copyright: null })
    }
  }

  await fetchSongLyrics('lyrics-missing-id-test', missingIdClient)
  await fetchSongLyrics('lyrics-missing-id-test', missingIdClient)
  assert.equal(missingIdRequests, 2)

  let availableRequests = 0
  const availableClient = {
    get: async () => {
      availableRequests += 1
      return response({ lyrics: 'Example text', hasLyrics: true, status: 'available', copyright: null })
    }
  }

  await fetchSongLyrics('lyrics-available-cache-test', availableClient)
  await fetchSongLyrics('lyrics-available-cache-test', availableClient)
  assert.equal(availableRequests, 1)
})

test('network failures are not cached', async () => {
  let requestCount = 0
  const apiClient = {
    get: async () => {
      requestCount += 1
      if (requestCount === 1) throw new Error('temporary network failure')
      return response({ lyrics: '', hasLyrics: false, status: 'unknown', copyright: null })
    }
  }

  await assert.rejects(fetchSongLyrics('lyrics-retry-test', apiClient), /temporary network failure/)
  await fetchSongLyrics('lyrics-retry-test', apiClient)
  assert.equal(requestCount, 2)
})

test('malformed definitive status is not cached as available or unavailable', async () => {
  let requestCount = 0
  const apiClient = {
    get: async () => {
      requestCount += 1
      return response({ lyrics: '', hasLyrics: true, status: 'available', copyright: null })
    }
  }

  const first = await fetchSongLyrics('lyrics-malformed-status-test', apiClient)
  const second = await fetchSongLyrics('lyrics-malformed-status-test', apiClient)

  assert.equal(first.status, 'unknown')
  assert.equal(second.status, 'unknown')
  assert.equal(requestCount, 2)
})

test('active lyric line follows audio time across playback, pause, forward seek, and backward seek', () => {
  const lines = [
    { timeMs: 1000, text: 'First fixture line' },
    { timeMs: 2500, text: 'Second fixture line' },
    { timeMs: 4000, text: 'Third fixture line' }
  ]

  assert.equal(getActiveLyricIndex(lines, 0), -1)
  assert.equal(getActiveLyricIndex(lines, 1), 0)
  assert.equal(getActiveLyricIndex(lines, 2.4), 0)
  assert.equal(getActiveLyricIndex(lines, 2.5), 1)
  assert.equal(getActiveLyricIndex(lines, 2.5), 1)
  assert.equal(getActiveLyricIndex(lines, 4.1), 2)
  assert.equal(getActiveLyricIndex(lines, 1.2), 0)
})

test('active line scrolls into view and respects reduced-motion preference', () => {
  const calls = []
  const element = { scrollIntoView: (options) => calls.push(options) }

  scrollActiveLyricIntoView(element)
  scrollActiveLyricIntoView(element, true)
  scrollActiveLyricIntoView(null)

  assert.deepEqual(calls, [
    { behavior: 'smooth', block: 'center' },
    { behavior: 'auto', block: 'center' }
  ])
})

test('normalizes synchronized lines and supports complete static fallback', async () => {
  const client = {
    get: async () => response({
      lyrics: 'Fixture one\nFixture two',
      hasLyrics: true,
      status: 'available',
      lyricsType: 'synchronized',
      syncedLyrics: [{ timeMs: 1250, text: 'Fixture one' }]
    })
  }
  const synchronized = await fetchSongLyrics('lyrics-sync-contract-test', client)
  assert.equal(synchronized.lyricsType, 'synchronized')
  assert.deepEqual(synchronized.syncedLyrics, [{ timeMs: 1250, text: 'Fixture one' }])

  const staticClient = { get: async () => response({ lyrics: 'Complete fixture text', hasLyrics: true, status: 'available' }) }
  const staticLyrics = await fetchSongLyrics('lyrics-static-contract-test', staticClient)
  assert.equal(staticLyrics.lyricsType, 'static')
  assert.deepEqual(staticLyrics.syncedLyrics, [])
})

test('preserves the provider-disabled state without inventing lyric content', async () => {
  const client = {
    get: async () => response({
      lyrics: '',
      hasLyrics: true,
      status: 'provider_disabled',
      lyricsType: 'none',
      syncedLyrics: []
    })
  }
  const result = await fetchSongLyrics('lyrics-provider-disabled-test', client)

  assert.equal(result.status, 'provider_disabled')
  assert.equal(result.lyrics, '')
  assert.equal(result.lyricsType, 'none')
  assert.deepEqual(result.syncedLyrics, [])
})

test('rapid song switches keep independent results even when responses resolve out of order', async () => {
  const resolvers = new Map()
  const client = {
    get: (path) => new Promise((resolve) => resolvers.set(path, resolve))
  }
  const firstSong = fetchSongLyrics('lyrics-switch-one', client)
  const secondSong = fetchSongLyrics('lyrics-switch-two', client)
  const resultFor = (text) => response({ lyrics: text, hasLyrics: true, status: 'available', lyricsType: 'static' })

  resolvers.get('/songs/lyrics-switch-two/lyrics')(resultFor('Second fixture'))
  resolvers.get('/songs/lyrics-switch-one/lyrics')(resultFor('First fixture'))

  assert.equal((await secondSong).lyrics, 'Second fixture')
  assert.equal((await firstSong).lyrics, 'First fixture')
})

test('lyrics lookup does not trust upstream unavailable metadata to skip alternate providers', () => {
  assert.equal(shouldRequestLyrics({}), true)
  assert.equal(shouldRequestLyrics({ hasLyrics: true }), true)
  assert.equal(shouldRequestLyrics({ hasLyrics: false }), true)
  assert.equal(shouldRequestLyrics({ hasLyrics: false, lyricsAvailability: 'unknown' }), true)
  assert.equal(shouldRequestLyrics({ hasLyrics: false, lyricsAvailability: 'unavailable' }), true)
})