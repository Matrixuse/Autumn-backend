export const fetchCompletePlaylistWithClient = async (
  apiClient,
  id,
  { signal, pageSize = 1000 } = {}
) => {
  if (!apiClient || typeof apiClient.get !== 'function') {
    throw new Error('Complete playlist loading requires the configured API client.')
  }
  if (!String(id || '').trim()) {
    throw new Error('Complete playlist loading requires a playlist ID.')
  }
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new Error('Playlist pageSize must be a positive integer.')
  }

  const songs = []
  let playlist
  let page = 0
  let previousPageSignature = ''

  while (true) {
    const response = await apiClient.get('/playlists', {
      params: { id: String(id), page, limit: pageSize },
      signal
    })
    const data = response.data?.data
    const pageSongs = Array.isArray(data?.songs) ? data.songs : []
    if (!playlist) playlist = data || null
    if (!pageSongs.length) break

    const signature = pageSongs.map((song) => String(song?.id || '')).join('|')
    if (page > 0 && signature === previousPageSignature) {
      throw new Error(`Playlist pagination repeated page ${page}; the complete collection could not be verified.`)
    }
    previousPageSignature = signature
    songs.push(...pageSongs)

    const expectedCount = Number(playlist?.songCount)
    if (Number.isFinite(expectedCount) && expectedCount > 0 && songs.length >= expectedCount) break
    if (pageSongs.length < pageSize) break
    page += 1
  }

  const expectedCount = Number(playlist?.songCount)
  if (Number.isFinite(expectedCount) && expectedCount > songs.length) {
    throw new Error(`Playlist pagination returned ${songs.length} of ${expectedCount} tracks.`)
  }

  return { ...playlist, songs }
}
