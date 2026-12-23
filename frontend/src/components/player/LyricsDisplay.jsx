import { useEffect, useRef } from 'react'
import { getActiveLyricIndex, scrollActiveLyricIntoView } from '../../api/lyrics'

export default function LyricsDisplay({
  lyrics,
  lyricsType,
  syncedLyrics,
  positionSeconds,
  songId,
  className = ''
}) {
  const activeLineRef = useRef(null)
  const activeIndex = lyricsType === 'synchronized'
    ? getActiveLyricIndex(syncedLyrics, positionSeconds)
    : -1

  useEffect(() => {
    if (activeIndex < 0 || !activeLineRef.current) return
    scrollActiveLyricIntoView(activeLineRef.current, window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  }, [activeIndex, songId])

  if (lyricsType === 'synchronized' && syncedLyrics.length) {
    return (
      <div className={`space-y-6 text-left ${className}`} aria-label="Synchronized lyrics">
        {syncedLyrics.map((line, index) => (
          <p
            key={`${line.timeMs}-${index}`}
            ref={index === activeIndex ? activeLineRef : null}
            aria-current={index === activeIndex ? 'true' : undefined}
            className={`whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-left text-[30px] leading-[1.4] font-bold transition-colors duration-500 ease-in-out motion-reduce:transition-none md:text-[30px] lg:text-[30px] ${index === activeIndex ? 'text-[#FFFFFF]' : 'text-[#777777]'}`}
          >
            {line.text}
          </p>
        ))}
      </div>
    )
  }

  return (
    <p className={`whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-left text-[30px] leading-[1.4] font-bold md:text-[30px] lg:text-[30px] ${className}`}>
      {lyrics}
    </p>
  )
}