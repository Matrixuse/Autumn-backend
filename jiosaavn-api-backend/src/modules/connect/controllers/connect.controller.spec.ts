import { App } from '../../../app.js'
import { AuthError } from '#modules/auth/services'
import { ConnectController, getConnectDeviceStatus, isAllowedHandoffTransition, preservePlaybackIntent } from '#modules/connect/controllers'
import { getDatabase, getMongoClient } from '#common/database'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('#common/database', () => ({
  getDatabase: vi.fn(),
  getMongoClient: vi.fn()
}))

const mockDeviceRecord = {
  userId: '507f1f77bcf86cd799439011',
  deviceId: 'mobile-device-12345678',
  name: 'Mobile',
  platform: 'android',
  createdAt: new Date(),
  lastSeenAt: new Date(),
  lastActiveAt: new Date(),
  enabled: true,
  allowReceiving: true
}

const mockCollection = {
  findOne: vi.fn().mockResolvedValue(mockDeviceRecord),
  findOneAndUpdate: vi.fn().mockResolvedValue(null),
  insertOne: vi.fn().mockResolvedValue({ insertedId: 'handoff-id' }),
  updateOne: vi.fn().mockResolvedValue({ matchedCount: 0, upsertedCount: 1 }),
  find: vi.fn().mockReturnValue({ sort: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }) })
}

const mockDatabase = {
  collection: vi.fn(() => mockCollection)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getMongoClient).mockReset()
  mockDatabase.collection.mockReturnValue(mockCollection)
  mockCollection.findOne.mockResolvedValue(mockDeviceRecord)
  mockCollection.findOneAndUpdate.mockResolvedValue(null)
  mockCollection.updateOne.mockResolvedValue({ matchedCount: 0, upsertedCount: 1 })
})

const createApp = (authenticated = false) => {
  const authService = {
    getUserBySession: vi.fn((token: string | undefined) => {
      if (!authenticated || token !== 'valid-session') return Promise.reject(new AuthError('Authentication required', 401))
      return Promise.resolve({ id: '507f1f77bcf86cd799439011', username: 'listener', email: 'listener@example.com', createdAt: new Date().toISOString() })
    })
  }

  vi.mocked(getDatabase).mockResolvedValue(mockDatabase as any)

  return { app: new App([new ConnectController(authService)]).getApp(), authService }
}

describe('ConnectController', () => {
  it('requires the existing authenticated session for device operations', async () => {
    const { app, authService } = createApp()
    const response = await app.request('/api/connect/devices/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'web-device-12345678', name: 'Browser', platform: 'web' })
    })

    expect(response.status).toBe(401)
    expect(authService.getUserBySession).toHaveBeenCalledWith(undefined)
  })

  it('accepts bearer-token sessions for device operations', async () => {
    const { app, authService } = createApp(true)
    const response = await app.request('/api/connect/devices/register', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-session'
      },
      body: JSON.stringify({ deviceId: 'mobile-device-12345678', name: 'Mobile', platform: 'android' })
    })

    expect(response.status).toBe(200)
    expect(authService.getUserBySession).toHaveBeenCalledWith('valid-session')
  })

  it('classifies presence from backend last-seen timestamps', () => {
    const now = Date.now()
    expect(getConnectDeviceStatus(new Date(now - 10_000), now)).toBe('online')
    expect(getConnectDeviceStatus(new Date(now - 5 * 60_000), now)).toBe('recently-active')
    expect(getConnectDeviceStatus(new Date(now - 2 * 86_400_000), now)).toBe('offline')
  })

  it('allows only the defined handoff state transitions', () => {
    expect(isAllowedHandoffTransition('accept', 'PENDING')).toBe(true)
    expect(isAllowedHandoffTransition('ready', 'ACCEPTED')).toBe(true)
    expect(isAllowedHandoffTransition('source-paused', 'TARGET_READY')).toBe(true)
    expect(isAllowedHandoffTransition('started', 'COMMITTED')).toBe(true)
    expect(isAllowedHandoffTransition('started', 'TARGET_READY')).toBe(false)
    expect(isAllowedHandoffTransition('accept', 'COMMITTED')).toBe(false)
  })

  it('accepts duplicate manual or automatic acceptance after the first request wins', async () => {
    const pending = {
      _id: 'e882c8d6-4aa3-4f4e-9205-c64ff382bc58',
      sourceDeviceId: 'mobile-device-12345678',
      targetDeviceId: 'web-device-12345678',
      state: 'PENDING',
      expiresAt: new Date(Date.now() + 60_000)
    }
    const accepted = { ...pending, state: 'ACCEPTED', acceptedAt: new Date() }
    mockCollection.findOne
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce({ ...mockDeviceRecord, deviceId: pending.targetDeviceId })
      .mockResolvedValueOnce(accepted)
    mockCollection.findOneAndUpdate.mockResolvedValue(null)

    const { app } = createApp(true)
    const response = await app.request(`/api/connect/handoffs/${pending._id}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-session' },
      body: JSON.stringify({ deviceId: pending.targetDeviceId, action: 'accept' })
    })

    expect(response.status).toBe(200)
    expect((await response.json()).data.state).toBe('ACCEPTED')
    expect(mockCollection.findOneAndUpdate).toHaveBeenCalledTimes(1)
  })

  it('does not accept a cancelled handoff again', async () => {
    const cancelled = {
      _id: 'e882c8d6-4aa3-4f4e-9205-c64ff382bc58',
      sourceDeviceId: 'mobile-device-12345678',
      targetDeviceId: 'web-device-12345678',
      state: 'CANCELLED',
      expiresAt: new Date(Date.now() + 60_000)
    }
    mockCollection.findOne
      .mockResolvedValueOnce(cancelled)
      .mockResolvedValueOnce({ ...mockDeviceRecord, deviceId: cancelled.targetDeviceId })

    const { app } = createApp(true)
    const response = await app.request(`/api/connect/handoffs/${cancelled._id}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-session' },
      body: JSON.stringify({ deviceId: cancelled.targetDeviceId, action: 'accept' })
    })

    expect(response.status).toBe(409)
    expect(mockCollection.findOneAndUpdate).not.toHaveBeenCalled()
  })

  it('rejects periodic session writes while a handoff owns the playback revision', async () => {
    const activeHandoff = {
      _id: 'e882c8d6-4aa3-4f4e-9205-c64ff382bc58',
      sourceDeviceId: 'mobile-device-12345678',
      targetDeviceId: 'web-device-12345678',
      state: 'TARGET_READY',
      expiresAt: new Date(Date.now() + 60_000)
    }
    const session = {
      ownerDeviceId: activeHandoff.sourceDeviceId,
      revision: 5,
      activeHandoffId: activeHandoff._id,
      snapshot: { isPlaying: true }
    }
    mockCollection.findOne.mockImplementation((filter: { deviceId?: string; state?: unknown }) => {
      if (filter.deviceId) return Promise.resolve({ ...mockDeviceRecord, deviceId: filter.deviceId })
      if (filter.state) return Promise.resolve(activeHandoff)
      return Promise.resolve(session)
    })

    const { app } = createApp(true)
    const response = await app.request('/api/connect/session', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-session' },
      body: JSON.stringify({
        deviceId: activeHandoff.sourceDeviceId,
        claim: true,
        snapshot: {
          sessionId: 'session-1',
          revision: 5,
          track: { id: 'song-1' },
          positionMs: 28_000,
          isPlaying: true,
          queue: [{ id: 'song-1' }],
          currentIndex: 0,
          shuffle: false,
          repeat: false,
          autoplay: true
        }
      })
    })

    expect(response.status).toBe(409)
    expect(mockCollection.updateOne).not.toHaveBeenCalled()
  })

  it('does not assign ownership to a paused initial playback snapshot', async () => {
    mockCollection.findOne.mockImplementation((filter: { deviceId?: string }) => Promise.resolve(
      filter.deviceId ? mockDeviceRecord : null
    ))

    const { app } = createApp(true)
    const response = await app.request('/api/connect/session', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-session' },
      body: JSON.stringify({
        deviceId: mockDeviceRecord.deviceId,
        claim: true,
        snapshot: {
          sessionId: 'session-1',
          revision: 1,
          track: { id: 'song-1' },
          positionMs: 0,
          isPlaying: false,
          queue: [{ id: 'song-1' }],
          currentIndex: 0,
          shuffle: false,
          repeat: false,
          autoplay: false
        }
      })
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ success: false, code: 'PAUSED_PLAYBACK_CANNOT_CLAIM' })
    expect(mockCollection.insertOne).not.toHaveBeenCalled()
  })

  it('stores the complete playback queue without truncating entries', async () => {
    const queue = Array.from({ length: 501 }, (_, index) => ({ id: `song-${index}` }))
    mockCollection.findOne.mockImplementation((filter: { deviceId?: string }) => Promise.resolve(
      filter.deviceId ? mockDeviceRecord : null
    ))

    const { app } = createApp(true)
    const response = await app.request('/api/connect/session', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-session' },
      body: JSON.stringify({
        deviceId: mockDeviceRecord.deviceId,
        claim: true,
        snapshot: {
          sessionId: 'session-1',
          revision: 1,
          track: queue[0],
          positionMs: 0,
          isPlaying: true,
          queue,
          currentIndex: 0,
          shuffle: false,
          repeat: false,
          autoplay: true
        }
      })
    })

    expect(response.status).toBe(200)
    expect(mockCollection.insertOne).toHaveBeenCalledWith(expect.objectContaining({
      snapshot: expect.objectContaining({ queue })
    }))
  })

  it('reconciles an expired handoff lock before creating a new handoff', async () => {
    const sourceDeviceId = 'mobile-device-12345678'
    const targetDeviceId = 'web-device-12345678'
    const session = {
      ownerDeviceId: sourceDeviceId,
      sessionId: 'session-1',
      revision: 9474,
      activeHandoffId: 'expired-handoff-id',
      snapshot: {
        sessionId: 'session-1',
        revision: 9474,
        track: { id: 'song-1', title: 'Brown Rang' },
        positionMs: 28_000,
        isPlaying: true,
        queue: [{ id: 'song-1' }],
        currentIndex: 0,
        shuffle: false,
        repeat: false,
        autoplay: true
      }
    }
    const expiredHandoff = {
      _id: 'expired-handoff-id',
      sourceDeviceId,
      targetDeviceId,
      baseRevision: 9474,
      state: 'PENDING',
      snapshot: session.snapshot,
      expiresAt: new Date(Date.now() - 1_000)
    }
    let sessionReads = 0
    mockCollection.findOne.mockImplementation((filter: { deviceId?: string; sourceDeviceId?: string; state?: unknown; _id?: string }) => {
      if (filter.deviceId) return Promise.resolve({ ...mockDeviceRecord, deviceId: filter.deviceId })
      if (filter.sourceDeviceId) return Promise.resolve(null)
      if (filter._id === expiredHandoff._id) return Promise.resolve(expiredHandoff)
      if (filter.state) return Promise.resolve(null)
      sessionReads += 1
      if (sessionReads < 3) return Promise.resolve(session)
      const reconciledSession = { ...session }
      Reflect.deleteProperty(reconciledSession, 'activeHandoffId')
      return Promise.resolve(reconciledSession)
    })
    mockCollection.updateOne.mockResolvedValue({ matchedCount: 1, upsertedCount: 0 })
    vi.mocked(getMongoClient).mockResolvedValue({
      startSession: () => ({
        withTransaction: (operation: () => Promise<unknown>) => operation(),
        endSession: () => Promise.resolve()
      })
    } as never)

    const { app } = createApp(true)
    const response = await app.request('/api/connect/handoffs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-session' },
      body: JSON.stringify({ sourceDeviceId, targetDeviceId })
    })

    expect(response.status).toBe(201)
    expect(mockCollection.insertOne).toHaveBeenCalledOnce()
    expect(mockCollection.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ ownerDeviceId: sourceDeviceId, activeHandoffId: { $exists: false } }),
      expect.objectContaining({ $set: expect.objectContaining({ activeHandoffId: expect.any(String) }) }),
      expect.objectContaining({ session: expect.anything() })
    )
  })

  it('returns fresh conflict details when the atomic session lock no longer matches', async () => {
    const sourceDeviceId = 'mobile-device-12345678'
    const targetDeviceId = 'web-device-12345678'
    const session = {
      ownerDeviceId: sourceDeviceId,
      sessionId: 'session-1',
      revision: 9474,
      snapshot: {
        sessionId: 'session-1',
        revision: 9474,
        track: { id: 'song-1' },
        positionMs: 28_000,
        isPlaying: true,
        queue: [{ id: 'song-1' }],
        currentIndex: 0,
        shuffle: false,
        repeat: false,
        autoplay: true
      }
    }
    const concurrentHandoff = {
      _id: 'another-handoff-id',
      sourceDeviceId: 'other-source-123456',
      targetDeviceId: 'other-target-123456',
      state: 'PENDING',
      expiresAt: new Date(Date.now() + 60_000)
    }
    const concurrentSession = { ...session, revision: 9475, activeHandoffId: concurrentHandoff._id }
    let sessionReads = 0
    mockCollection.findOne.mockImplementation((filter: { deviceId?: string; sourceDeviceId?: string; state?: unknown; _id?: string }) => {
      if (filter.deviceId) return Promise.resolve({ ...mockDeviceRecord, deviceId: filter.deviceId })
      if (filter.sourceDeviceId) return Promise.resolve(null)
      if (filter._id === concurrentHandoff._id) return Promise.resolve(concurrentHandoff)
      if (filter.state) return Promise.resolve(null)
      sessionReads += 1
      return Promise.resolve(sessionReads < 3 ? session : concurrentSession)
    })
    mockCollection.updateOne.mockResolvedValue({ matchedCount: 0, modifiedCount: 0, upsertedCount: 0 })
    vi.mocked(getMongoClient).mockResolvedValue({
      startSession: () => ({
        withTransaction: (operation: () => Promise<unknown>) => operation(),
        endSession: () => Promise.resolve()
      })
    } as never)

    const { app } = createApp(true)
    const response = await app.request('/api/connect/handoffs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-session' },
      body: JSON.stringify({ sourceDeviceId, targetDeviceId })
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      success: false,
      code: 'ACTIVE_HANDOFF',
      details: {
        transactionRevision: 9474,
        currentRevision: 9475,
        currentOwnerDeviceId: sourceDeviceId,
        activeHandoffId: concurrentHandoff._id,
        activeHandoffState: 'PENDING',
        matchedCount: 0,
        modifiedCount: 0
      }
    })
  })

  it('commits the final position without replacing the original playback intent', async () => {
    const handoffId = 'e882c8d6-4aa3-4f4e-9205-c64ff382bc58'
    const sourceDeviceId = 'mobile-device-12345678'
    const originalSnapshot = {
      sessionId: 'session-1',
      revision: 4,
      track: { id: 'song-1', title: 'Chahun Main Ya Naa' },
      positionMs: 12_000,
      isPlaying: true,
      queue: [{ id: 'song-1', title: 'Chahun Main Ya Naa' }],
      currentIndex: 0,
      shuffle: false,
      repeat: false,
      autoplay: true
    }
    const handoff = {
      _id: handoffId,
      sourceDeviceId,
      targetDeviceId: 'web-device-12345678',
      baseRevision: 4,
      state: 'TARGET_READY',
      snapshot: originalSnapshot,
      playbackIntent: true,
      expiresAt: new Date(Date.now() + 60_000)
    }
    mockCollection.findOne.mockImplementation((filter: { deviceId?: string }) => Promise.resolve(
      filter.deviceId ? { ...mockDeviceRecord, deviceId: filter.deviceId } : handoff
    ))
    mockCollection.updateOne.mockResolvedValue({ matchedCount: 1, upsertedCount: 0 })
    mockCollection.findOneAndUpdate.mockImplementation((_filter, update) => Promise.resolve({
      ...handoff,
      ...update.$set
    }))
    vi.mocked(getMongoClient).mockResolvedValue({
      startSession: () => ({
        withTransaction: (operation: () => Promise<unknown>) => operation(),
        endSession: () => Promise.resolve()
      })
    } as never)

    const finalSnapshot = { ...originalSnapshot, positionMs: 28_000, isPlaying: false }
    const { app } = createApp(true)
    const response = await app.request(`/api/connect/handoffs/${handoffId}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-session' },
      body: JSON.stringify({ deviceId: sourceDeviceId, action: 'source-paused', snapshot: finalSnapshot })
    })

    expect(response.status).toBe(200)
    const result = (await response.json()).data
    expect(result.state).toBe('COMMITTED')
    expect(result.snapshot.positionMs).toBe(28_000)
    expect(result.snapshot.isPlaying).toBe(true)
    expect(result.playbackIntent).toBe(true)
    expect(result.sourcePausedAt).toBeDefined()
    expect(mockCollection.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ ownerDeviceId: sourceDeviceId, revision: 4 }),
      expect.objectContaining({ $set: expect.objectContaining({ ownerDeviceId: sourceDeviceId, revision: 5 }) }),
      expect.objectContaining({ session: expect.anything() })
    )
  })

  it('preserves a paused source intent while retaining the final seek position', () => {
    const snapshot = {
      sessionId: 'session-1',
      revision: 4,
      track: { id: 'song-1' },
      positionMs: 12_000,
      isPlaying: false,
      queue: [{ id: 'song-1' }],
      currentIndex: 0,
      shuffle: false,
      repeat: false,
      autoplay: true
    }

    const finalSnapshot = preservePlaybackIntent(snapshot, { ...snapshot, positionMs: 28_000, isPlaying: true })

    expect(finalSnapshot.positionMs).toBe(28_000)
    expect(finalSnapshot.isPlaying).toBe(false)
  })

  it('assigns ownership to the destination only after the started acknowledgement', async () => {
    const handoffId = 'e882c8d6-4aa3-4f4e-9205-c64ff382bc58'
    const sourceDeviceId = 'mobile-device-12345678'
    const targetDeviceId = 'web-device-12345678'
    const handoff = {
      _id: handoffId,
      sourceDeviceId,
      targetDeviceId,
      baseRevision: 4,
      state: 'COMMITTED',
      snapshot: {
        sessionId: 'session-1',
        revision: 5,
        track: { id: 'song-1' },
        positionMs: 28_000,
        isPlaying: true,
        queue: [{ id: 'song-1' }],
        currentIndex: 0,
        shuffle: false,
        repeat: false,
        autoplay: true
      },
      expiresAt: new Date(Date.now() + 60_000)
    }
    mockCollection.findOne.mockImplementation((filter: { deviceId?: string }) => Promise.resolve(
      filter.deviceId ? { ...mockDeviceRecord, deviceId: filter.deviceId } : handoff
    ))
    mockCollection.updateOne.mockResolvedValue({ matchedCount: 1, upsertedCount: 0 })
    mockCollection.findOneAndUpdate.mockImplementation((_filter, update) => Promise.resolve({
      ...handoff,
      ...update.$set
    }))
    vi.mocked(getMongoClient).mockResolvedValue({
      startSession: () => ({
        withTransaction: (operation: () => Promise<unknown>) => operation(),
        endSession: () => Promise.resolve()
      })
    } as never)

    const { app } = createApp(true)
    const response = await app.request(`/api/connect/handoffs/${handoffId}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-session' },
      body: JSON.stringify({ deviceId: targetDeviceId, action: 'started' })
    })

    expect(response.status).toBe(200)
    expect((await response.json()).data.state).toBe('STARTED')
    expect(mockCollection.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ ownerDeviceId: sourceDeviceId, revision: 5, activeHandoffId: handoffId }),
      expect.objectContaining({
        $set: expect.objectContaining({ ownerDeviceId: targetDeviceId, revision: 6, snapshot: expect.objectContaining({ revision: 6 }) }),
        $unset: { activeHandoffId: '' }
      }),
      expect.objectContaining({ session: expect.anything() })
    )
  })

  it('restores the source owner and final snapshot when destination start fails', async () => {
    const handoffId = 'e882c8d6-4aa3-4f4e-9205-c64ff382bc58'
    const sourceDeviceId = 'mobile-device-12345678'
    const targetDeviceId = 'web-device-12345678'
    const snapshot = {
      sessionId: 'session-1',
      revision: 5,
      track: { id: 'song-1' },
      positionMs: 28_000,
      isPlaying: true,
      queue: [{ id: 'song-1' }],
      currentIndex: 0,
      shuffle: false,
      repeat: false,
      autoplay: true
    }
    const handoff = {
      _id: handoffId,
      sourceDeviceId,
      targetDeviceId,
      baseRevision: 4,
      state: 'COMMITTED',
      snapshot,
      playbackIntent: true,
      expiresAt: new Date(Date.now() + 60_000)
    }
    mockCollection.findOne.mockImplementation((filter: { deviceId?: string }) => Promise.resolve(
      filter.deviceId ? { ...mockDeviceRecord, deviceId: filter.deviceId } : handoff
    ))
    mockCollection.updateOne.mockResolvedValue({ matchedCount: 1, upsertedCount: 0 })
    mockCollection.findOneAndUpdate.mockImplementation((_filter, update) => Promise.resolve({
      ...handoff,
      ...update.$set
    }))
    vi.mocked(getMongoClient).mockResolvedValue({
      startSession: () => ({
        withTransaction: (operation: () => Promise<unknown>) => operation(),
        endSession: () => Promise.resolve()
      })
    } as never)

    const { app } = createApp(true)
    const response = await app.request(`/api/connect/handoffs/${handoffId}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-session' },
      body: JSON.stringify({ deviceId: targetDeviceId, action: 'failed', failureReason: 'PLAYBACK_START_FAILED' })
    })

    expect(response.status).toBe(200)
    const result = (await response.json()).data
    expect(result.state).toBe('FAILED')
    expect(result.ownerRestored).toBe(true)
    expect(mockCollection.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ ownerDeviceId: sourceDeviceId, revision: 5, activeHandoffId: handoffId }),
      expect.objectContaining({
        $set: expect.objectContaining({
          revision: 6,
          snapshot: expect.objectContaining({ positionMs: 28_000, isPlaying: true })
        }),
        $unset: { activeHandoffId: '' }
      }),
      expect.objectContaining({ session: expect.anything() })
    )
  })

  it('returns accepted outgoing handoffs from the source polling endpoint', async () => {
    const accepted = {
      _id: 'e882c8d6-4aa3-4f4e-9205-c64ff382bc58',
      sourceDeviceId: 'mobile-device-12345678',
      targetDeviceId: 'web-device-12345678',
      state: 'ACCEPTED',
      expiresAt: new Date(Date.now() + 60_000)
    }
    mockCollection.findOne.mockResolvedValue(accepted)

    const { app } = createApp(true)
    const response = await app.request('/api/connect/handoffs/active?deviceId=mobile-device-12345678', {
      headers: { Authorization: 'Bearer valid-session' }
    })

    expect(response.status).toBe(200)
    expect((await response.json()).data.state).toBe('ACCEPTED')
  })
})