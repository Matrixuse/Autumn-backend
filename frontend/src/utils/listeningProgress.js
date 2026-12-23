const SEEK_RESUME_TOLERANCE_SECONDS = 0.5

export const hasResumedPlaybackAfterSeek = (seekTarget, position) => (
  Number.isFinite(seekTarget)
  && Number.isFinite(position)
  && position > seekTarget + SEEK_RESUME_TOLERANCE_SECONDS
)