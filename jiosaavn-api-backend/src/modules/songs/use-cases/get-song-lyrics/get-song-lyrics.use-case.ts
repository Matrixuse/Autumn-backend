import process from 'node:process'
import { Endpoints } from '#common/constants'
import { useFetch } from '#common/helpers'
import { normalizeLyricsText } from '#modules/songs/helpers'
import { LrclibProvider } from '#modules/songs/providers/lrclib.provider'
import { GetSongByIdUseCase } from '#modules/songs/use-cases'
import { HTTPException } from 'hono/http-exception'

const lrclibProvider = new LrclibProvider()

const emptyLyrics = (song: { hasLyrics?: unknown; copyright?: unknown }, status: 'unavailable' | 'unknown' | 'provider_disabled' = 'unknown') => ({
  lyrics: '',
  hasLyrics: status === 'provider_disabled' ? Boolean(song.hasLyrics) : false,
  status,
  copyright: typeof song.copyright === 'string' ? song.copyright : null,
  lyricsType: 'none' as const,
  syncedLyrics: []
})

export class GetSongLyricsUseCase {
  private readonly getSongByIdUseCase: GetSongByIdUseCase

  constructor() {
    this.getSongByIdUseCase = new GetSongByIdUseCase()
  }

  async execute(songId: string) {
    const normalizedSongId = typeof songId === 'string' ? songId.trim() : ''
    if (!normalizedSongId || normalizedSongId.length > 128 || normalizedSongId.includes(',')) {
      throw new HTTPException(400, { message: 'invalid song ID' })
    }

    const songs = await this.getSongByIdUseCase.execute({ songIds: normalizedSongId })
    const song = songs[0]
    if (!song) throw new HTTPException(404, { message: 'song not found' })

    const configuredProvider = (process.env.AUTUMN_LYRICS_PROVIDER || 'disabled').trim().toLowerCase()
    if (!['lrclib', 'jiosaavn'].includes(configuredProvider)) return emptyLyrics(song, 'provider_disabled')

    if (configuredProvider === 'lrclib') {
      try {
        const result = await lrclibProvider.getLyrics({
          title: song.name,
          artist: song.artists.primary.map((artist: { name: string }) => artist.name).join(', ') || song.artists.all.map((artist: { name: string }) => artist.name).join(', '),
          album: song.album.name,
          duration: song.duration,
          language: song.language
        })
        if (result.status !== 'available') {
          return emptyLyrics(song, song.lyricsAvailability === 'unavailable' ? 'unavailable' : 'unknown')
        }
        return {
          lyrics: result.lyrics,
          hasLyrics: true,
          status: 'available' as const,
          copyright: song.copyright || null,
          lyricsType: result.lyricsType,
          syncedLyrics: result.syncedLyrics
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'TimeoutError') {
          throw new HTTPException(504, { message: 'lyrics provider timed out' })
        }
        if (error instanceof Error && error.name === 'RateLimitError') {
          throw new HTTPException(503, { message: 'lyrics provider rate limited the request' })
        }
        throw new HTTPException(502, { message: 'lyrics provider request failed' })
      }
    }

    const lyricsId = typeof song.lyricsId === 'string' ? song.lyricsId.trim() : ''
    const metadataStatus = song.lyricsAvailability || (song.hasLyrics ? 'available' : 'unknown')
    if (!lyricsId) {
      if (metadataStatus === 'unavailable') return emptyLyrics(song, 'unavailable')

      const status = metadataStatus === 'available' ? 'identifier_missing' : 'unknown'
      return {
        lyrics: '',
        hasLyrics: metadataStatus === 'available',
        status,
        copyright: song.copyright || null,
        lyricsType: 'none' as const,
        syncedLyrics: []
      }
    }

    let data: Record<string, unknown>
    try {
      ({ data } = await useFetch<Record<string, unknown>>({
        endpoint: Endpoints.songs.lyrics,
        params: { lyrics_id: lyricsId }
      }))
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      const providerStatus = Number(message.match(/responded with (\d+)/)?.[1])
      if (providerStatus === 401 || providerStatus === 403) {
        throw new HTTPException(502, { message: 'lyrics provider access restricted' })
      }
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new HTTPException(504, { message: 'lyrics provider timed out' })
      }
      throw new HTTPException(502, { message: 'lyrics provider request failed' })
    }

    const lyrics = normalizeLyricsText(data?.lyrics)
    if (lyrics) {
      return {
        lyrics,
        hasLyrics: true,
        status: 'available' as const,
        copyright: song.copyright || null,
        lyricsType: 'static' as const,
        syncedLyrics: []
      }
    }

    const snippet = normalizeLyricsText(data?.lyrics_snippet)
    if (snippet) return { ...emptyLyrics(song), status: 'partial' as const }
    if (metadataStatus === 'unavailable') return emptyLyrics(song, 'unavailable')

    return emptyLyrics(song)
  }
}
