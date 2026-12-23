import { useEffect, useRef, useState } from 'react'
import axiosInstance from '../api/axiosInstance'
import { fetchSongLyrics, shouldRequestLyrics } from '../api/lyrics'

export const useLyrics = (song, enabled) => {
  const songId = song?.id == null ? '' : String(song.id)
  const canRequest = shouldRequestLyrics(song)
  const [lyricsState, setLyricsState] = useState({
    songId: '', lyrics: '', copyright: '', status: 'unknown', lyricsType: 'none', syncedLyrics: []
  })
  const wasEnabledRef = useRef(false)
  const requestSequenceRef = useRef(0)
  const isCurrentSong = lyricsState.songId === songId

  useEffect(() => {
    if (!enabled) {
      wasEnabledRef.current = false
      return undefined
    }

    const justEnabled = !wasEnabledRef.current
    wasEnabledRef.current = true
    if (!songId || !canRequest) return undefined

    const hasCurrentResult = lyricsState.songId === songId
    const isDefinitive = lyricsState.status === 'available' || lyricsState.status === 'unavailable'
    if (hasCurrentResult && (isDefinitive || !justEnabled)) return undefined

    const requestId = ++requestSequenceRef.current
    fetchSongLyrics(songId, axiosInstance)
      .then((result) => {
        if (requestId !== requestSequenceRef.current) return
        setLyricsState({
          songId,
          lyrics: result.status === 'available' ? result.lyrics : '',
          copyright: result.copyright || song?.copyright || '',
          status: result.status || (result.lyrics ? 'available' : 'unknown'),
          lyricsType: result.lyricsType || (result.lyrics ? 'static' : 'none'),
          syncedLyrics: result.syncedLyrics || []
        })
      })
      .catch(() => {
        if (requestId !== requestSequenceRef.current) return
        setLyricsState({ songId, lyrics: '', copyright: '', status: 'provider_failure', lyricsType: 'none', syncedLyrics: [] })
      })

    return () => {
      if (requestId === requestSequenceRef.current) requestSequenceRef.current += 1
    }
  }, [canRequest, enabled, lyricsState.songId, lyricsState.status, song?.copyright, songId])

  const status = canRequest ? (isCurrentSong ? lyricsState.status : 'unknown') : 'unavailable'

  return {
    lyrics: enabled && status === 'available' && isCurrentSong ? lyricsState.lyrics : '',
    lyricsType: enabled && isCurrentSong ? lyricsState.lyricsType : 'none',
    syncedLyrics: enabled && isCurrentSong ? lyricsState.syncedLyrics : [],
    copyright: enabled && isCurrentSong ? lyricsState.copyright : song?.copyright || '',
    status,
    loading: enabled && canRequest && Boolean(songId) && !isCurrentSong
  }
}