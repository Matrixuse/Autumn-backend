import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import axiosInstance from '../api/axiosInstance'
import MoodChips from '../components/sections/MoodChips'
import QuickPicks from '../components/sections/QuickPicks'
import Moods from '../components/sections/Moods'
import PopularArtists from '../components/sections/PopularArtists'
import MixForYou from '../components/sections/MixForYou'
import { getMoodQuickPicksSongs } from '../api/songs'
import { searchPlaylists } from '../api/playlists'
import { getBestImageUrl } from '../utils/mediaQuality'

const moodMap = {
  Relax: 'relaxing',
  Romance: 'romantic',
  'Feel good': 'happy',
  Party: 'party',
  Energise: 'energetic',
  Sad: 'sad',
  Focus: 'focus',
  'Work out': 'workout',
  Sleep: 'sleep'
}

const moodBackgroundMap = {
  relax: '/mood_relax.jpg',
  romance: '/mood_romance.jpg',
  happy: '/mood_feelgood.webp',
  feelgood: '/mood_feelgood.webp',
  feel_good: '/mood_feelgood.webp',
  party: '/mood_party.jpg',
  energise: '/mood_energise.jpg',
  energize: '/mood_energise.jpg',
  sad: '/mood_sad.jpg',
  focus: '/mood_focus.jpg',
  workout: '/mood_workout.jpg',
  work_out: '/mood_workout.jpg',
  sleep: '/mood_sleep.jpg',
}

export const getMoodBackground = (moodName = '') => {
  const raw = String(moodName).trim().toLowerCase()
  const normalized = raw
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')

  if (normalized === 'feel_good' || normalized === 'feelgood') return moodBackgroundMap[normalized]
  if (normalized === 'work_out' || normalized === 'workout') return moodBackgroundMap[normalized]
  if (normalized === 'romantic') return moodBackgroundMap.romance
  if (normalized === 'energetic') return moodBackgroundMap.energise
  if (normalized === 'happy') return moodBackgroundMap.happy

  return moodBackgroundMap[normalized] || null
}

const normalizeArtist = (artist = {}) => ({
  id: artist.id || artist._id || artist.name,
  name: artist.name || artist.title || ' ',
  image: getBestImageUrl(artist.image || artist.images || artist.thumbnail),
})

const getMoodArtists = async (moodQuery, moodSongs = []) => {
  const queries = [`${moodQuery} artists`, `${moodQuery} singers`, `${moodQuery} music artists`]
  const responses = await Promise.all(queries.map(async (query) => {
    try {
      const response = await axiosInstance.get('/search/artists', {
        params: { query, page: 0, limit: 7 },
      })
      return response.data?.data?.results || []
    } catch {
      return []
    }
  }))

  const artists = new Map()
  responses.flat().forEach((artist) => {
    const normalized = normalizeArtist(artist)
    if (normalized.id && normalized.name !== ' ') artists.set(String(normalized.id), normalized)
  })

  moodSongs.forEach((song) => {
    const names = String(song?.artist || '').split(',').map((name) => name.trim()).filter(Boolean)
    names.forEach((name) => {
      if (artists.size >= 7) return
      const id = `mood-${name.toLowerCase()}`
      if (!artists.has(id)) artists.set(id, { id, name, image: song.image || null })
    })
  })

  return [...artists.values()].slice(0, 7)
}

const getMoodPlaylists = async (moodQuery) => {
  const queries = [`${moodQuery} songs playlist`, `${moodQuery} music playlist`, `${moodQuery} playlist`]
  const responses = await Promise.all(queries.map(async (query) => {
    try {
      return await searchPlaylists(query, 7)
    } catch {
      return []
    }
  }))

  const playlists = new Map()
  responses.flat().forEach((playlist) => {
    if (playlist?.image || playlist?.url) playlists.set(`${playlist.id}-${playlist.name}`, playlist)
  })

  return [...playlists.values()].slice(0, 7)
}

export default function MoodChipsPage() {
  const { moodName } = useParams()
  const decodedMood = decodeURIComponent(String(moodName || ''))
  const moodQuery = moodMap[decodedMood] || decodedMood || 'happy'
  const [songs, setSongs] = useState([])
  const [artists, setArtists] = useState([])
  const [playlists, setPlaylists] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const nextBackground = getMoodBackground(decodedMood)
  const [activeBackground, setActiveBackground] = useState(nextBackground)
  const [previousBackground, setPreviousBackground] = useState(null)

  useEffect(() => {
    if (nextBackground === activeBackground) return undefined

    setPreviousBackground(activeBackground)
    setActiveBackground(nextBackground)
    const timer = window.setTimeout(() => setPreviousBackground(null), 320)
    return () => window.clearTimeout(timer)
  }, [nextBackground, activeBackground])

  useEffect(() => {
    const controller = new AbortController()

    const loadMoodSongs = async () => {
      try {
        setLoading(true)
        setError('')

        const songResults = await getMoodQuickPicksSongs(moodQuery, 24)
        const [artistResults, playlistResults] = await Promise.all([
          getMoodArtists(moodQuery, songResults),
          getMoodPlaylists(moodQuery),
        ])

        if (!controller.signal.aborted) {
          setSongs(songResults)
          setArtists(artistResults)
          setPlaylists(playlistResults)
        }
      } catch {
        if (!controller.signal.aborted) {
          setSongs([])
          setError('Unable to load songs for this mood right now.')
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false)
        }
      }
    }

    loadMoodSongs()
    return () => controller.abort()
  }, [moodQuery])

  return (
    <div className="relative isolate min-h-screen space-y-8">
      <style>{`
        @keyframes mood-background-enter {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        .mood-background-enter {
          animation: mood-background-enter 300ms ease-out both;
        }
      `}</style>

      <div className="pointer-events-none absolute -left-4 -right-4 top-0 z-0 h-[450px] overflow-hidden sm:-left-4 sm:-right-4 lg:-left-20 lg:-right-20">
        <div className="absolute inset-0 bg-black" />
        {previousBackground && (
          <img
            key={`previous-${previousBackground}`}
            src={previousBackground}
            alt=""
            aria-hidden="true"
            draggable="false"
            className="absolute inset-0 h-full w-full object-cover object-center"
          />
        )}
        {activeBackground && (
          <img
            key={`active-${activeBackground}`}
            src={activeBackground}
            alt=""
            aria-hidden="true"
            draggable="false"
            className="absolute inset-0 h-full w-full object-cover object-center mood-background-enter"
          />
        )}
        {activeBackground && <div className="absolute inset-0 bg-black/20" />}
        {activeBackground && (
          <div
            className="absolute inset-0"
            style={{
              background: 'linear-gradient(to bottom, rgba(0,0,0,.05) 0%, rgba(0,0,0,.10) 25%, rgba(0,0,0,.25) 45%, rgba(0,0,0,.55) 65%, rgba(0,0,0,.88) 85%, #000 100%)',
            }}
          />
        )}
      </div>

      <div className="relative z-10">
        <MoodChips />
      </div>

      {loading ? (
        <p className="text-sm text-white/60">Finding {decodedMood.toLowerCase()} quick picks...</p>
      ) : songs.length ? (
        <>
          <QuickPicks songs={songs} limit={24} />
          <Moods songs={songs} title="Your mood" eyebrow={`Songs for ${decodedMood}`} limit={15} />
          {artists.length > 0 && <PopularArtists artists={artists} title="Related artists" eyebrow={`Artists for ${decodedMood}`} limit={7} />}
          {playlists.length > 0 && <MixForYou playlists={playlists} title="Mix for you" eyebrow={`Playlists for ${decodedMood}`} limit={7} />}
        </>
      ) : (
        <p className="text-sm text-white/60">No {decodedMood.toLowerCase()} songs are available right now.</p>
      )}
      <br />
      <br />
      <br />
      {error && <p className="text-sm text-red-400">{error}</p>}
    </div>
  )
}
