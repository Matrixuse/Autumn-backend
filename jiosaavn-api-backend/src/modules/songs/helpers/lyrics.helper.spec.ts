import { describe, expect, it } from 'vitest'
import {
  isCompatibleLyricsCandidate,
  isLyricsLanguageCompatible,
  normalizeLyricsText,
  parseLrcLyrics,
  scoreLyricsCandidate,
  type LyricsCandidate,
  type RecordingMetadata
} from './lyrics.helper.js'

describe('normalizeLyricsText', () => {
  it('converts HTML line breaks and decodes entities without losing Unicode', () => {
    expect(normalizeLyricsText('<p>Hindi: नमस्ते &AMP; ਪੰਜਾਬੀ</p><br/>Next &#x1F3B5;'))
      .toBe('Hindi: नमस्ते & ਪੰਜਾਬੀ\n\nNext 🎵')
  })

  it('normalizes newline encodings and preserves intentional blank lines', () => {
    expect(normalizeLyricsText('First\r\n\r\nSecond  \rThird')).toBe('First\n\nSecond\nThird')
  })

  it('does not coerce objects or treat snippets as lyrics', () => {
    expect(normalizeLyricsText({ lyrics: 'not a string' })).toBe('')
    expect(normalizeLyricsText('')).toBe('')
  })
})

const recording: RecordingMetadata = {
  title: 'Autumn Light',
  artist: 'Original Artist',
  album: 'First Album',
  duration: 208,
  language: 'English'
}

const candidate: LyricsCandidate = {
  title: 'Autumn Light',
  artist: 'Original Artist',
  album: 'First Album',
  duration: 208,
  language: 'English'
}

describe('lyrics recording matching', () => {
  it('uses the specified title, artist, duration, and album weights', () => {
    expect(scoreLyricsCandidate(recording, candidate).score).toBe(100)
    expect(scoreLyricsCandidate(recording, { ...candidate, artist: 'Someone Else', duration: 209, album: null }).score).toBe(47.5)
  })

  it('accepts a matching recording within LRCLIB duration tolerance', () => {
    expect(isCompatibleLyricsCandidate(recording, { ...candidate, duration: 210 })).toBe(true)
  })

  it.each([
    { title: 'Autumn Light Remix', artist: 'Original Artist', duration: 208 },
    { title: 'Autumn Light', artist: 'Cover Artist', duration: 208 },
    { title: 'Autumn Light Hindi Version', artist: 'Original Artist', duration: 208 },
    { title: 'Autumn Light', artist: 'Original Artist', duration: 230 },
    { title: 'Autumn Light', artist: 'Original Artist', duration: null, instrumental: true }
  ])('rejects incompatible recording candidates', (override) => {
    expect(isCompatibleLyricsCandidate(recording, { ...candidate, ...override })).toBe(false)
  })
})

describe('parseLrcLyrics', () => {
  it('normalizes multiple timestamps and millisecond precision into ordered line records', () => {
    expect(parseLrcLyrics('[00:02.5][00:01.25]Second line\n[00:03.123]Third line')).toEqual([
      { timeMs: 1250, text: 'Second line' },
      { timeMs: 2500, text: 'Second line' },
      { timeMs: 3123, text: 'Third line' }
    ])
  })

  it('does not interpret word-level timestamps as line-synchronized lyrics', () => {
    expect(parseLrcLyrics('[00:01.00] <00:01.10>word')).toEqual([])
  })
})

describe('lyrics language compatibility', () => {
  it('rejects a payload written in a clearly different script', () => {
    const devanagariFixture = String.fromCodePoint(
      0x0928, 0x092E, 0x0938, 0x094D, 0x0924, 0x0947, 0x0020, 0x0926, 0x094B, 0x0938, 0x094D, 0x0924
    )
    expect(isLyricsLanguageCompatible('English', devanagariFixture)).toBe(false)
    expect(isLyricsLanguageCompatible('English', `A ${devanagariFixture}`)).toBe(false)
    expect(isLyricsLanguageCompatible('Hindi', devanagariFixture)).toBe(true)
    expect(isLyricsLanguageCompatible('Hindi', 'Romanized fixture lyrics')).toBe(true)
    expect(isLyricsLanguageCompatible(null, 'Fixture lyrics')).toBe(true)
  })
})