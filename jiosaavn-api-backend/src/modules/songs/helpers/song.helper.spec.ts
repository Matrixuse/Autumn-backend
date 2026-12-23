import { describe, expect, it } from 'vitest'
import { getLyricsAvailability } from './song.helper.js'

describe('getLyricsAvailability', () => {
  it.each([
    [true, 'available'],
    ['true', 'available'],
    [false, 'unavailable'],
    ['false', 'unavailable'],
    [undefined, 'unknown'],
    [null, 'unknown'],
    ['', 'unknown']
  ])('maps %s metadata to %s', (value, expected) => {
    expect(getLyricsAvailability(value)).toBe(expected)
  })
})