import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GetSongLyricsUseCase } from './get-song-lyrics.use-case.js'

const mocks = vi.hoisted(() => ({
  useFetch: vi.fn(),
  getSongs: vi.fn(),
  lrclibGetLyrics: vi.fn()
}))

vi.mock('#common/helpers', () => ({ useFetch: mocks.useFetch }))
vi.mock('#modules/songs/use-cases', () => ({
  GetSongByIdUseCase: class {
    execute(args: { songIds: string }) {
      return mocks.getSongs(args)
    }
  }
}))
vi.mock('#modules/songs/providers/lrclib.provider', () => ({
  LrclibProvider: class {
    getLyrics(recording: unknown) {
      return mocks.lrclibGetLyrics(recording)
    }
  }
}))

const makeSong = (overrides: Record<string, unknown> = {}) => ({
  id: 'song-1',
  lyricsId: 'lyrics-1',
  lyricsAvailability: 'available',
  hasLyrics: true,
  copyright: 'Provider attribution',
  name: 'Autumn Light',
  duration: 208,
  language: 'English',
  album: { name: 'First Album' },
  artists: { primary: [{ name: 'Original Artist' }], all: [{ name: 'Original Artist' }] },
  ...overrides
})

describe('GetSongLyricsUseCase', () => {
  let useCase: GetSongLyricsUseCase

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('AUTUMN_LYRICS_PROVIDER', 'jiosaavn')
    mocks.getSongs.mockResolvedValue([makeSong()])
    mocks.useFetch.mockResolvedValue({ data: { lyrics: 'First line<br/>Second &amp; final' }, ok: true })
    mocks.lrclibGetLyrics.mockResolvedValue({
      lyrics: 'Fixture first line',
      syncedLyrics: [{ timeMs: 1250, text: 'Fixture first line' }],
      lyricsType: 'synchronized',
      status: 'available'
    })
    useCase = new GetSongLyricsUseCase()
  })

  afterEach(() => vi.unstubAllEnvs())

  it('uses only the metadata lyrics ID and normalizes complete provider lyrics', async () => {
    const result = await useCase.execute(' song-1 ')

    expect(mocks.getSongs).toHaveBeenCalledWith({ songIds: 'song-1' })
    expect(mocks.useFetch).toHaveBeenCalledWith({
      endpoint: 'lyrics.getLyrics',
      params: { lyrics_id: 'lyrics-1' }
    })
    expect(result).toEqual({
      lyrics: 'First line\nSecond & final',
      hasLyrics: true,
      status: 'available',
      copyright: 'Provider attribution',
      lyricsType: 'static',
      syncedLyrics: []
    })
  })

  it('does not send a canonical song ID when lyrics_id is missing', async () => {
    mocks.getSongs.mockResolvedValue([makeSong({ id: 'Fy1Afntv', lyricsId: null })])

    const result = await useCase.execute('Fy1Afntv')

    expect(result).toMatchObject({ lyrics: '', hasLyrics: true, status: 'identifier_missing' })
    expect(mocks.useFetch).not.toHaveBeenCalled()
  })

  it('keeps live retrieval disabled unless a provider is explicitly enabled', async () => {
    vi.stubEnv('AUTUMN_LYRICS_PROVIDER', 'disabled')

    await expect(useCase.execute('song-1')).resolves.toMatchObject({
      lyrics: '',
      status: 'provider_disabled',
      lyricsType: 'none',
      syncedLyrics: []
    })
    expect(mocks.useFetch).not.toHaveBeenCalled()
  })

  it('passes canonical song metadata to LRCLIB and returns normalized synchronized data', async () => {
    vi.stubEnv('AUTUMN_LYRICS_PROVIDER', 'lrclib')

    await expect(useCase.execute('song-1')).resolves.toMatchObject({
      lyrics: 'Fixture first line',
      hasLyrics: true,
      status: 'available',
      lyricsType: 'synchronized',
      syncedLyrics: [{ timeMs: 1250, text: 'Fixture first line' }]
    })
    expect(mocks.lrclibGetLyrics).toHaveBeenCalledWith({
      title: 'Autumn Light',
      artist: 'Original Artist',
      album: 'First Album',
      duration: 208,
      language: 'English'
    })
    expect(mocks.useFetch).not.toHaveBeenCalled()
  })

  it('returns unknown when availability metadata and the lyrics ID are missing', async () => {
    mocks.getSongs.mockResolvedValue([makeSong({ lyricsId: null, lyricsAvailability: 'unknown', hasLyrics: false })])

    await expect(useCase.execute('song-1')).resolves.toMatchObject({
      lyrics: '',
      hasLyrics: false,
      status: 'unknown'
    })
    expect(mocks.useFetch).not.toHaveBeenCalled()
  })

  it('returns unavailable only for explicitly unavailable metadata without an ID', async () => {
    mocks.getSongs.mockResolvedValue([makeSong({ lyricsId: null, lyricsAvailability: 'unavailable', hasLyrics: false })])

    await expect(useCase.execute('song-1')).resolves.toMatchObject({
      lyrics: '',
      hasLyrics: false,
      status: 'unavailable'
    })
    expect(mocks.useFetch).not.toHaveBeenCalled()
  })

  it('does not treat a lyrics snippet as complete lyrics', async () => {
    mocks.useFetch.mockResolvedValue({ data: { lyrics_snippet: 'Short preview' }, ok: true })

    await expect(useCase.execute('song-1')).resolves.toMatchObject({
      lyrics: '',
      hasLyrics: false,
      status: 'partial'
    })
  })

  it('does not treat an empty provider response as confirmed unavailability', async () => {
    mocks.useFetch.mockResolvedValue({ data: {}, ok: true })

    await expect(useCase.execute('song-1')).resolves.toMatchObject({
      lyrics: '',
      hasLyrics: false,
      status: 'unknown'
    })
  })

  it('attempts retrieval when a lyrics ID exists but availability metadata is unknown', async () => {
    mocks.getSongs.mockResolvedValue([makeSong({ lyricsAvailability: 'unknown', hasLyrics: false })])

    const result = await useCase.execute('song-1')

    expect(result.status).toBe('available')
    expect(mocks.useFetch).toHaveBeenCalledWith({
      endpoint: 'lyrics.getLyrics',
      params: { lyrics_id: 'lyrics-1' }
    })
  })

  it('does not coerce unexpected provider values into lyrics', async () => {
    mocks.useFetch.mockResolvedValue({ data: { lyrics: { text: 'not a string' } }, ok: true })

    await expect(useCase.execute('song-1')).resolves.toMatchObject({ lyrics: '', status: 'unknown', lyricsType: 'none' })
  })

  it('rejects invalid IDs before fetching song metadata', async () => {
    await expect(useCase.execute('song-1,song-2')).rejects.toMatchObject({ status: 400 })
    expect(mocks.getSongs).not.toHaveBeenCalled()
  })

  it('keeps temporary provider failures distinct from unavailable lyrics', async () => {
    mocks.useFetch.mockRejectedValue(new Error('network reset'))

    await expect(useCase.execute('song-1')).rejects.toMatchObject({
      status: 502,
      message: 'lyrics provider request failed'
    })
  })

  it('reports provider access restrictions without treating them as unavailable', async () => {
    mocks.useFetch.mockRejectedValue(new Error('JioSaavn responded with 403'))

    await expect(useCase.execute('song-1')).rejects.toMatchObject({
      status: 502,
      message: 'lyrics provider access restricted'
    })
  })

  it('reports provider timeouts as gateway timeouts', async () => {
    const timeout = new Error('timeout')
    timeout.name = 'TimeoutError'
    mocks.useFetch.mockRejectedValue(timeout)

    await expect(useCase.execute('song-1')).rejects.toMatchObject({ status: 504 })
  })
})