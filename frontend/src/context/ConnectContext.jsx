import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { Radio } from 'lucide-react'
import { getBestAudioUrl } from '../utils/mediaQuality'
import { getSongById } from '../api/songs'
import {
  actOnPlaybackHandoff,
  createPlaybackHandoff,
  getConnectDeviceId,
  getActivePlaybackHandoff,
  getPendingPlaybackHandoff,
  getPlaybackHandoff,
  heartbeatConnectDevice,
  listConnectDevices,
  registerConnectDevice,
  savePlaybackSnapshot
} from '../api/connect'
import { useAuth } from './AuthContext'
import { usePlayer } from './PlayerContext'

const ConnectContext = createContext(null)

const safeTrack = (track) => {
  if (!track?.id) return null
  return {
    id: String(track.id),
    ...(track.title ? { title: String(track.title).slice(0, 250) } : {}),
    ...(track.name ? { name: String(track.name).slice(0, 250) } : {}),
    ...(track.artist ? { artist: String(track.artist).slice(0, 250) } : {}),
    ...(track.subtitle ? { subtitle: String(track.subtitle).slice(0, 500) } : {}),
    ...(typeof track.image === 'string' ? { image: track.image.slice(0, 2048) } : {}),
    ...(track.album ? { album: String(track.album).slice(0, 250) } : {}),
    ...(track.duration != null ? { duration: track.duration } : {}),
    ...(track.language ? { language: String(track.language).slice(0, 64) } : {}),
    ...(track.queueSource ? { queueSource: String(track.queueSource).slice(0, 32) } : {}),
    ...(track.queueOccurrenceId ? { queueOccurrenceId: String(track.queueOccurrenceId).slice(0, 300) } : {})
  }
}

const createSessionId = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`
const isPlaybackOwnershipConflict = (error) => error?.response?.status === 409
  && /playback is owned by another device/i.test(error?.response?.data?.message || '')
const playbackOwnershipMessage = 'Playback is owned by another device. Use Continue Anywhere on that device to transfer it here.'
const handoffStateRank = { PENDING: 0, ACCEPTED: 1, PREPARING: 1, TARGET_READY: 2, COMMITTED: 3, READY_TO_START: 4, READY_TO_ACK: 4, STARTED: 5, FAILED: 5, CANCELLED: 5, EXPIRED: 5 }
const logAutumnConnect = (event, handoffId, details = {}) => console.info('[AutumnConnect]', event, {
  handoffId: handoffId || null,
  timestamp: new Date().toISOString(),
  ...details
})

const resolveTransferredQueue = async (snapshot) => {
  const tracks = Array.isArray(snapshot.queue) ? snapshot.queue.slice() : []
  const currentTrack = snapshot.track
  const currentId = String(currentTrack?.id || '')
  const currentOccurrenceId = String(currentTrack?.queueOccurrenceId || '')
  let index = Number.isInteger(snapshot.currentIndex) ? snapshot.currentIndex : -1
  const occurrenceIndex = currentOccurrenceId
    ? tracks.findIndex((track) => String(track?.queueOccurrenceId || '') === currentOccurrenceId)
    : -1
  if (occurrenceIndex >= 0) {
    index = occurrenceIndex
  } else if (!tracks.some((track) => String(track?.id) === currentId)) {
    index = Math.max(0, Math.min(index, tracks.length))
    tracks.splice(index, 0, currentTrack)
  } else if (index < 0 || String(tracks[index]?.id) !== currentId) {
    index = tracks.findIndex((track) => String(track?.id) === currentId)
  }
  if (!tracks.length || index < 0) throw new Error('The transferred queue does not contain its current song.')

  const resolvedById = new Map()
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(5, tracks.length) }, async () => {
    while (nextIndex < tracks.length) {
      const trackIndex = nextIndex++
      const queuedTrack = tracks[trackIndex]
      const id = String(queuedTrack?.id || '')
      if (!id) throw new Error('A song in the transferred queue is missing its ID.')
      if (!resolvedById.has(id)) {
        const resolved = await getSongById(id)
        const audio = getBestAudioUrl(resolved?.downloadUrl) || getBestAudioUrl(resolved?.audio) || resolved?.audio
        if (!resolved || !audio) throw new Error(`Could not resolve playable audio for ${queuedTrack.title || queuedTrack.name || 'a song in the queue'}.`)
        resolvedById.set(id, { ...resolved, audio })
      }
      const occurrenceId = queuedTrack.queueOccurrenceId
      tracks[trackIndex] = {
        ...queuedTrack,
        ...resolvedById.get(id),
        ...(occurrenceId ? { queueOccurrenceId: occurrenceId } : {})
      }
    }
  })
  await Promise.all(workers)
  return { queue: tracks, index }
}

export function ConnectProvider({ children }) {
  const { user, isAuthenticated } = useAuth()
  const player = usePlayer()
  const deviceId = useRef(getConnectDeviceId()).current
  const playerRef = useRef(player)
  const snapshotRef = useRef(null)
  const sessionIdRef = useRef(createSessionId())
  const sessionRevisionRef = useRef(0)
  const snapshotSaveQueueRef = useRef(Promise.resolve())
  const pollTimerRef = useRef(null)
  const pollingRef = useRef(false)
  const initiatingTransferRef = useRef(false)
  const sourcePausedRef = useRef(new Set())
  const sourcePlaybackIntentRef = useRef(new Map())
  const targetPreparedRef = useRef(new Set())
  const targetCommittedPreparedRef = useRef(new Set())
  const targetStartedRef = useRef(new Set())
  const targetNeedsGestureRef = useRef(new Set())
  const targetNeedsAckRef = useRef(new Set())
  const targetAckTimersRef = useRef(new Map())
  const incomingActionRef = useRef(new Set())
  const receivedIncomingRef = useRef(new Set())
  const playbackOwnershipConflictRef = useRef(false)
  const dismissedRef = useRef(new Set())
  const incomingRef = useRef(null)
  const transferRef = useRef(null)
  const [registeredDevice, setRegisteredDevice] = useState(null)
  const [playbackOwnedElsewhere, setPlaybackOwnedElsewhere] = useState(false)
  const [playbackOwnershipKnown, setPlaybackOwnershipKnown] = useState(false)
  const [registrationError, setRegistrationError] = useState(null)
  const registrationReadyRef = useRef(false)
  const [incoming, setIncoming] = useState(null)
  const [incomingBusy, setIncomingBusy] = useState(false)
  const [incomingError, setIncomingError] = useState('')
  const [transfer, setTransfer] = useState(null)
  const authIdentityRef = useRef(null)

  playerRef.current = player
  incomingRef.current = incoming
  transferRef.current = transfer

  useEffect(() => {
    const identity = isAuthenticated && user?.id ? String(user.id) : ''
    if (authIdentityRef.current !== identity) {
      authIdentityRef.current = identity
      setIncoming(null)
      setIncomingBusy(false)
      setIncomingError('')
      incomingActionRef.current.clear()
      receivedIncomingRef.current.clear()
      targetPreparedRef.current.clear()
      targetCommittedPreparedRef.current.clear()
      targetStartedRef.current.clear()
      targetNeedsGestureRef.current.clear()
      targetNeedsAckRef.current.clear()
      targetAckTimersRef.current.forEach((timer) => window.clearTimeout(timer))
      targetAckTimersRef.current.clear()
      sourcePlaybackIntentRef.current.clear()
      sourcePausedRef.current.clear()
    }
  }, [isAuthenticated, user?.id])

  useEffect(() => () => {
    targetAckTimersRef.current.forEach((timer) => window.clearTimeout(timer))
    targetAckTimersRef.current.clear()
  }, [])

  const refreshPlaybackOwnership = useCallback(async () => {
    const result = await listConnectDevices(deviceId)
    const anotherDeviceOwnsPlayback = (result.devices || []).some((device) => (
      device.isPlaybackOwner && device.deviceId !== deviceId
    ))
    playbackOwnershipConflictRef.current = anotherDeviceOwnsPlayback
    setPlaybackOwnedElsewhere(anotherDeviceOwnsPlayback)
    setPlaybackOwnershipKnown(true)
    return anotherDeviceOwnsPlayback
  }, [deviceId])

  snapshotRef.current = (position = player.progress) => {
    const activePlayer = playerRef.current
    const activeTrack = safeTrack(activePlayer.currentTrack)
    let tracks = (activePlayer.queue || []).map(safeTrack).filter(Boolean)
    let currentIndex = Number.isInteger(activePlayer.currentIndex) ? activePlayer.currentIndex : -1
    if (activeTrack && !tracks.some((track) => track.id === activeTrack.id)) {
      tracks = [activeTrack, ...tracks]
      currentIndex = 0
    }
    return {
      sessionId: sessionIdRef.current,
      revision: sessionRevisionRef.current,
      track: activeTrack,
      positionMs: Math.max(0, Math.round(Number(position || 0) * 1000)),
      isPlaying: Boolean(activePlayer.isPlaying),
      queue: tracks,
      currentIndex: Math.max(-1, currentIndex),
      shuffle: Boolean(activePlayer.isShuffleEnabled),
      repeat: activePlayer.repeatMode || (activePlayer.isRepeatEnabled ? 'one' : 'off'),
      autoplay: Boolean(activePlayer.isAutoplayEnabled)
    }
  }

  const persistSnapshot = useCallback((snapshot) => {
    const saveRequest = snapshotSaveQueueRef.current.catch(() => {}).then(async () => {
      if (playbackOwnershipConflictRef.current) throw new Error(playbackOwnershipMessage)
      const revision = sessionRevisionRef.current
      try {
        const result = await savePlaybackSnapshot(deviceId, { ...snapshot, revision })
        const returnedRevision = Number(result?.snapshot?.revision ?? result?.revision)
        sessionRevisionRef.current = Number.isFinite(returnedRevision) ? returnedRevision : revision
        return result
      } catch (error) {
        if (isPlaybackOwnershipConflict(error)) {
          playbackOwnershipConflictRef.current = true
          setPlaybackOwnedElsewhere(true)
          throw new Error(playbackOwnershipMessage)
        }
        const code = error?.response?.data?.code
        if (code) logAutumnConnect('session-sync-conflict', null, { code, status: error?.response?.status || null, message: error?.response?.data?.message || error.message })
        throw error
      }
    })
    snapshotSaveQueueRef.current = saveRequest
    return saveRequest
  }, [deviceId])

  useEffect(() => {
    if (!isAuthenticated || !user?.id) {
      registrationReadyRef.current = false
      playbackOwnershipConflictRef.current = false
      setPlaybackOwnedElsewhere(false)
      setPlaybackOwnershipKnown(false)
      setRegisteredDevice(null)
      setRegistrationError(null)
      setIncoming(null)
      setTransfer(null)
      return undefined
    }
    let active = true
    const beat = async () => {
      if (!registrationReadyRef.current || document.visibilityState !== 'visible') return
      try { await heartbeatConnectDevice(deviceId) } catch { }
    }
    registerConnectDevice(deviceId).then((device) => {
      if (active) {
        registrationReadyRef.current = true
        setRegisteredDevice(device)
        setRegistrationError(null)
        void refreshPlaybackOwnership().catch(() => {})
      }
    }).catch((error) => { if (active) setRegistrationError(error) })
    const heartbeatTimer = window.setInterval(() => { void beat() }, 30_000)
    const ownershipTimer = window.setInterval(() => { void refreshPlaybackOwnership().catch(() => {}) }, 30_000)
    const handleVisibility = () => { if (document.visibilityState === 'visible') void beat() }
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      active = false
      window.clearInterval(heartbeatTimer)
      window.clearInterval(ownershipTimer)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [deviceId, isAuthenticated, refreshPlaybackOwnership, user?.id])

  useEffect(() => {
    if (!isAuthenticated || !registeredDevice?.enabled || !player.currentTrack) return undefined
    let active = true
    const sync = () => {
      if (!playbackOwnershipKnown || playbackOwnedElsewhere || playbackOwnershipConflictRef.current) return
      if (transferRef.current && !['STARTED', 'CANCELLED', 'FAILED', 'EXPIRED'].includes(transferRef.current.state)) return
      if (incomingRef.current && !['STARTED', 'CANCELLED', 'FAILED', 'EXPIRED'].includes(incomingRef.current.state)) return
      const snapshot = snapshotRef.current?.()
      if (snapshot?.track && active) persistSnapshot(snapshot).catch(() => {})
    }
    sync()
    const timer = window.setInterval(sync, 8000)
    return () => { active = false; window.clearInterval(timer) }
  }, [deviceId, isAuthenticated, persistSnapshot, playbackOwnedElsewhere, playbackOwnershipKnown, player.currentTrack, player.queue, player.currentIndex, player.isPlaying, player.isShuffleEnabled, player.isRepeatEnabled, registeredDevice?.enabled])

  useEffect(() => {
    if (!isAuthenticated || !registeredDevice?.enabled) return undefined
    let mounted = true
    const poll = async () => {
      if (!mounted || document.visibilityState !== 'visible' || pollingRef.current) return
      pollingRef.current = true
      let nextDelay = 5000
      try {
        const activeTransfer = transferRef.current
        const activeIncoming = incomingRef.current
        if (!activeTransfer) {
          const activeRequest = await getActivePlaybackHandoff(deviceId)
          if (activeRequest && mounted) {
            if (activeRequest.sourceDeviceId === deviceId && !sourcePlaybackIntentRef.current.has(activeRequest._id)) {
              sourcePlaybackIntentRef.current.set(activeRequest._id, Boolean(activeRequest.snapshot?.isPlaying))
            }
            setTransfer((value) => value || { ...activeRequest, uiState: 'Reconnecting to playback transfer...' })
          }
        }
        if (!activeIncoming || ['STARTED', 'CANCELLED', 'FAILED', 'EXPIRED'].includes(activeIncoming.state)) {
          const pending = await getPendingPlaybackHandoff(deviceId)
          if (pending && !dismissedRef.current.has(pending._id) && incomingRef.current?._id !== pending._id) {
            let sourceDeviceName = 'Another device'
            try {
              const result = await listConnectDevices(deviceId)
              sourceDeviceName = result.devices?.find((device) => device.deviceId === pending.sourceDeviceId)?.name || sourceDeviceName
            } catch { }
            if (mounted) {
              if (!receivedIncomingRef.current.has(pending._id)) {
                logAutumnConnect('incoming-handoff-received', pending._id, { sourceDeviceName })
                receivedIncomingRef.current.add(pending._id)
              }
              setIncoming({ ...pending, sourceDeviceName })
            }
          }
        }

        const currentIncoming = incomingRef.current
        const trackedTransfer = activeTransfer && !['STARTED', 'CANCELLED', 'FAILED', 'EXPIRED'].includes(activeTransfer.state) ? activeTransfer : null
        const trackedIncoming = currentIncoming && !['STARTED', 'CANCELLED', 'FAILED', 'EXPIRED'].includes(currentIncoming.state) ? currentIncoming : null
        const tracked = trackedTransfer || trackedIncoming
        if (tracked?._id) {
          nextDelay = 1800
          const status = await getPlaybackHandoff(tracked._id, deviceId)
          if (status && mounted) {
            if (tracked.sourceDeviceId === deviceId) {
              setTransfer((value) => value?._id === status._id ? { ...value, ...status } : value)
              if (status.state === 'TARGET_READY') {
                const playbackIntent = sourcePlaybackIntentRef.current.get(status._id) ?? Boolean(status.snapshot?.isPlaying)
                if (!sourcePausedRef.current.has(status._id)) {
                  sourcePausedRef.current.add(status._id)
                  setTransfer((value) => value?._id === status._id ? { ...value, uiState: 'Moving playback...' } : value)
                  const activePlayer = playerRef.current
                  const position = activePlayer.pauseForHandoff?.() ?? activePlayer.progress
                  const finalSnapshot = { ...snapshotRef.current?.(position), isPlaying: playbackIntent }
                  try {
                    const committed = await actOnPlaybackHandoff(status._id, deviceId, 'source-paused', finalSnapshot)
                    logAutumnConnect('source-acknowledgement-sent', status._id, { state: committed?.state || 'unknown', playbackIntent, positionMs: finalSnapshot.positionMs, queueLength: finalSnapshot.queue.length })
                    setTransfer((value) => value?._id === status._id ? { ...value, ...committed, uiState: 'Waiting for playback to start on the other device...' } : value)
                  } catch (sourceError) {
                    sourcePausedRef.current.delete(status._id)
                    logAutumnConnect('source-acknowledgement-rejected', status._id, { errorName: sourceError.name || 'Error', code: sourceError?.response?.data?.code || null })
                    setTransfer((value) => value?._id === status._id ? { ...value, state: 'TARGET_READY', uiState: 'Confirming the transfer with the other device...' } : value)
                  }
                }
              } else if (['FAILED', 'CANCELLED', 'EXPIRED'].includes(status.state)) {
                const playbackIntent = sourcePlaybackIntentRef.current.get(status._id)
                if (status.ownerRestored && sourcePausedRef.current.has(status._id) && playbackIntent) playerRef.current.setPlaybackPaused?.(false)
                sourcePausedRef.current.delete(status._id)
                sourcePlaybackIntentRef.current.delete(status._id)
                setTransfer((value) => value?._id === status._id ? { ...value, ...status, uiState: status.state === 'CANCELLED' ? 'Transfer cancelled; playback continues here.' : 'Transfer failed; playback continues here.' } : value)
              } else if (status.state === 'PENDING') setTransfer((value) => value?._id === status._id ? { ...value, uiState: `Waiting for ${value.targetName || 'the other device'}...` } : value)
              else if (status.state === 'ACCEPTED') setTransfer((value) => value?._id === status._id ? { ...value, uiState: 'Preparing song on the other device...' } : value)
              else if (status.state === 'STARTED') {
                sourcePausedRef.current.delete(status._id)
                sourcePlaybackIntentRef.current.delete(status._id)
                logAutumnConnect('ownership-transition', status._id, { state: status.state, ownerDeviceId: status.targetDeviceId })
                setTransfer((value) => value?._id === status._id ? { ...value, uiState: `Playback moved successfully to ${value.targetName || 'the other device'}.` } : value)
              }
            } else if (tracked.targetDeviceId === deviceId) {
              const playbackIntent = Boolean(status.snapshot?.isPlaying ?? currentIncoming?.snapshot?.isPlaying)
              if (status.state === 'COMMITTED' || ['STARTED', 'FAILED', 'CANCELLED', 'EXPIRED'].includes(status.state)) {
                const timer = targetAckTimersRef.current.get(status._id)
                if (timer) window.clearTimeout(timer)
                targetAckTimersRef.current.delete(status._id)
              }
              if (['STARTED', 'FAILED', 'CANCELLED', 'EXPIRED'].includes(status.state)) {
                targetNeedsGestureRef.current.delete(status._id)
                targetNeedsAckRef.current.delete(status._id)
              }
              if (status.state === 'COMMITTED' && currentIncoming?.state !== 'COMMITTED') {
                logAutumnConnect('source-acknowledgement-received', status._id, { state: status.state })
                logAutumnConnect('ownership-transition', status._id, { state: status.state, ownerDeviceId: status.sourceDeviceId, note: 'ownership remains source until started' })
              }
              setIncoming((value) => {
                if (value?._id !== status._id) return value
                const terminalStatus = ['STARTED', 'FAILED', 'CANCELLED', 'EXPIRED'].includes(status.state)
                const keepCurrentState = !terminalStatus && (handoffStateRank[value.state] || 0) > (handoffStateRank[status.state] || 0)
                const pendingLocalState = terminalStatus
                  ? status.state
                  : targetNeedsGestureRef.current.has(status._id)
                  ? 'READY_TO_START'
                  : targetNeedsAckRef.current.has(status._id)
                    ? 'READY_TO_ACK'
                    : keepCurrentState ? value.state : status.state
                return { ...value, ...status, state: pendingLocalState }
              })
              if (status.state === 'COMMITTED' && !targetCommittedPreparedRef.current.has(status._id) && targetPreparedRef.current.has(status._id) && !dismissedRef.current.has(status._id)) {
                try {
                  const committedSnapshot = status.snapshot || {}
                  const resolved = await resolveTransferredQueue(committedSnapshot)
                  const prepared = await playerRef.current.prepareTransferredPlayback?.({ ...committedSnapshot, currentIndex: resolved.index }, resolved.queue)
                  if (!prepared) throw new Error('Autumn could not restore the committed transferred playback state.')
                  targetCommittedPreparedRef.current.add(status._id)
                  logAutumnConnect('committed-snapshot-restored', status._id, { positionMs: Math.round((prepared.position ?? 0) * 1000), queueLength: resolved.queue.length, currentIndex: resolved.index, isPlaying: Boolean(committedSnapshot.isPlaying) })
                } catch (preparationError) {
                  logAutumnConnect('committed-snapshot-restoration-failed', status._id, { errorName: preparationError.name || 'Error' })
                  const failed = await actOnPlaybackHandoff(status._id, deviceId, 'failed', undefined, 'PREPARATION_FAILED').catch(() => null)
                  setIncoming((value) => value?._id === status._id ? { ...value, state: 'FAILED', ownerRestored: failed?.ownerRestored, error: preparationError.message || 'Could not restore committed playback.' } : value)
                }
              }
              if (status.state === 'COMMITTED' && !dismissedRef.current.has(status._id) && !['CANCELLED', 'FAILED', 'EXPIRED'].includes(currentIncoming?.state) && targetCommittedPreparedRef.current.has(status._id) && !targetStartedRef.current.has(status._id) && !targetNeedsGestureRef.current.has(status._id) && !targetNeedsAckRef.current.has(status._id)) {
                targetStartedRef.current.add(status._id)
                if (!playbackIntent) {
                  try {
                    const completion = await actOnPlaybackHandoff(status._id, deviceId, 'started')
                    logAutumnConnect('handoff-completed', status._id, { playbackIntent: false, state: completion?.state || 'started' })
                    setIncoming((value) => value?._id === status._id ? { ...value, state: 'STARTED' } : value)
                    dismissedRef.current.add(status._id)
                  } catch (error) {
                    targetStartedRef.current.delete(status._id)
                    targetNeedsAckRef.current.add(status._id)
                    logAutumnConnect('handoff-completion-ack-rejected', status._id, { errorName: error.name || 'Error' })
                    setIncoming((value) => value?._id === status._id ? { ...value, state: 'READY_TO_ACK', error: 'Playback is paused as requested, but the transfer could not be confirmed. Retry confirmation.' } : value)
                  }
                } else {
                  logAutumnConnect('audio-play-invoked', status._id)
                  const result = await playerRef.current.startPreparedPlayback?.()
                  if (result?.ok) {
                    logAutumnConnect('audio-play-resolved', status._id)
                    logAutumnConnect('actual-playing-event', status._id, { positionAdvanced: true })
                    try {
                      const completion = await actOnPlaybackHandoff(status._id, deviceId, 'started')
                      logAutumnConnect('handoff-completed', status._id, { playbackIntent: true, state: completion?.state || 'started' })
                      setIncoming((value) => value?._id === status._id ? { ...value, state: 'STARTED', error: '' } : value)
                      dismissedRef.current.add(status._id)
                    } catch (error) {
                      targetStartedRef.current.delete(status._id)
                      targetNeedsAckRef.current.add(status._id)
                      logAutumnConnect('handoff-completion-ack-rejected', status._id, { errorName: error.name || 'Error' })
                      setIncoming((value) => value?._id === status._id ? { ...value, state: 'READY_TO_ACK', error: 'Audio is playing, but the transfer could not be confirmed. Retry confirmation.' } : value)
                    }
                  } else {
                    targetStartedRef.current.delete(status._id)
                    if (result?.error?.name === 'NotAllowedError') {
                      targetNeedsGestureRef.current.add(status._id)
                      logAutumnConnect('audio-play-rejected', status._id, { name: result.error.name })
                      setIncoming((value) => value?._id === status._id ? { ...value, state: 'READY_TO_START', error: 'Your browser blocked automatic playback. Tap to continue playback.' } : value)
                    } else {
                      logAutumnConnect('audio-play-rejected', status._id, { name: result?.error?.name || 'Error' })
                      targetPreparedRef.current.delete(status._id)
                      const failed = await actOnPlaybackHandoff(status._id, deviceId, 'failed', undefined, 'PLAYBACK_START_FAILED').catch(() => null)
                      setIncoming((value) => value?._id === status._id ? { ...value, state: 'FAILED', ownerRestored: failed?.ownerRestored, error: result?.error?.message || 'Audio could not start on this device.' } : value)
                    }
                  }
                }
              }
            }
          }
        }
      } catch { }
      finally {
        pollingRef.current = false
        if (mounted) pollTimerRef.current = window.setTimeout(poll, nextDelay)
      }
    }
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        window.clearTimeout(pollTimerRef.current)
        void poll()
      } else window.clearTimeout(pollTimerRef.current)
    }
    void poll()
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      mounted = false
      window.clearTimeout(pollTimerRef.current)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [deviceId, isAuthenticated, registeredDevice?.enabled])

  const movePlayback = async (targetDevice) => {
    if (!playerRef.current.currentTrack) throw new Error('Start a song before moving playback.')
    if (!targetDevice?.enabled || !targetDevice?.allowReceiving || targetDevice?.status !== 'online') throw new Error('This device is not available to receive playback.')
    if (targetDevice.deviceId === deviceId) throw new Error('Choose another device to move playback.')
    const devices = await listConnectDevices(deviceId)
    const currentDevice = (devices.devices || []).find((device) => device.isCurrent)
    if (!currentDevice?.isPlaybackOwner) throw new Error('Playback is not owned by this device.')
    if (transferRef.current && !['STARTED', 'CANCELLED', 'FAILED', 'EXPIRED'].includes(transferRef.current.state)) throw new Error('A playback transfer is already in progress.')
    if (initiatingTransferRef.current) throw new Error('A playback transfer is already being requested.')
    initiatingTransferRef.current = true
    try {
      const snapshot = snapshotRef.current?.()
      if (!snapshot?.track) throw new Error('There is no active playback session to move.')
      await persistSnapshot(snapshot)
      const request = await createPlaybackHandoff(deviceId, targetDevice.deviceId)
      sourcePlaybackIntentRef.current.set(request._id, Boolean(snapshot.isPlaying))
      logAutumnConnect('outgoing-handoff-created', request._id, { playbackIntent: Boolean(snapshot.isPlaying), targetDeviceId: targetDevice.deviceId })
      const nextTransfer = { ...request, targetName: targetDevice.name, uiState: 'Waiting for the other device...' }
      setTransfer(nextTransfer)
      return nextTransfer
    } finally {
      initiatingTransferRef.current = false
    }
  }
  const acceptIncoming = async ({ automatic = false } = {}) => {
    const request = incomingRef.current
    if (!request || incomingBusy || incomingActionRef.current.has(request._id)) return
    incomingActionRef.current.add(request._id)
    setIncomingBusy(true)
    setIncomingError('')
    try {
      logAutumnConnect(automatic ? 'automatic-acceptance' : 'manual-acceptance', request._id)
      const accepted = await actOnPlaybackHandoff(request._id, deviceId, 'accept')
      logAutumnConnect('acceptance-request-result', request._id, { state: accepted?.state || 'accepted' })
      setIncoming((value) => value?._id === request._id ? { ...value, state: 'PREPARING' } : value)
      const { queue, index } = await resolveTransferredQueue(request.snapshot || {})
      const prepared = await playerRef.current.prepareTransferredPlayback?.({ ...request.snapshot, currentIndex: index }, queue)
      if (!prepared) throw new Error('Autumn could not prepare this song on the device.')
      targetPreparedRef.current.add(request._id)
      logAutumnConnect('audio-source-prepared', request._id, { queueLength: queue.length, currentIndex: index })
      logAutumnConnect('playback-position-restored', request._id, { positionMs: Math.round((prepared.position ?? 0) * 1000) })
      const ready = await actOnPlaybackHandoff(request._id, deviceId, 'ready')
      logAutumnConnect('acceptance-request-result', request._id, { action: 'ready', state: ready?.state || 'ready' })
      setIncoming((value) => value?._id === request._id ? { ...value, state: 'TARGET_READY' } : value)
      const timeout = window.setTimeout(async () => {
        targetAckTimersRef.current.delete(request._id)
        if (incomingRef.current?._id !== request._id) return
        try {
          const currentStatus = await getPlaybackHandoff(request._id, deviceId)
          if (currentStatus?.state === 'COMMITTED' || currentStatus?.state === 'STARTED') return
          if (['FAILED', 'CANCELLED', 'EXPIRED'].includes(currentStatus?.state)) return
          const failed = currentStatus?.state === 'TARGET_READY'
            ? await actOnPlaybackHandoff(request._id, deviceId, 'failed', undefined, 'NETWORK_TIMEOUT').catch(() => null)
            : null
          logAutumnConnect('source-acknowledgement-timeout', request._id, { state: currentStatus?.state || 'unknown' })
          setIncoming((value) => value?._id === request._id ? {
            ...value,
            state: 'FAILED',
            ownerRestored: failed?.ownerRestored,
            error: failed
              ? 'The source device did not confirm the transfer in time. Close this message and try again.'
              : 'The source device did not confirm the transfer in time. The current handoff status could not be safely finalized.'
          } : value)
        } catch {
          setIncoming((value) => value?._id === request._id ? {
            ...value,
            state: 'FAILED',
            error: 'Could not confirm the source response before timeout. Close this message and check the other device.'
          } : value)
        }
      }, 30_000)
      targetAckTimersRef.current.set(request._id, timeout)
    } catch (requestError) {
      const failed = await actOnPlaybackHandoff(request._id, deviceId, 'failed', undefined, 'PREPARATION_FAILED').catch(() => null)
      logAutumnConnect('acceptance-request-result', request._id, { action: 'failed', state: failed?.state || 'request-failed', errorName: requestError.name || 'Error' })
      setIncomingError(requestError.message || 'Could not prepare playback.')
      setIncoming((value) => value?._id === request._id ? { ...value, state: 'FAILED' } : value)
    } finally {
      incomingActionRef.current.delete(request._id)
      setIncomingBusy(false)
    }
  }

  const declineIncoming = async () => {
    const request = incomingRef.current
    if (!request || incomingBusy || incomingActionRef.current.has(request._id)) return
    incomingActionRef.current.add(request._id)
    dismissedRef.current.add(request._id)
    setIncomingBusy(true)
    try {
      logAutumnConnect('decline', request._id)
      const result = await actOnPlaybackHandoff(request._id, deviceId, 'decline')
      logAutumnConnect('acceptance-request-result', request._id, { action: 'decline', state: result?.state || 'declined' })
      setIncoming((value) => value?._id === request._id ? { ...value, state: 'CANCELLED' } : value)
    } catch (requestError) { setIncomingError(requestError.message || 'Could not decline this request.') }
    finally {
      incomingActionRef.current.delete(request._id)
      setIncomingBusy(false)
    }
  }

  const startIncomingPlayback = async () => {
    const request = incomingRef.current
    if (!request || incomingActionRef.current.has(request._id)) return
    incomingActionRef.current.add(request._id)
    setIncomingBusy(true)
    const playbackIntent = Boolean(request.snapshot?.isPlaying)
    let playbackConfirmed = request.state === 'READY_TO_ACK' && !playbackIntent
    try {
      if (!playbackConfirmed) {
        targetNeedsGestureRef.current.delete(request._id)
        targetNeedsAckRef.current.delete(request._id)
        logAutumnConnect('audio-play-invoked', request._id, { userGesture: true })
        const playback = await playerRef.current.startPreparedPlayback?.()
        if (!playback?.ok) {
          if (playback?.error?.name === 'NotAllowedError') {
            targetNeedsGestureRef.current.add(request._id)
            logAutumnConnect('audio-play-rejected', request._id, { name: playback.error.name })
            setIncoming((value) => value?._id === request._id ? { ...value, state: 'READY_TO_START', error: 'Your browser blocked playback. Tap to continue playback.' } : value)
            return
          }
          throw playback?.error || new Error('Playback did not start. Check the connection and try again.')
        }
        playbackConfirmed = true
        logAutumnConnect('audio-play-resolved', request._id)
        logAutumnConnect('actual-playing-event', request._id, { positionAdvanced: true })
      }
      let started
      try {
        started = await actOnPlaybackHandoff(request._id, deviceId, 'started')
      } catch (acknowledgementError) {
        targetNeedsAckRef.current.add(request._id)
        logAutumnConnect('handoff-completion-ack-rejected', request._id, { errorName: acknowledgementError.name || 'Error' })
        setIncoming((value) => value?._id === request._id ? {
          ...value,
          state: 'READY_TO_ACK',
          error: playbackIntent
            ? 'Audio is playing, but the transfer could not be confirmed. Retry confirmation.'
            : 'Playback is paused as requested, but the transfer could not be confirmed. Retry confirmation.'
        } : value)
        return
      }
      targetNeedsAckRef.current.delete(request._id)
      logAutumnConnect('handoff-completed', request._id, { state: started?.state || 'started' })
      targetStartedRef.current.add(request._id)
      setIncoming((value) => value?._id === request._id ? { ...value, state: 'STARTED', error: '' } : value)
      dismissedRef.current.add(request._id)
    } catch (requestError) {
      targetPreparedRef.current.delete(request._id)
      const result = await actOnPlaybackHandoff(request._id, deviceId, 'failed', undefined, 'PLAYBACK_START_FAILED').catch(() => null)
      logAutumnConnect('audio-play-rejected', request._id, { name: requestError.name || 'Error' })
      setIncoming((value) => value?._id === request._id ? { ...value, state: result?.state || 'FAILED', ownerRestored: result?.ownerRestored, error: requestError.message || 'Playback could not start.' } : value)
      setIncomingError(requestError.message || 'Playback could not start.')
    }
    finally {
      incomingActionRef.current.delete(request._id)
      setIncomingBusy(false)
    }
  }

  const retryRegistration = async () => {
    const device = await registerConnectDevice(deviceId)
    registrationReadyRef.current = true
    setRegisteredDevice(device)
    setRegistrationError(null)
    return device
  }

  const value = { deviceId, registeredDevice, registrationError, retryRegistration, playbackOwnedElsewhere, transfer, movePlayback, hasTransferablePlayback: Boolean(player.currentTrack), transferInProgress: Boolean(transfer && !['STARTED', 'CANCELLED', 'FAILED', 'EXPIRED'].includes(transfer.state)) }
  return <ConnectContext.Provider value={value}>
    {children}
    {incoming && !['CANCELLED', 'EXPIRED'].includes(incoming.state) && <IncomingHandoff
      request={incoming}
      busy={incomingBusy}
      error={incomingError || incoming.error || ''}
      onAccept={(options) => void acceptIncoming(options)}
      onDecline={() => void declineIncoming()}
      onStart={() => void startIncomingPlayback()}
      onDismiss={() => {
        const timer = targetAckTimersRef.current.get(incoming._id)
        if (timer) window.clearTimeout(timer)
        targetAckTimersRef.current.delete(incoming._id)
        dismissedRef.current.add(incoming._id)
        setIncoming(null)
        setIncomingError('')
      }}
    />}
    {transfer?.uiState && <div role="status" aria-live="polite" className="fixed bottom-24 left-1/2 z-40 w-[min(92vw,420px)] -translate-x-1/2 rounded-xl border border-white/10 bg-[#171817] px-4 py-3 text-sm text-white shadow-2xl">{transfer.uiState}</div>}
  </ConnectContext.Provider>
}

function IncomingHandoff({ request, busy, error, onAccept, onDecline, onStart, onDismiss }) {
  const track = request.snapshot?.track || {}
  const terminal = ['STARTED', 'FAILED'].includes(request.state)
  const needsStart = ['READY_TO_START', 'READY_TO_ACK'].includes(request.state)
  const countdownStateRef = useRef({ handoffId: null, deadline: 0, stopped: false })
  const acceptHandlerRef = useRef(onAccept)
  const [secondsRemaining, setSecondsRemaining] = useState(5)

  useEffect(() => {
    acceptHandlerRef.current = onAccept
  }, [onAccept])

  useEffect(() => {
    if (countdownStateRef.current.handoffId !== request._id) {
      countdownStateRef.current = { handoffId: request._id, deadline: Date.now() + 5000, stopped: false }
      setSecondsRemaining(5)
    }
    const countdown = countdownStateRef.current
    if (request.state !== 'PENDING' || busy || countdown.stopped) return undefined
    logAutumnConnect('countdown-started', request._id, { deadline: new Date(countdown.deadline).toISOString() })
    const updateCountdown = () => {
      const remaining = Math.max(0, Math.ceil((countdown.deadline - Date.now()) / 1000))
      setSecondsRemaining(remaining)
      if (remaining === 0 && !countdown.stopped) {
        countdown.stopped = true
        acceptHandlerRef.current({ automatic: true })
      }
    }
    updateCountdown()
    const timer = window.setInterval(updateCountdown, 100)
    return () => window.clearInterval(timer)
  }, [busy, request._id, request.state])

  const stopCountdown = () => {
    countdownStateRef.current.stopped = true
    setSecondsRemaining(0)
  }
  const handleAccept = () => {
    stopCountdown()
    onAccept()
  }
  const handleDecline = () => {
    stopCountdown()
    onDecline()
  }

  return <div className="fixed inset-0 z-[70] grid place-items-center bg-black/75 p-4" role="presentation">
    <section role="dialog" aria-modal="true" aria-labelledby="incoming-handoff-title" className="w-full max-w-md rounded-2xl border border-white/10 bg-[#171817] p-5 text-white shadow-2xl sm:p-6">
      <div className="flex items-center gap-3"><span className="grid h-10 w-10 place-items-center rounded-xl bg-[#e6a44a]/15 text-[#e6a44a]"><Radio size={20} /></span><div><p className="text-xs font-semibold uppercase tracking-wider text-[#d29a55]">Autumn Connect</p><h2 id="incoming-handoff-title" className="font-['Space_Grotesk'] text-xl font-bold">{request.state === 'STARTED' ? 'Playback moved here' : 'Continue playing here?'}</h2></div></div>
      <p className="mt-4 text-sm text-white/60">Continue playback from <span className="font-semibold text-white">{request.sourceDeviceName || 'another device'}</span>.</p>
      <div className="mt-4 flex items-center gap-3 rounded-xl bg-white/[0.04] p-3"><div className="h-14 w-14 shrink-0 overflow-hidden rounded-lg bg-white/10">{track.image && <img src={track.image} alt="" className="h-full w-full object-cover" />}</div><div className="min-w-0"><p className="truncate font-semibold">{track.title || track.name || 'Current track'}</p><p className="mt-1 truncate text-sm text-white/50">{track.artist || track.subtitle || 'Artist unavailable'}</p></div></div>
      {request.state === 'PREPARING' || request.state === 'TARGET_READY' || request.state === 'COMMITTED' ? <p className="mt-4 text-sm text-white/60">{request.state === 'PREPARING' ? 'Preparing song...' : request.state === 'TARGET_READY' ? 'Waiting for the source device...' : 'Playback is ready here.'}</p> : null}
      {error && <p role="alert" className="mt-4 text-sm text-rose-300">{error}</p>}
      {terminal ? <button type="button" onClick={onDismiss} className="mt-5 w-full rounded-lg border border-white/10 px-4 py-3 text-sm font-semibold hover:bg-white/8">Close</button> : needsStart ? <button type="button" disabled={busy} onClick={onStart} className="mt-5 w-full rounded-lg bg-[#e6a44a] px-4 py-3 text-sm font-bold text-[#21160a] disabled:opacity-50">{busy ? 'Starting...' : request.state === 'READY_TO_ACK' ? 'Retry transfer confirmation' : 'Tap to continue playback'}</button> : request.state === 'PENDING' ? <><p className="mt-3 text-center text-xs text-white/50">Automatically accepting in {secondsRemaining} second{secondsRemaining === 1 ? '' : 's'}...</p><div className="mt-3 flex gap-3"><button type="button" disabled={busy} onClick={handleDecline} className="flex-1 rounded-lg border border-white/10 px-4 py-3 text-sm font-semibold hover:bg-white/8 disabled:opacity-50">Decline</button><button type="button" disabled={busy} onClick={handleAccept} className="flex-1 rounded-lg bg-[#e6a44a] px-4 py-3 text-sm font-bold text-[#21160a] disabled:opacity-50">{busy ? 'Preparing...' : 'Play Here'}</button></div></> : null}
    </section>
  </div>
}

export const useConnect = () => {
  const context = useContext(ConnectContext)
  if (!context) throw new Error('useConnect must be used inside ConnectProvider')
  return context
}