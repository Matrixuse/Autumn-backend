import test from 'node:test'
import assert from 'node:assert/strict'
import { hasResumedPlaybackAfterSeek } from './listeningProgress.js'

test('a seek jump is not considered resumed listening progress', () => {
  assert.equal(hasResumedPlaybackAfterSeek(80, 80), false)
  assert.equal(hasResumedPlaybackAfterSeek(80, 80.49), false)
  assert.equal(hasResumedPlaybackAfterSeek(80, 80.5), false)
})

test('listening progress resumes after audio advances beyond the seek target', () => {
  assert.equal(hasResumedPlaybackAfterSeek(80, 80.51), true)
  assert.equal(hasResumedPlaybackAfterSeek(0, 0.6), true)
})

test('invalid seek or playback positions do not count as resumed progress', () => {
  assert.equal(hasResumedPlaybackAfterSeek(Number.NaN, 1), false)
  assert.equal(hasResumedPlaybackAfterSeek(1, Number.NaN), false)
})