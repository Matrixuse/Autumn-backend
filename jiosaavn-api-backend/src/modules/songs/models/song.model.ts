import { DownloadLinkModel } from '#common/models'
import { ArtistMapAPIResponseModel, ArtistMapModel } from '#modules/artists/models/artist-map.model'
import { z } from 'zod'

export const SongAPIResponseModel = z.object({
  id: z.string(),
  title: z.string(),
  subtitle: z.string(),
  header_desc: z.string(),
  type: z.string(),
  perma_url: z.string(),
  image: z.string(),
  language: z.string(),
  year: z.string(),
  play_count: z.string(),
  explicit_content: z.string(),
  list_count: z.string(),
  list_type: z.string(),
  list: z.string(),
  more_info: z.object({
    music: z.string(),
    album_id: z.string(),
    album: z.string(),
    label: z.string(),
    origin: z.string(),
    is_dolby_content: z.boolean(),
    '320kbps': z.string(),
    encrypted_media_url: z.string(),
    encrypted_cache_url: z.string(),
    album_url: z.string(),
    duration: z.string(),
    rights: z.object({
      code: z.string(),
      cacheable: z.string(),
      delete_cached_object: z.string(),
      reason: z.string()
    }),
    cache_state: z.string(),
    has_lyrics: z.union([z.string(), z.boolean()]).nullable().optional(),
    lyrics_snippet: z.string().nullable().optional(),
    starred: z.string(),
    copyright_text: z.string(),
    artistMap: z.object({
      primary_artists: z.array(ArtistMapAPIResponseModel),
      featured_artists: z.array(ArtistMapAPIResponseModel),
      artists: z.array(ArtistMapAPIResponseModel)
    }),
    release_date: z.string(),
    label_url: z.string(),
    vcode: z.string(),
    vlink: z.string(),
    triller_available: z.boolean(),
    request_jiotune_flag: z.boolean(),
    webp: z.string(),
    lyrics_id: z.string().nullable().optional()
  })
})

export const SongModel = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  year: z.string().nullable(),
  releaseDate: z.string().nullable(),
  duration: z.number().nullable(),
  label: z.string().nullable(),
  explicitContent: z.boolean(),
  playCount: z.number().nullable(),
  language: z.string(),
  hasLyrics: z.boolean(),
  lyricsAvailability: z.enum(['available', 'unavailable', 'unknown']),
  lyricsId: z.string().nullable(),
  url: z.string(),
  copyright: z.string().nullable(),
  album: z.object({
    id: z.string().nullable(),
    name: z.string().nullable(),
    url: z.string().nullable()
  }),
  artists: z.object({
    primary: z.array(ArtistMapModel),
    featured: z.array(ArtistMapModel),
    all: z.array(ArtistMapModel)
  }),
  image: z.array(DownloadLinkModel),
  downloadUrl: z.array(DownloadLinkModel)
})

export const SongLyricsResponseModel = z.object({
  lyrics: z.string(),
  hasLyrics: z.boolean(),
  status: z.enum(['available', 'unavailable', 'identifier_missing', 'partial', 'unknown', 'provider_disabled']),
  copyright: z.string().nullable(),
  lyricsType: z.enum(['synchronized', 'static', 'none']),
  syncedLyrics: z.array(z.object({
    timeMs: z.number().int().nonnegative(),
    text: z.string()
  }))
})
