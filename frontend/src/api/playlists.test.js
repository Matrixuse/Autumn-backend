import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchCompletePlaylistWithClient } from './playlistPagination.js'

test('complete playlist fetch follows pages and preserves duplicate song occurrences', async () => {
  const requests = []
  const pages = [
    { id: 'list-1', songCount: 4, songs: [{ id: 'a' }, { id: 'b' }] },
    { id: 'list-1', songCount: 4, songs: [{ id: 'b' }, { id: 'c' }] }
  ]
  const apiClient = {
    get: async (path, config) => {
      requests.push({ path, config })
      const page = Number(config.params.page)
      return { data: { data: pages[page] } }
    }
  }

  const playlist = await fetchCompletePlaylistWithClient(apiClient, 'list-1', { pageSize: 2 })

  assert.deepEqual(requests.map(({ config }) => config.params.page), [0, 1])
  assert.deepEqual(playlist.songs.map((song) => song.id), ['a', 'b', 'b', 'c'])
})

test('complete playlist fetch fails explicitly when pagination repeats', async () => {
  const apiClient = {
    get: async () => ({
      data: { data: { id: 'list-1', songCount: 4, songs: [{ id: 'a' }, { id: 'b' }] } }
    })
  }

  await assert.rejects(
    fetchCompletePlaylistWithClient(apiClient, 'list-1', { pageSize: 2 }),
    /pagination repeated page/
  )
})
