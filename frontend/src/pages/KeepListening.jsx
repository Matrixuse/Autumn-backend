import { useEffect, useState } from 'react'
import { ListMusic, Play } from 'lucide-react'
import { usePlayer } from '../context/PlayerContext'
import { useUpNextQueue } from '../hooks/useUpNextQueue'
import { useLyrics } from '../hooks/useLyrics'
import { getBestImageUrl, getBestAudioUrl } from '../utils/mediaQuality'
import { formatTime } from '../utils/formatTime'
import { isLikelyHollywoodSong, searchSongs } from '../api/songs'
import { searchPlaylists } from '../api/playlists'
import Loader from '../components/common/Loader'
import SongActionsMenu from '../components/common/SongActionsMenu'
import ArtistCard from '../components/cards/ArtistCard'
import Albums from '../components/sections/Albums'
import NowPlayingOverlay from '../components/common/NowPlayingOverlay'
import SortableQueueList from '../components/player/SortableQueueList'
import LyricsDisplay from '../components/player/LyricsDisplay'
import useRelatedTrackDetails from '../hooks/useRelatedTrackDetails'
import PlaylistCover from '../components/common/PlaylistCover'

const tabs = ['UP NEXT', 'LYRICS', 'RELATED']

const normalizeSong = (song = {}) => ({
  ...song,
  id: song.id || song._id || `${song.name || song.title || 'song'}-${Math.random().toString(36).slice(2, 8)}`,
  title: song.name || song.title || 'Unknown Track',
  artist: Array.isArray(song.artists?.all)
    ? song.artists.all.map((artist) => artist?.name || artist?.title).filter(Boolean).join(', ')
    : song.artist || song.subtitle || ' ',
  image: getBestImageUrl(song.image || song.cover || song.artwork || song.thumbnail || []) || null,
  audio: getBestAudioUrl(song.downloadUrl || song.audio) || null,
  duration: Number(song.duration || song.more_info?.duration || 0) || 0,
  language: song.language || song.lang || song.more_info?.language || 'unknown',
})

const normalizeText = (value = '') => String(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const artistParts = (value = '') => normalizeText(value).split(' ').filter((part) => part.length > 2)
const getTrackTitle = (track = {}) => track.title || track.name || ''
const getTrackArtist = (track = {}) => (
  track.artist
  || (Array.isArray(track.artists?.all) ? track.artists.all.map((artist) => artist?.name || artist?.title).filter(Boolean).join(', ') : '')
  || (Array.isArray(track.artists?.primary) ? track.artists.primary.map((artist) => artist?.name || artist?.title).filter(Boolean).join(', ') : '')
  || track.subtitle
  || ''
)

const rankRelatedSongs = (songs, currentTrack, isHollywood) => {
  const currentTitle = normalizeText(getTrackTitle(currentTrack))
  const currentArtist = normalizeText(getTrackArtist(currentTrack))
  const currentArtistParts = artistParts(getTrackArtist(currentTrack))
  const ranked = songs
    .map((song) => {
      const title = normalizeText(song.title)
      const artist = normalizeText(song.artist)
      const sameTitle = title === currentTitle || title.includes(currentTitle) || currentTitle.includes(title)
      const sharesArtist = currentArtistParts.some((part) => artist.includes(part)) || artist.includes(currentArtist)
      if (sameTitle && !sharesArtist) return null

      let score = 0
      if (sharesArtist) score += 100
      if (sameTitle) score += 30
      if (isLikelyHollywoodSong(song) === isHollywood) score += 20
      if (title.includes(currentTitle) || currentTitle.includes(title)) score += 10
      return { song, score }
    })
    .filter(Boolean)
    .sort((first, second) => second.score - first.score)

  const seenTitles = new Set()
  const seenIds = new Set([String(currentTrack.id)])
  return ranked.filter(({ song }) => {
    const titleKey = normalizeText(song.title)
    const idKey = String(song.id)
    if (seenIds.has(idKey) || seenTitles.has(titleKey)) return false
    seenIds.add(idKey)
    seenTitles.add(titleKey)
    return true
  }).map(({ song }) => song)
}

export default function KeepListening() {
  const { currentTrack, listenHistory, isPlaying, progress, isQueueLoading, isAutoplayEnabled, setIsAutoplayEnabled, playTrack, togglePlay } = usePlayer()
  const { queue, currentIndex, playQueuedTrack, reorderQueue } = useUpNextQueue()
  const [activeTab, setActiveTab] = useState('UP NEXT')
  const [relatedSongs, setRelatedSongs] = useState([])
  const [relatedLoading, setRelatedLoading] = useState(false)
  const [relatedPlaylists, setRelatedPlaylists] = useState([])
  const {
    artists: relatedArtists,
    albums: relatedAlbums,
    artistsLoading,
    albumsLoading
  } = useRelatedTrackDetails(currentTrack)
  const {
    lyrics,
    lyricsType,
    syncedLyrics,
    copyright: lyricsCopyright,
    status: lyricsStatus,
    loading: lyricsLoading
  } = useLyrics(currentTrack, activeTab === 'LYRICS')

  useEffect(() => {
    if (!currentTrack?.id) {
      setRelatedPlaylists([])
      setRelatedLoading(false)
      return undefined
    }

    const controller = new AbortController()
    const loadTrackData = async () => {
      setRelatedLoading(true)
      try {
        const trackTitle = getTrackTitle(currentTrack)
        const trackArtist = getTrackArtist(currentTrack)
        const artistQuery = String(trackArtist).split(',')[0].trim() || trackTitle
        const playlistQuery = `${trackTitle} ${artistQuery} playlist`.trim()
        const [playlistsResponse] = await Promise.allSettled([
          playlistQuery ? searchPlaylists(playlistQuery, 5, 0) : Promise.resolve([])
        ])
        const playlists = playlistsResponse.status === 'fulfilled' ? playlistsResponse.value.slice(0, 5) : []
        if (!controller.signal.aborted) {
          setRelatedPlaylists(playlists)
        }
      } catch {
        if (!controller.signal.aborted) {
          setRelatedPlaylists([])
        }
      } finally {
        if (!controller.signal.aborted) {
          setRelatedLoading(false)
        }
      }
    }

    loadTrackData()
    return () => controller.abort()
  }, [currentTrack?.id])

  useEffect(() => {
    if (!currentTrack?.id) return undefined

    const controller = new AbortController()
    const loadRelatedSongs = async () => {
      try {
        const historyIds = new Set(listenHistory.map((song) => String(song.id)))
        const isHollywood = isLikelyHollywoodSong(currentTrack)
        const trackTitle = getTrackTitle(currentTrack)
        const artist = String(getTrackArtist(currentTrack)).split(',')[0].trim()
        const searchQueries = [
          `${artist} songs`.trim(),
          `${artist} latest songs`.trim(),
          trackTitle,
          `${trackTitle} ${artist}`.trim()
        ].filter(Boolean)
        const searchResults = await Promise.all(
          searchQueries.flatMap((query) => [0, 1].map((page) => searchSongs(query, 10, page).catch(() => [])))
        )
        const candidates = searchResults.flat().map(normalizeSong).filter((song) => !historyIds.has(String(song.id)))
        const suggestions = rankRelatedSongs(candidates, currentTrack, isHollywood)

        if (!controller.signal.aborted) {
          setRelatedSongs(suggestions.slice(0, 24))
        }
      } catch {
        if (!controller.signal.aborted) {
          setRelatedSongs([])
        }
      }
    }

    loadRelatedSongs()
    return () => controller.abort()
  }, [currentTrack?.id, listenHistory])

  const renderSongRow = (song, index, onSelect = playTrack, activeIndex = -1, dragHandle = null) => {
    const isActive = activeIndex >= 0 ? index === activeIndex : song.id === currentTrack?.id
    const image = getBestImageUrl(song.image)
    return (
      <div key={`${song.id}-${index}`} className="flex min-w-0 items-center border-b border-gray-800 px-1 py-1">
        {dragHandle}
        <button type="button" onClick={() => onSelect(song)} className="flex min-w-0 flex-1 items-center gap-3 text-left transition hover:bg-white/6">
          <div className="cover-container relative h-11 w-11 shrink-0 bg-white/10">
            {image ? <img src={image} alt="" className="h-full w-full object-cover" /> : <div className="h-full w-full art-sheen" />}
            {isActive && isPlaying ? <NowPlayingOverlay /> : isActive && <span className="absolute inset-0 grid place-items-center bg-black/45 text-white"><Play size={16} fill="currentColor" /></span>}
          </div>
          <span className="min-w-0 flex-1">
            <span className={`block truncate text-sm font-semibold ${isActive ? 'text-[#7e9aff]' : 'text-white'}`}>{song.title}</span>
            <span className="mt-0.5 block truncate text-xs text-white/45">{song.artist}</span>
          </span>
          <span className="shrink-0 text-xs text-white/40">{formatTime(song.duration)}</span>
        </button>
      </div>
    )
  }

  const renderSongList = (songs, emptyText, onSelect = playTrack, activeIndex = -1) => songs.length
    ? <div className="space-y-1">{songs.map((song, index) => renderSongRow(song, index, onSelect, activeIndex))}</div>
    : (
      <div className="grid min-h-56 place-items-center px-6 text-center text-sm text-white/45">
        <div><ListMusic className="mx-auto mb-3 text-white/30" size={30} /><p>{emptyText}</p></div>
      </div>
    )

  const renderRelatedGrid = () => (
    <section className="mb-8">
      <div className="mb-5 px-1">
        <p className="mb-1 text-xs font-bold uppercase tracking-[.18em] text-[#d29a55]">Quick picks</p>
        <h2 className="font-['Space_Grotesk'] text-2xl font-bold leading-none text-white">For you</h2>
      </div>
      <div className="scrollbar-none auto-cols-72 grid grid-flow-col grid-rows-4 gap-x-3 gap-y-2 overflow-x-auto px-1 pb-3">
        {relatedSongs.slice(0, 24).map((song, index) => (
          <div key={song.id || `${song.title}-${index}`} role="button" tabIndex={0} onClick={() => playTrack(song, { source: 'quick_picks' })} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); playTrack(song, { source: 'quick_picks' }) } }} className="group flex h-16 min-w-0 items-center gap-3 rounded-lg bg-white/5 px-2 text-left transition hover:bg-white/10">
            <div className="cover-container h-12 w-12 shrink-0 rounded bg-white/10">
              {getBestImageUrl(song.image) ? <img src={getBestImageUrl(song.image)} alt="" className="h-full w-full object-cover" /> : <div className="h-full w-full art-sheen" />}
              {isPlaying && String(currentTrack?.id) === String(song?.id) && <NowPlayingOverlay />}
            </div>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-semibold text-white">{song.title}</span>
              <span className="mt-1 block truncate text-xs text-white/45">{song.artist}</span>
            </span>
            <span className="shrink-0 text-xs text-white/45">{formatTime(song.duration)}</span>
            <span onClick={(event) => event.stopPropagation()}><SongActionsMenu song={song} queue={relatedSongs} mobileAlwaysVisible /></span>
          </div>
        ))}
      </div>
    </section>
  )

  const renderArtistRail = () => (
    <section className="mt-6 space-y-5">
      <h3 className="px-1 text-2xl font-bold text-white">Popular Artists</h3>
      {artistsLoading
        ? <div className="grid min-h-20 place-items-center"><Loader label="Loading popular artists" /></div>
        : relatedArtists.length ? (
        <div className="scrollbar-none flex gap-3 overflow-x-auto pb-2">
          {relatedArtists.map((artist) => <ArtistCard key={artist.id || artist.name} artist={artist} compact />)}
        </div>
        ) : <p className="px-1 text-sm text-white/40">No related artists available.</p>}
    </section>
  )

  const renderRelatedAlbums = () => (
    <section className="mt-6">
      {albumsLoading
        ? <><h3 className="mb-3 px-1 text-2xl font-bold text-white">Related Albums</h3><div className="grid min-h-20 place-items-center"><Loader label="Loading related albums" /></div></>
        : relatedAlbums.length
        ? <Albums albums={relatedAlbums} title="Related Albums" />
        : <><h3 className="mb-3 px-1 text-2xl font-bold text-white">Related Albums</h3><p className="px-1 text-sm text-white/40">No related albums available.</p></>}
    </section>
  )

  const renderPlaylistRail = () => (
    <section className="mt-6 space-y-5">
      <h3 className="px-1 text-2xl font-bold text-white">Recommended playlists</h3>
      {relatedPlaylists.length ? (
        <div className="scrollbar-none flex gap-3 overflow-x-auto pb-2">
          {relatedPlaylists.map((playlist) => (
            <article key={playlist.id} className="w-35 min-w-35">
              <PlaylistCover playlist={playlist} alt={playlist.name || 'Playlist'} className="rounded" />
              <p className="mt-2 truncate text-md font-semibold text-white">{playlist.name}</p>
              <p className="mt-1 truncate text-sm text-white/40">{playlist.description || 'Playlist'}</p>
            </article>
          ))}
        </div>
      ) : <p className="px-1 text-xs text-white/40">No recommended playlists available.</p>}
      <br />
      <br />
    </section>
  )

  return (
    <div className="flex h-[calc(100vh-11rem)] animate-[queue-reveal_.45s_ease-out] flex-col gap-2 overflow-hidden rounded bg-transparent shadow-2xl sm:flex-row">
      <div className="min-h-0 w-3/5 overflow-hidden md:w-1/2 sm:w-3/5">
        <div className="flex h-full min-h-0 flex-col items-center">
          <h1 className="mb-4 w-full text-2xl font-bold">Keep Listening</h1>
          <button type="button" aria-label="Toggle current song" onClick={togglePlay} className="flex min-h-0 w-full flex-1 items-start justify-center overflow-hidden">
            <img 
              src={getBestImageUrl(currentTrack?.image)} 
              alt={currentTrack?.title || 'Current song'} 
              className="h-full max-h-[calc(100vh-16rem)] w-full max-w-[32rem] rounded-lg object-contain object-top"
            />
          </button>
        </div>
      </div>

      <div className="min-h-0 min-w-0 w-2/5 md:w-1/2 sm:w-2/5">
        <div aria-label="Keep Listening details" className="flex h-full min-h-0 flex-col">
          <div className="flex items-center gap-6 border-b border-white/10 px-2 justify-between">
            {tabs.map((tab) => (
              <button
                type="button"
                key={tab}
                onClick={() => setActiveTab(tab)}
                className={`relative whitespace-nowrap w-1/3 pb-4 pt-2 text-xs font-bold ${activeTab === tab ? 'text-white' : 'text-white/45 hover:text-white/75'}`}
              >
                {tab}
                {activeTab === tab && <span className="absolute inset-x-0 bottom-0 h-0.5 bg-white" />}
              </button>
            ))}
          </div>

          <div className="flex flex-col gap-3 px-2 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              {activeTab === 'UP NEXT' && <><p className="text-xs text-white/55">Playing from</p><h2 className="mt-1 truncate text-base font-bold text-white">Your queue</h2></>}
              {activeTab === 'LYRICS' && <h2 className="text-base font-bold text-white">Lyrics</h2>}
            </div>
            {activeTab === 'UP NEXT' && <label className="flex w-fit cursor-pointer items-center gap-2 text-xs font-medium text-white/70 transition hover:text-white">
              <span>Autoplay</span>
              <input
                type="checkbox"
                role="switch"
                aria-label="Autoplay"
                checked={isAutoplayEnabled}
                onChange={(event) => setIsAutoplayEnabled(event.target.checked)}
                className="autoplay-switch"
              />
            </label>}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto pr-1 scrollbar-thumb-gray-300">
            {activeTab === 'UP NEXT' && <>
              {queue.length
                ? <SortableQueueList tracks={queue} reorderQueue={reorderQueue} className="space-y-1" renderItem={(song, index, dragHandle) => renderSongRow(song, index, playQueuedTrack, currentIndex, dragHandle)} />
                : renderSongList([], 'Your queue is empty.')}
              {isQueueLoading && <div className="grid min-h-16 place-items-center"><Loader label={`Finding songs (${queue.length}/50)`} /></div>}
            </>}
            {activeTab === 'RELATED' && <>
              {relatedLoading
                ? <div className="grid min-h-36 place-items-center"><Loader label="Loading related songs" /></div>
                : relatedSongs.length ? renderRelatedGrid() : renderSongList([], 'No related songs available.')}
              {renderArtistRail()}
              {renderRelatedAlbums()}
              {relatedLoading
                ? null
                : renderPlaylistRail()}
            </>}
            {activeTab === 'LYRICS' && (lyricsLoading
              ? <div className="grid min-h-56 place-items-center"><Loader label="Loading lyrics" /></div>
              : <div className="px-3 py-2">
                {lyrics
                  ? <LyricsDisplay lyrics={lyrics} lyricsType={lyricsType} syncedLyrics={syncedLyrics} positionSeconds={progress} songId={currentTrack?.id} />
                  : <p className="whitespace-pre-wrap text-sm leading-7 text-white/80">{{
                    provider_disabled: 'Lyrics are disabled until a provider is authorized.',
                    provider_failure: 'Lyrics could not be loaded right now. Reopen this tab to retry.',
                    identifier_missing: 'Lyrics may be available, but the provider did not return a lyrics identifier.',
                    partial: 'The provider returned only a preview, not complete lyrics.'
                  }[lyricsStatus] || 'Lyrics are not available for this song.'}</p>}
                {lyrics && lyricsCopyright && <p className="mt-5 text-xs leading-5 text-white/40">{lyricsCopyright}</p>}
              </div>)}
          </div>
        </div>
      </div>
    </div>
  )
}
