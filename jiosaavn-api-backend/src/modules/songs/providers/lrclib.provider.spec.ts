import { describe, expect, it, vi } from 'vitest'
import { LrclibProvider } from './lrclib.provider.js'

type ProviderFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

const recording = {
  title: 'Autumn Light',
  artist: 'Original Artist',
  album: 'First Album',
  duration: 208,
  language: 'English'
}

const searchRecord = (overrides: Record<string, unknown> = {}) => ({
  id: 17,
  trackName: 'Autumn Light',
  artistName: 'Original Artist',
  albumName: 'First Album',
  duration: 208,
  instrumental: false,
  hasWordSync: false,
  hasPlainLyrics: true,
  hasSyncedLyrics: true,
  ...overrides
})

const jsonResponse = (value: unknown, status = 200, headers?: HeadersInit) => new Response(JSON.stringify(value), {
  status,
  headers: { 'Content-Type': 'application/json', ...headers }
})

describe('LrclibProvider', () => {
  it('scores all metadata candidates before retrieving only the best compatible recording', async () => {
    const fetcher = vi.fn<ProviderFetch>()
      .mockResolvedValueOnce(jsonResponse([
        searchRecord({ id: 1, trackName: 'Autumn Light Remix', duration: 230 }),
        searchRecord({ id: 2, albumName: 'Compilation', duration: 209 }),
        searchRecord({ id: 3, duration: 208 })
      ]))
      .mockResolvedValueOnce(jsonResponse({
        id: 3,
        trackName: 'Autumn Light',
        artistName: 'Original Artist',
        albumName: 'First Album',
        duration: 208,
        plainLyrics: 'Fixture first line\nFixture second line',
        syncedLyrics: '[00:01.25]Fixture first line\n[00:02.50]Fixture second line',
        hasWordSync: false
      }))
    const provider = new LrclibProvider({ fetcher, minimumIntervalMs: 0 })

    const result = await provider.getLyrics(recording)

    expect(result).toEqual({
      lyrics: 'Fixture first line\nFixture second line',
      syncedLyrics: [
        { timeMs: 1250, text: 'Fixture first line' },
        { timeMs: 2500, text: 'Fixture second line' }
      ],
      lyricsType: 'synchronized',
      status: 'available'
    })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(String(fetcher.mock.calls[0][0])).toContain('/api/v2/search?track_name=Autumn+Light&artist_name=Original+Artist&album_name=First+Album')
    expect(String(fetcher.mock.calls[1][0])).toBe('https://lrclib.net/api/get/3')
  })

  it('uses complete static lyrics when valid synchronized lines are absent', async () => {
    const fetcher = vi.fn<ProviderFetch>()
      .mockResolvedValueOnce(jsonResponse([searchRecord()]))
      .mockResolvedValueOnce(jsonResponse({
        id: 17,
        trackName: 'Autumn Light',
        artistName: 'Original Artist',
        albumName: 'First Album',
        duration: 208,
        plainLyrics: 'Complete original fixture lyrics',
        syncedLyrics: null,
        hasWordSync: false
      }))
    const provider = new LrclibProvider({ fetcher, minimumIntervalMs: 0 })

    await expect(provider.getLyrics(recording)).resolves.toMatchObject({
      lyrics: 'Complete original fixture lyrics',
      lyricsType: 'static',
      syncedLyrics: []
    })
  })

  it('deduplicates in-flight lookup and caches resolved fixture results', async () => {
    let resolveSearch: ((response: Response) => void) | undefined
    const fetcher = vi.fn<ProviderFetch>()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSearch = resolve }))
      .mockResolvedValueOnce(jsonResponse({
        id: 17,
        trackName: 'Autumn Light',
        artistName: 'Original Artist',
        albumName: 'First Album',
        duration: 208,
        plainLyrics: 'Fixture text',
        hasWordSync: false
      }))
    const provider = new LrclibProvider({ fetcher, minimumIntervalMs: 0, cacheTtlMs: 60_000 })

    const first = provider.getLyrics(recording)
    const second = provider.getLyrics(recording)
    await vi.waitFor(() => expect(resolveSearch).toBeTypeOf('function'))
    resolveSearch?.(jsonResponse([searchRecord()]))
    await expect(first).resolves.toEqual(await second)
    await provider.getLyrics(recording)

    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('returns no lyrics for incorrect recordings and propagates provider errors', async () => {
    const wrongRecordingFetch = vi.fn<ProviderFetch>().mockResolvedValueOnce(jsonResponse([
      searchRecord({ trackName: 'Autumn Light Cover', duration: 208 })
    ]))
    const provider = new LrclibProvider({ fetcher: wrongRecordingFetch, minimumIntervalMs: 0 })
    await expect(provider.getLyrics(recording)).resolves.toMatchObject({ lyricsType: 'none', lyrics: '' })
    expect(wrongRecordingFetch).toHaveBeenCalledTimes(1)

    const failedFetcher = vi.fn<ProviderFetch>().mockResolvedValueOnce(jsonResponse({}, 500))
    const failedProvider = new LrclibProvider({ fetcher: failedFetcher, minimumIntervalMs: 0 })
    await expect(failedProvider.getLyrics({ ...recording, title: 'Different fixture' })).rejects.toMatchObject({ name: 'ProviderError' })
  })

  it('honors provider rate-limit responses and retries after the specified delay', async () => {
    const fetcher = vi.fn<ProviderFetch>()
      .mockResolvedValueOnce(jsonResponse({}, 429, { 'Retry-After': '0' }))
      .mockResolvedValueOnce(jsonResponse([]))
    const provider = new LrclibProvider({ fetcher, minimumIntervalMs: 0 })

    await expect(provider.getLyrics(recording)).resolves.toMatchObject({ lyricsType: 'none' })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
})