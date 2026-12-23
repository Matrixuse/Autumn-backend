const namedEntities: Record<string, string> = {
  amp: '&',
  apos: "'",
  gt: '>',
  hellip: '…',
  ldquo: '“',
  lsquo: '‘',
  lt: '<',
  mdash: '—',
  nbsp: ' ',
  ndash: '–',
  quot: '"',
  rdquo: '”',
  rsquo: '’'
}

const decodeEntity = (_match: string, entity: string) => {
  if (entity.startsWith('#x') || entity.startsWith('#X')) {
    const codePoint = Number.parseInt(entity.slice(2), 16)
    return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
      ? String.fromCodePoint(codePoint)
      : _match
  }
  if (entity.startsWith('#')) {
    const codePoint = Number.parseInt(entity.slice(1), 10)
    return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
      ? String.fromCodePoint(codePoint)
      : _match
  }
  return namedEntities[entity.toLowerCase()] ?? _match
}

export const normalizeLyricsText = (value: unknown): string => {
  if (typeof value !== 'string') return ''

  return value
    .replaceAll(/<br\s*\/?>/gi, '\n')
    .replaceAll(/<\/(?:p|div|li)\s*>/gi, '\n')
    .replaceAll(/<[^>]*>/g, '')
    .replaceAll(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, decodeEntity)
    .replaceAll(/\r\n?/g, '\n')
    .replaceAll(/[\t ]+\n/g, '\n')
    .trim()
}

export type TimedLyricLine = { timeMs: number; text: string }

export type RecordingMetadata = {
  title: string
  artist: string
  album?: string | null
  duration?: number | null
  language?: string | null
}

export type LyricsCandidate = RecordingMetadata & {
  id?: number | string
  instrumental?: boolean
}

const normalizeRecordingText = (value: string) => value
  .normalize('NFKD')
  .replaceAll(/[\u0300-\u036F]/g, '')
  .toLocaleLowerCase()
  .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
  .trim()

const versionTokens = /\b(remix(?:ed)?|cover|live|acoustic|instrumental|karaoke|sped\s*up|slowed|radio\s*edit|extended|remaster(?:ed)?|demo|alternate\s+version|\w+\s+version|version\s+\w+)\b/giu

const getVersionSignature = (value: string) => [...value.toLocaleLowerCase().matchAll(versionTokens)]
  .map(([token]) => token.replaceAll(/\s+/g, ' ').trim())
  .sort()
  .join('|')

const tokenSimilarity = (firstValue: string, secondValue: string) => {
  const first = new Set(normalizeRecordingText(firstValue).split(' ').filter(Boolean))
  const second = new Set(normalizeRecordingText(secondValue).split(' ').filter(Boolean))
  if (!first.size || !second.size) return 0
  const overlap = [...first].filter((token) => second.has(token)).length
  return (2 * overlap) / (first.size + second.size)
}

export const scoreLyricsCandidate = (recording: RecordingMetadata, candidate: LyricsCandidate) => {
  const titleScore = tokenSimilarity(recording.title, candidate.title)
  const artistScore = tokenSimilarity(recording.artist, candidate.artist)
  const albumScore = recording.album && candidate.album
    ? tokenSimilarity(recording.album, candidate.album)
    : 0
  const durationDifference = recording.duration != null && candidate.duration != null
    ? Math.abs(recording.duration - candidate.duration)
    : null
  const durationScore = durationDifference == null ? 0 : Math.max(0, 1 - durationDifference / 2)

  return {
    titleScore,
    artistScore,
    durationDifference,
    score: Math.round((titleScore * 35 + artistScore * 30 + durationScore * 25 + albumScore * 10) * 100) / 100
  }
}

export const isCompatibleLyricsCandidate = (recording: RecordingMetadata, candidate: LyricsCandidate) => {
  if (candidate.instrumental) return false
  if (!recording.title.trim() || !recording.artist.trim() || !candidate.title.trim() || !candidate.artist.trim()) return false

  const sourceVersion = getVersionSignature(recording.title)
  const candidateVersion = getVersionSignature(candidate.title)
  if (sourceVersion !== candidateVersion) return false

  const score = scoreLyricsCandidate(recording, candidate)
  if (score.titleScore < 0.85 || score.artistScore < 0.75) return false
  if (recording.duration == null || candidate.duration == null || score.durationDifference == null) return false
  if (score.durationDifference > 2) return false

  const sourceLanguage = normalizeRecordingText(recording.language || '')
  const candidateLanguage = normalizeRecordingText(candidate.language || '')
  if (sourceLanguage && candidateLanguage && sourceLanguage !== candidateLanguage) return false

  return score.score >= 75
}

export const isLyricsLanguageCompatible = (language: string | null | undefined, lyrics: string) => {
  const normalizedLanguage = normalizeRecordingText(language || '').split(' ')[0]
  const scriptMatchers: Record<string, RegExp> = {
    bengali: /\p{Script=Bengali}/u,
    english: /\p{Script=Latin}/u,
    french: /\p{Script=Latin}/u,
    german: /\p{Script=Latin}/u,
    gujarati: /\p{Script=Gujarati}/u,
    hindi: /\p{Script=Devanagari}/u,
    kannada: /\p{Script=Kannada}/u,
    malayalam: /\p{Script=Malayalam}/u,
    marathi: /\p{Script=Devanagari}/u,
    nepali: /\p{Script=Devanagari}/u,
    punjabi: /\p{Script=Gurmukhi}/u,
    russian: /\p{Script=Cyrillic}/u,
    sanskrit: /\p{Script=Devanagari}/u,
    tamil: /\p{Script=Tamil}/u,
    telugu: /\p{Script=Telugu}/u,
    urdu: /\p{Script=Arabic}/u
  }
  const expectedScript = scriptMatchers[normalizedLanguage]
  if (!expectedScript) return true

  const letters = [...lyrics.matchAll(/\p{L}/gu)].map(([letter]) => letter)
  if (!letters.length) return true
  const expectedCount = letters.filter((letter) => expectedScript.test(letter)).length
  if (expectedCount / letters.length >= 0.2) return true
  const incompatibleNonLatinCount = letters.filter((letter) => (
    !/\p{Script=Latin}/u.test(letter) && !expectedScript.test(letter)
  )).length
  return incompatibleNonLatinCount === 0 || incompatibleNonLatinCount / letters.length < 0.6
}

export const parseLrcLyrics = (value: unknown): TimedLyricLine[] => {
  if (typeof value !== 'string' || /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/.test(value)) return []

  const lines: TimedLyricLine[] = []
  const timestampPattern = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g
  for (const rawLine of value.replaceAll(/\r\n?/g, '\n').split('\n')) {
    const timestamps = [...rawLine.matchAll(timestampPattern)]
    const text = rawLine.replaceAll(timestampPattern, '').trim()
    if (!text || !timestamps.length) continue

    for (const [, minutes, seconds, fraction = ''] of timestamps) {
      const fractionMs = fraction.length === 1
        ? Number(fraction) * 100
        : fraction.length === 2
          ? Number(fraction) * 10
          : Number(fraction)
      const timeMs = (Number(minutes) * 60 + Number(seconds)) * 1000 + fractionMs
      if (Number.isFinite(timeMs)) lines.push({ timeMs, text })
    }
  }

  return lines.sort((first, second) => first.timeMs - second.timeMs)
}