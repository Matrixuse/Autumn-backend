import { usePlayer } from '../../context/PlayerContext'
import { searchSongs } from '../../api/songs'
import axiosInstance from '../../api/axiosInstance'
import { getBestAudioUrl, getBestImageUrl } from '../../utils/mediaQuality'
import SongActionsMenu from '../common/SongActionsMenu'
import NowPlayingOverlay from '../common/NowPlayingOverlay'
import SectionPlayAllButton from '../common/SectionPlayAllButton'
import { Play } from 'lucide-react'

const formatDuration = (seconds) => {
    const totalSeconds = Number(seconds || 0)
    if (!totalSeconds) return '0:00'

    const minutes = Math.floor(totalSeconds / 60)
    const secs = Math.floor(totalSeconds % 60)
    return `${minutes}:${String(secs).padStart(2, '0')}`
}

const shortTitle = (value, max = 26) => {
    const text = String(value || '')
    return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

const getArtistLabel = (artist) => {
    if (!artist) return ' '
    if (typeof artist === 'string') return artist
    if (Array.isArray(artist)) return artist.filter(Boolean).map((item) => String(item.name || item.title || item)).join(', ') || ' '
    if (typeof artist === 'object') return artist.name || artist.title || ' '
    return String(artist)
}

export default function Hollywood({ songs = [] }) {
    const { playTrack, currentTrack, isPlaying } = usePlayer()
    const visibleSongs = Array.isArray(songs) ? songs.slice(0, 24) : []
    const columnCount = Math.max(1, Math.ceil(visibleSongs.length / 4))

    const handleSongClick = async (song) => {
        const audio = getBestAudioUrl(song?.audio || song?.downloadUrl || song?.more_info?.downloadUrl)
        if (audio) {
            playTrack({ ...song, audio }, { source: 'quick_picks' })
            return
        }

        try {
            const artist = getArtistLabel(song?.artist)
            let playable = null

            if (song?.id && !String(song.id).startsWith('hollywood-')) {
                const detailsResponse = await axiosInstance.get(`/songs/${encodeURIComponent(String(song.id))}`)
                const details = Array.isArray(detailsResponse.data?.data) ? detailsResponse.data.data[0] : detailsResponse.data?.data
                if (getBestAudioUrl(details?.downloadUrl || details?.audio || details?.more_info?.downloadUrl)) playable = details
            }

            if (!playable) {
                const results = await searchSongs(`${song?.title || ''} ${artist}`, 5)
                playable = results.find((result) => getBestAudioUrl(result?.downloadUrl || result?.audio || result?.more_info?.downloadUrl))
            }

            if (!playable) return

            const resolvedSong = {
                ...song,
                id: playable.id || song.id,
                title: playable.name || playable.title || song.title,
                artist: getArtistLabel(playable.artists?.primary || playable.artists?.all || playable.artists?.featured) || artist,
                image: getBestImageUrl(playable.image) || song.image,
                audio: getBestAudioUrl(playable.downloadUrl || playable.audio || playable.more_info?.downloadUrl),
                duration: Number(playable.duration || song.duration || 0) || 0,
            }
            playTrack(resolvedSong, { source: 'quick_picks' })
        } catch {
            // The fallback card stays visible when the search provider is unavailable.
        }
    }

    return (
        <section>
            <div className="mb-5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                    <p className="mb-1 text-xs font-bold uppercase tracking-[.18em] text-[#d29a55]">
                        Feels like a foreigner
                    </p>
                    <h2 className="font-['Space_Grotesk'] text-2xl md:text-3xl font-bold leading-none tracking-[-0.04em] text-white">
                        Hollywood Vibes
                    </h2>
                </div>
                <SectionPlayAllButton
                    songs={visibleSongs}
                    onPlay={() => playTrack(visibleSongs[0], {
                        mode: 'direct',
                        source: 'quick_picks',
                        collection: visibleSongs,
                        selectedIndex: 0,
                        collectionId: 'hollywood-vibes'
                    })}
                />
            </div>

            <div className="scrollbar-none -mx-1 flex gap-3 overflow-x-auto px-1 pb-2">
                {Array.from({ length: columnCount }).map((_, columnIndex) => {
                    const columnSongs = visibleSongs.slice(columnIndex * 4, columnIndex * 4 + 4)

                    return (
                        <div
                            key={`quick-pick-column-${columnIndex}`}
                            className="flex min-w-[330px] md:min-w-[350px] flex-col gap-1"
                        >
                            {columnSongs.map((song, index) => (
                                <article
                                    key={song.id || `${song.title}-${columnIndex}-${index}`}
                                    className="group cursor-pointer rounded border border-white/0 bg-transparent p-0"
                                    onClick={() => handleSongClick(song)}
                                >
                                    <div className="mr-1 md:mr-3 flex items-center gap-3 rounded bg-transparent p-1 transition hover:bg-white/[0.02]">
                                        <div className="cover-container relative h-13 w-13 shrink-0 rounded bg-[#28251f] shadow-[0_8px_25px_rgba(0,0,0,0.35)]">
                                            {song.image ? (
                                                <img src={song.image} alt={song.title} className="h-full w-full object-cover" />
                                            ) : (
                                                <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-[#4a4138] to-[#140f13] text-[10px] font-black uppercase tracking-[.2em] text-white/75">
                                                    {song.title?.slice(0, 2) || 'AU'}
                                                </div>
                                            )}
                                            <button type="button" aria-label={`Play ${song.title || 'song'}`} onClick={(event) => { event.stopPropagation(); handleSongClick(song) }} className="absolute inset-0 grid place-items-center bg-black/45 opacity-0 transition group-hover:opacity-100">
                                                <span className="grid h-7 w-7 place-items-center rounded-full bg-transparent text-white"><Play size={27} fill="currentColor" /></span>
                                            </button>
                                            {isPlaying && String(currentTrack?.id) === String(song?.id) && <NowPlayingOverlay />}
                                        </div>

                                        <div className="flex min-w-0 flex-col justify-between md:gap-1">
                                            <h3 className="truncate text-[1.05rem] font-semibold text-white">
                                                {shortTitle(song.title, 26)}
                                            </h3>
                                            <div className="flex min-w-0 items-center gap-2 truncate text-[15px] text-white/55">
                                                <span>{getArtistLabel(song.artist)}</span>
                                            </div>
                                        </div>
                                        <div className="relative ml-auto h-8 min-w-8 shrink-0">
                                            <span className="absolute inset-0 grid place-items-center whitespace-nowrap text-sm font-medium text-white/70 transition-opacity group-hover:opacity-0">
                                                <span className="hidden md:inline">{formatDuration(song.duration)}</span>
                                            </span>
                                            <div className="absolute inset-0 flex items-center justify-end">
                                                <SongActionsMenu song={song} queue={visibleSongs} mobileAlwaysVisible />
                                            </div>
                                        </div>
                                    </div>
                                </article>
                            ))}
                        </div>
                    )
                })}
            </div>
        </section>
    )
}