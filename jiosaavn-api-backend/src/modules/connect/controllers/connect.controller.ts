import { randomUUID } from 'node:crypto'
import { ObjectId } from 'mongodb'
import { OpenAPIHono } from '@hono/zod-openapi'
import { getCookie } from 'hono/cookie'
import { z } from 'zod'
import type { Context } from 'hono'
import { getDatabase, getMongoClient } from '#common/database'
import type { Routes } from '#common/types'
import { AuthService } from '#modules/auth/services'

const SESSION_COOKIE = 'jiosaavn_session'
const getRequestSessionToken = (ctx: Context) => {
  const headerValue = ctx.req.header('Authorization')
  if (headerValue?.startsWith('Bearer ')) return headerValue.slice('Bearer '.length).trim()
  return getCookie(ctx, SESSION_COOKIE)
}
const deviceIdModel = z.string().min(8).max(128)
const deviceNameModel = z.string().trim().min(1).max(48)
const trackModel = z.object({
  id: z.union([z.string(), z.number()]).transform(String).pipe(z.string().min(1).max(128)),
  title: z.string().max(250).optional(),
  name: z.string().max(250).optional(),
  artist: z.string().max(250).optional(),
  subtitle: z.string().max(500).optional(),
  image: z.string().max(2048).nullable().optional(),
  album: z.string().max(250).optional(),
  duration: z.union([z.number(), z.string()]).optional(),
  language: z.string().max(64).optional(),
  queueSource: z.string().max(32).optional()
})
const snapshotModel = z.object({
  sessionId: z.string().min(1).max(128),
  revision: z.number().int().nonnegative(),
  track: trackModel.nullable(),
  positionMs: z.number().int().min(0).max(86_400_000),
  isPlaying: z.boolean(),
  queue: z.array(trackModel),
  currentIndex: z.number().int().min(-1),
  shuffle: z.boolean(),
  repeat: z.union([z.boolean(), z.string()]),
  autoplay: z.boolean(),
  source: z.string().max(128).optional(),
  playbackSource: z.string().max(128).optional()
})
const handoffIdModel = z.string().uuid()

type Device = {
  userId: ObjectId
  deviceId: string
  name: string
  platform: 'web' | 'android' | 'other'
  createdAt: Date
  lastSeenAt: Date
  lastActiveAt: Date
  enabled: boolean
  allowReceiving: boolean
  revokedAt?: Date
}
type Snapshot = z.infer<typeof snapshotModel>
type HandoffState = 'PENDING' | 'ACCEPTED' | 'TARGET_READY' | 'COMMITTED' | 'STARTED' | 'CANCELLED' | 'FAILED' | 'EXPIRED'
type HandoffFailureReason = 'PREPARATION_FAILED' | 'PLAYBACK_START_FAILED' | 'SOURCE_PAUSE_FAILED' | 'NETWORK_TIMEOUT' | 'DEVICE_UNAVAILABLE' | 'UNKNOWN'
type Handoff = {
  _id: string
  userId: ObjectId
  sourceDeviceId: string
  targetDeviceId: string
  baseRevision: number
  state: HandoffState
  snapshot: Snapshot
  playbackIntent?: boolean
  createdAt: Date
  updatedAt: Date
  expiresAt: Date
  acceptedAt?: Date
  targetReadyAt?: Date
  sourcePausedAt?: Date
  startedAt?: Date
  failedAt?: Date
  failureReason?: HandoffFailureReason
  error?: string
  ownerRestored?: boolean
}

const activeHandoffStates: HandoffState[] = ['PENDING', 'ACCEPTED', 'TARGET_READY', 'COMMITTED']

export const preservePlaybackIntent = (intentSnapshot: Snapshot, finalSnapshot: Snapshot): Snapshot => ({
  ...finalSnapshot,
  isPlaying: intentSnapshot.isPlaying
})

const logHandoffTransition = (
  handoff: Pick<Handoff, '_id' | 'sourceDeviceId' | 'targetDeviceId'>,
  operation: string,
  previousState: HandoffState | null,
  nextState: HandoffState,
  reason?: string
) => {
  const entry = {
    operationId: handoff._id,
    timestamp: new Date().toISOString(),
    operation,
    sourceDeviceId: handoff.sourceDeviceId,
    destinationDeviceId: handoff.targetDeviceId,
    previousState,
    nextState,
    ...(reason ? { reason } : {})
  }
  const serialized = JSON.stringify(entry)
  if (reason) console.warn(`[connect-handoff] ${serialized}`)
  else console.info(`[connect-handoff] ${serialized}`)
}

export const getConnectDeviceStatus = (date: Date, now = Date.now()) => {
  const age = now - date.getTime()
  return age < 75_000 ? 'online' : age < 86_400_000 ? 'recently-active' : 'offline'
}

export const HANDOFF_TRANSITIONS: Record<string, HandoffState[]> = {
  accept: ['PENDING'],
  decline: ['PENDING', 'ACCEPTED', 'TARGET_READY'],
  ready: ['ACCEPTED'],
  'source-paused': ['TARGET_READY'],
  started: ['COMMITTED'],
  failed: ['PENDING', 'ACCEPTED', 'TARGET_READY', 'COMMITTED']
}

export const isAllowedHandoffTransition = (action: string, state: HandoffState) => HANDOFF_TRANSITIONS[action]?.includes(state) || false

const presentDevice = (device: Device, currentDeviceId: string, playbackOwnerId?: string) => {
  const status = getConnectDeviceStatus(device.lastSeenAt)
  return {
    deviceId: device.deviceId,
    name: device.name,
    platform: device.platform,
    createdAt: device.createdAt.toISOString(),
    lastSeenAt: device.lastSeenAt.toISOString(),
    lastActiveAt: device.lastActiveAt.toISOString(),
    enabled: device.enabled,
    allowReceiving: device.allowReceiving,
    status,
    isCurrent: device.deviceId === currentDeviceId,
    isPlaybackOwner: device.deviceId === playbackOwnerId,
    available: device.deviceId !== currentDeviceId && status === 'online' && device.enabled && device.allowReceiving
  }
}

export class ConnectController implements Routes {
  public controller = new OpenAPIHono()
  private readonly authService: Pick<AuthService, 'getUserBySession'>

  constructor(authService: Pick<AuthService, 'getUserBySession'> = new AuthService()) {
    this.authService = authService
  }

  private async cancelDeviceHandoffs(userId: ObjectId, deviceId: string, error: string, now = new Date()) {
    const database = await getDatabase()
    const handoffs = database.collection<Handoff>('connect_handoffs')
    const affected = await handoffs.find({
      userId,
      $or: [{ sourceDeviceId: deviceId }, { targetDeviceId: deviceId }],
      state: { $in: ['PENDING', 'ACCEPTED', 'TARGET_READY', 'COMMITTED'] }
    }).toArray()

    for (const handoff of affected) {
      const transaction = (await getMongoClient()).startSession()
      let cancelled: Handoff | null = null
      let ownerRestored = false
      try {
        await transaction.withTransaction(async () => {
          const current = await handoffs.findOne({ _id: handoff._id, userId, state: handoff.state }, { session: transaction })
          if (!current) return
          const sessions = database.collection<{ ownerDeviceId: string; revision: number; activeHandoffId?: string }>('connect_sessions')
          const playback = await sessions.findOne({ userId }, { session: transaction })
          if (
            current.state === 'COMMITTED' &&
            playback?.ownerDeviceId === current.targetDeviceId &&
            playback.revision === current.baseRevision + 1
          ) {
            const restoredRevision = playback.revision + 1
            const rollback = await sessions.updateOne(
              {
                userId,
                ownerDeviceId: current.targetDeviceId,
                revision: playback.revision,
                $or: [{ activeHandoffId: current._id }, { activeHandoffId: { $exists: false } }]
              },
              {
                $set: {
                  ownerDeviceId: current.sourceDeviceId,
                  revision: restoredRevision,
                  snapshot: {
                    ...current.snapshot,
                    isPlaying: current.playbackIntent ?? current.snapshot.isPlaying,
                    revision: restoredRevision
                  },
                  updatedAt: now
                },
                $unset: { activeHandoffId: '' }
              },
              { session: transaction }
            )
            ownerRestored = rollback.matchedCount > 0
          } else ownerRestored = playback?.ownerDeviceId === current.sourceDeviceId
          await sessions.updateOne(
            { userId, activeHandoffId: current._id },
            { $unset: { activeHandoffId: '' } },
            { session: transaction }
          )
          cancelled = await handoffs.findOneAndUpdate(
            { _id: current._id, userId, state: current.state },
            { $set: { state: 'CANCELLED', updatedAt: now, error, ownerRestored } },
            { session: transaction, returnDocument: 'after' }
          )
        })
      } finally {
        await transaction.endSession()
      }
      if (!cancelled) continue
      logHandoffTransition(cancelled, 'device-cancelled', handoff.state, 'CANCELLED', error)
    }
  }

  public initRoutes() {
    this.controller.post('/connect/devices/register', async (ctx) => {
      const token = getRequestSessionToken(ctx)
      const user = await this.authService.getUserBySession(token)
      const input = z.object({ deviceId: deviceIdModel, name: deviceNameModel, platform: z.enum(['web', 'android', 'other']) }).safeParse(await ctx.req.json().catch(() => null))
      if (!input.success) return ctx.json({ success: false, message: 'Invalid device registration' }, 400)
      const database = await getDatabase()
      const userId = new ObjectId(user.id)
      const devices = database.collection<Device>('connect_devices')
      const existing = await devices.findOne({ userId, deviceId: input.data.deviceId })
      if (existing?.revokedAt) return ctx.json({ success: false, message: 'This device registration was revoked' }, 403)
      const now = new Date()
      await devices.updateOne(
        { userId, deviceId: input.data.deviceId },
        { $set: { platform: input.data.platform, lastSeenAt: now, lastActiveAt: now }, $setOnInsert: { name: input.data.name, createdAt: now, enabled: true, allowReceiving: true } },
        { upsert: true }
      )
      const device = await devices.findOne({ userId, deviceId: input.data.deviceId })
      return ctx.json({ success: true, data: presentDevice(device!, input.data.deviceId) })
    })

    this.controller.get('/connect/devices', async (ctx) => {
      const token = getRequestSessionToken(ctx)
      const user = await this.authService.getUserBySession(token)
      const currentDeviceId = ctx.req.query('deviceId') || ''
      if (!deviceIdModel.safeParse(currentDeviceId).success) return ctx.json({ success: false, message: 'Invalid device ID' }, 400)
      const database = await getDatabase()
      const userId = new ObjectId(user.id)
      const [devices, session] = await Promise.all([
        database.collection<Device>('connect_devices').find({ userId, revokedAt: { $exists: false } }).sort({ lastSeenAt: -1 }).toArray(),
        database.collection<{ ownerDeviceId: string; sessionId: string; revision: number; snapshot: Snapshot }>('connect_sessions').findOne({ userId })
      ])
      return ctx.json({
        success: true,
        data: {
          devices: devices.map((device) => presentDevice(device, currentDeviceId, session?.ownerDeviceId)),
          session: session ? { ownerDeviceId: session.ownerDeviceId, sessionId: session.sessionId, revision: session.revision, snapshot: session.snapshot } : null,
          refreshedAt: new Date().toISOString()
        }
      })
    })

    this.controller.post('/connect/devices/heartbeat', async (ctx) => {
      const token = getRequestSessionToken(ctx)
      const user = await this.authService.getUserBySession(token)
      const input = z.object({ deviceId: deviceIdModel }).safeParse(await ctx.req.json().catch(() => null))
      if (!input.success) return ctx.json({ success: false, message: 'Invalid heartbeat' }, 400)
      const now = new Date()
      const result = await (await getDatabase()).collection<Device>('connect_devices').updateOne(
        { userId: new ObjectId(user.id), deviceId: input.data.deviceId, revokedAt: { $exists: false } },
        { $set: { lastSeenAt: now, lastActiveAt: now } }
      )
      if (!result.matchedCount) return ctx.json({ success: false, message: 'Device is not registered or was revoked' }, 404)
      return ctx.json({ success: true, data: { lastSeenAt: now.toISOString() } })
    })

    this.controller.patch('/connect/devices/:deviceId', async (ctx) => {
      const token = getRequestSessionToken(ctx)
      const user = await this.authService.getUserBySession(token)
      const deviceId = deviceIdModel.safeParse(ctx.req.param('deviceId'))
      const body = await ctx.req.json().catch(() => null) as unknown
      if (!deviceId.success || !body || typeof body !== 'object') return ctx.json({ success: false, message: 'Invalid device update' }, 400)
      const input = z.object({ name: deviceNameModel.optional(), enabled: z.boolean().optional(), allowReceiving: z.boolean().optional() }).strict().safeParse(body)
      if (!input.success || !Object.keys(input.data).length) return ctx.json({ success: false, message: 'Invalid device update' }, 400)
      const result = await (await getDatabase()).collection<Device>('connect_devices').updateOne(
        { userId: new ObjectId(user.id), deviceId: deviceId.data, revokedAt: { $exists: false } }, { $set: input.data }
      )
      if (!result.matchedCount) return ctx.json({ success: false, message: 'Device not found' }, 404)
      if (input.data.enabled === false || input.data.allowReceiving === false) {
        await this.cancelDeviceHandoffs(new ObjectId(user.id), deviceId.data, 'Device availability was disabled')
      }
      const device = await (await getDatabase()).collection<Device>('connect_devices').findOne({ userId: new ObjectId(user.id), deviceId: deviceId.data })
      return ctx.json({ success: true, data: presentDevice(device!, deviceId.data) })
    })

    this.controller.delete('/connect/devices/:deviceId', async (ctx) => {
      const token = getRequestSessionToken(ctx)
      const user = await this.authService.getUserBySession(token)
      const deviceId = deviceIdModel.safeParse(ctx.req.param('deviceId'))
      if (!deviceId.success) return ctx.json({ success: false, message: 'Invalid device ID' }, 400)
      const database = await getDatabase()
      const userId = new ObjectId(user.id)
      const currentOwner = await database.collection('connect_sessions').findOne({ userId, ownerDeviceId: deviceId.data })
      if (currentOwner) return ctx.json({ success: false, message: 'Move playback before removing its current owner device' }, 409)
      const now = new Date()
      const result = await database.collection<Device>('connect_devices').updateOne(
        { userId, deviceId: deviceId.data, revokedAt: { $exists: false } },
        { $set: { revokedAt: now, enabled: false, allowReceiving: false } }
      )
      if (!result.matchedCount) return ctx.json({ success: false, message: 'Device not found' }, 404)
      await this.cancelDeviceHandoffs(userId, deviceId.data, 'Device registration revoked', now)
      return ctx.json({ success: true, data: { deviceId: deviceId.data, revoked: true } })
    })

    this.controller.put('/connect/session', async (ctx) => {
      const token = getRequestSessionToken(ctx)
      const user = await this.authService.getUserBySession(token)
      const input = z.object({ deviceId: deviceIdModel, snapshot: snapshotModel, claim: z.boolean().optional() }).safeParse(await ctx.req.json().catch(() => null))
      if (!input.success) return ctx.json({ success: false, message: 'Invalid playback snapshot' }, 400)
      const database = await getDatabase()
      const userId = new ObjectId(user.id)
      const device = await database.collection<Device>('connect_devices').findOne({ userId, deviceId: input.data.deviceId, revokedAt: { $exists: false }, enabled: true })
      if (!device) return ctx.json({ success: false, message: 'This device is unavailable for playback sync' }, 403)
      const sessions = database.collection<{
        userId: ObjectId
        ownerDeviceId: string
        revision: number
        snapshot?: Snapshot
        sessionId?: string
        activeHandoffId?: string
        createdAt?: Date
        updatedAt?: Date
      }>('connect_sessions')
      const current = await sessions.findOne({ userId })
      const activeHandoff = await database.collection<Handoff>('connect_handoffs').findOne({
        userId,
        state: { $in: activeHandoffStates },
        expiresAt: { $gt: new Date() }
      })
      if (activeHandoff) {
        return ctx.json({
          success: false,
          message: 'Playback is locked while a handoff is in progress',
          code: 'HANDOFF_IN_PROGRESS',
          details: { handoffId: activeHandoff._id, state: activeHandoff.state }
        }, 409)
      }
      if (current?.activeHandoffId) {
        return ctx.json({
          success: false,
          message: 'Playback is locked by an unreconciled handoff',
          code: 'STALE_HANDOFF_LOCK',
          details: { handoffId: current.activeHandoffId }
        }, 409)
      }
      if (current && current.ownerDeviceId !== input.data.deviceId) {
        if (!input.data.claim) {
          return ctx.json({
            success: false,
            message: 'An explicit local playback claim is required to change ownership',
            code: 'OWNERSHIP_CLAIM_REQUIRED',
            details: { ownerDeviceId: current.ownerDeviceId, revision: current.revision }
          }, 409)
        }
        const ownerDevice = await database.collection<Device>('connect_devices').findOne({ userId, deviceId: current.ownerDeviceId })
        const ownerStatus = ownerDevice ? getConnectDeviceStatus(ownerDevice.lastSeenAt) : 'offline'
        if (!input.data.snapshot.isPlaying) {
          return ctx.json({
            success: false,
            message: 'A paused remote snapshot cannot claim playback ownership',
            code: 'PAUSED_PLAYBACK_CANNOT_CLAIM',
            details: { ownerDeviceId: current.ownerDeviceId, revision: current.revision }
          }, 409)
        }
        if (ownerStatus === 'online' && current.snapshot?.isPlaying) {
          return ctx.json({
            success: false,
            message: 'Playback is owned by another active device',
            code: 'PLAYBACK_OWNED_BY_ACTIVE_DEVICE',
            details: { ownerDeviceId: current.ownerDeviceId, revision: current.revision }
          }, 409)
        }
      }
      if (!current && input.data.snapshot.track && !input.data.snapshot.isPlaying) {
        return ctx.json({
          success: false,
          message: 'A paused remote snapshot cannot establish playback ownership',
          code: 'PAUSED_PLAYBACK_CANNOT_CLAIM'
        }, 409)
      }
      const revision = (current?.revision ?? -1) + 1
      const snapshot = { ...input.data.snapshot, revision }
      if (current) {
        const result = await sessions.updateOne(
          { userId, ownerDeviceId: current.ownerDeviceId, revision: current.revision, activeHandoffId: { $exists: false } },
          { $set: { ownerDeviceId: input.data.deviceId, sessionId: input.data.snapshot.sessionId, revision, snapshot, updatedAt: new Date() } }
        )
        if (!result.matchedCount) return ctx.json({
          success: false,
          message: 'Playback changed on another device',
          code: 'PLAYBACK_REVISION_CHANGED',
          details: { expectedRevision: current.revision }
        }, 409)
      } else {
        try {
          await sessions.insertOne({ userId, ownerDeviceId: input.data.deviceId, sessionId: input.data.snapshot.sessionId, revision, snapshot, createdAt: new Date(), updatedAt: new Date() })
        } catch (error) {
          if (typeof error === 'object' && error !== null && 'code' in error && error.code === 11000) {
            return ctx.json({
              success: false,
              message: 'Playback changed on another device',
              code: 'PLAYBACK_REVISION_CHANGED',
              details: { expectedRevision: null }
            }, 409)
          }
          throw error
        }
      }
      return ctx.json({ success: true, data: { ownerDeviceId: input.data.deviceId, revision } })
    })

    this.controller.post('/connect/handoffs', async (ctx) => {
      const token = getRequestSessionToken(ctx)
      const user = await this.authService.getUserBySession(token)
      const input = z.object({ sourceDeviceId: deviceIdModel, targetDeviceId: deviceIdModel }).safeParse(await ctx.req.json().catch(() => null))
      if (!input.success) return ctx.json({ success: false, message: 'Invalid handoff request' }, 400)
      const database = await getDatabase()
      const userId = new ObjectId(user.id)
      const [source, target, session] = await Promise.all([
        database.collection<Device>('connect_devices').findOne({ userId, deviceId: input.data.sourceDeviceId, revokedAt: { $exists: false }, enabled: true }),
        database.collection<Device>('connect_devices').findOne({ userId, deviceId: input.data.targetDeviceId, revokedAt: { $exists: false }, enabled: true, allowReceiving: true }),
        database.collection<{ ownerDeviceId: string; revision: number; snapshot: Snapshot }>('connect_sessions').findOne({ userId })
      ])
      if (source?.deviceId === target?.deviceId) return ctx.json({ success: false, message: 'Choose another device' }, 400)
      if (!source || !target || getConnectDeviceStatus(target.lastSeenAt) !== 'online') {
        return ctx.json({
          success: false,
          message: 'Target device is not eligible to receive playback',
          code: 'DEVICE_UNAVAILABLE',
          details: { sourceDeviceId: input.data.sourceDeviceId, targetDeviceId: input.data.targetDeviceId }
        }, 409)
      }
      if (!session || !session.snapshot?.track) {
        return ctx.json({ success: false, message: 'There is no transferable playback session on this device', code: 'NO_TRANSFERABLE_PLAYBACK' }, 409)
      }
      const handoffs = database.collection<Handoff>('connect_handoffs')
      const activeFilter = { userId, sourceDeviceId: source.deviceId, targetDeviceId: target.deviceId, state: { $in: activeHandoffStates }, expiresAt: { $gt: new Date() } }
      const existing = await handoffs.findOne(activeFilter)
      if (existing) return ctx.json({ success: true, data: existing })
      const now = new Date()
      const mongoSession = (await getMongoClient()).startSession()
      let outcome: { handoff: Handoff; created: boolean } | undefined
      let lockConflict: { reason: string; details: Record<string, unknown> } | undefined
      let lockOperationId: string | undefined
      try {
        outcome = await mongoSession.withTransaction(async () => {
          const currentHandoff = await handoffs.findOne({
            userId,
            state: { $in: activeHandoffStates },
            expiresAt: { $gt: new Date() }
          }, { session: mongoSession })
          if (currentHandoff) {
            if (currentHandoff.sourceDeviceId === source.deviceId && currentHandoff.targetDeviceId === target.deviceId) {
              return { handoff: currentHandoff, created: false }
            }
            lockConflict = {
              reason: 'ACTIVE_HANDOFF',
              details: {
                activeHandoffId: currentHandoff._id,
                activeHandoffState: currentHandoff.state,
                activeHandoffExpiresAt: currentHandoff.expiresAt.toISOString(),
                sourceDeviceId: currentHandoff.sourceDeviceId,
                destinationDeviceId: currentHandoff.targetDeviceId
              }
            }
            throw new Error('Another playback handoff is already active')
          }

          const sessions = database.collection<{
            userId: ObjectId
            ownerDeviceId: string
            revision: number
            snapshot?: Snapshot
            sessionId?: string
            activeHandoffId?: string
          }>('connect_sessions')
          let currentSession = await sessions.findOne({ userId }, { session: mongoSession })
          if (currentSession?.activeHandoffId) {
            const staleHandoff = await handoffs.findOne({ _id: currentSession.activeHandoffId, userId }, { session: mongoSession })
            const staleExpired = !staleHandoff || !activeHandoffStates.includes(staleHandoff.state) || staleHandoff.expiresAt <= new Date()
            if (!staleExpired && staleHandoff) {
              lockConflict = {
                reason: 'ACTIVE_HANDOFF',
                details: {
                  activeHandoffId: staleHandoff._id,
                  activeHandoffState: staleHandoff.state,
                  activeHandoffExpiresAt: staleHandoff.expiresAt.toISOString(),
                  sourceDeviceId: staleHandoff.sourceDeviceId,
                  destinationDeviceId: staleHandoff.targetDeviceId
                }
              }
              throw new Error('Another playback handoff is already active')
            }

            let ownerRestored = currentSession.ownerDeviceId === staleHandoff?.sourceDeviceId
            if (
              staleHandoff?.state === 'COMMITTED' &&
              currentSession.ownerDeviceId === staleHandoff.targetDeviceId &&
              currentSession.revision === staleHandoff.baseRevision + 1
            ) {
              const restoredRevision = currentSession.revision + 1
              const rollback = await sessions.updateOne(
                {
                  userId,
                  ownerDeviceId: staleHandoff.targetDeviceId,
                  revision: currentSession.revision,
                  activeHandoffId: staleHandoff._id
                },
                {
                  $set: {
                    ownerDeviceId: staleHandoff.sourceDeviceId,
                    revision: restoredRevision,
                    snapshot: {
                      ...staleHandoff.snapshot,
                      isPlaying: staleHandoff.playbackIntent ?? staleHandoff.snapshot.isPlaying,
                      revision: restoredRevision
                    },
                    updatedAt: new Date()
                  },
                  $unset: { activeHandoffId: '' }
                },
                { session: mongoSession }
              )
              ownerRestored = rollback.matchedCount > 0
            }
            if (staleHandoff && activeHandoffStates.includes(staleHandoff.state) && staleExpired) {
              const expiredAt = new Date()
              await handoffs.updateOne(
                { _id: staleHandoff._id, userId, state: staleHandoff.state },
                {
                  $set: {
                    state: 'EXPIRED',
                    updatedAt: expiredAt,
                    failedAt: expiredAt,
                    failureReason: 'NETWORK_TIMEOUT',
                    error: 'The request expired before playback was confirmed',
                    ownerRestored
                  }
                },
                { session: mongoSession }
              )
              logHandoffTransition(staleHandoff, 'reconciled-expired', staleHandoff.state, 'EXPIRED')
            }
            await sessions.updateOne(
              { userId, activeHandoffId: currentSession.activeHandoffId },
              { $unset: { activeHandoffId: '' }, $set: { updatedAt: new Date() } },
              { session: mongoSession }
            )
            currentSession = await sessions.findOne({ userId }, { session: mongoSession })
          }
          if (!currentSession?.snapshot?.track || currentSession.ownerDeviceId !== source.deviceId) {
            lockConflict = {
              reason: 'PLAYBACK_OWNERSHIP_CHANGED',
              details: {
                expectedOwnerDeviceId: source.deviceId,
                currentOwnerDeviceId: currentSession?.ownerDeviceId ?? null,
                sessionId: currentSession?.sessionId ?? null,
                currentRevision: currentSession?.revision ?? null
              }
            }
            throw new Error('Playback ownership changed; refresh and try again')
          }

          const handoff: Handoff = {
            _id: randomUUID(),
            userId,
            sourceDeviceId: source.deviceId,
            targetDeviceId: target.deviceId,
            baseRevision: currentSession.revision,
            state: 'PENDING',
            snapshot: currentSession.snapshot,
            playbackIntent: currentSession.snapshot.isPlaying,
            createdAt: now,
            updatedAt: now,
            expiresAt: new Date(now.getTime() + 120_000)
          }
          lockOperationId = handoff._id
          const referencedHandoff = currentSession.activeHandoffId
            ? await handoffs.findOne({ _id: currentSession.activeHandoffId, userId }, { session: mongoSession })
            : null
          console.info(`[connect-handoff-lock] ${JSON.stringify({
            operationId: handoff._id,
            phase: 'before',
            userId: userId.toHexString(),
            sessionId: currentSession.sessionId,
            sourceDeviceId: source.deviceId,
            destinationDeviceId: target.deviceId,
            clientExpectedRevision: null,
            storedRevision: currentSession.revision,
            storedRevisionType: typeof currentSession.revision,
            ownerDeviceId: currentSession.ownerDeviceId,
            activeHandoffId: currentSession.activeHandoffId ?? null,
            referencedHandoffState: referencedHandoff?.state ?? null,
            referencedHandoffExpiresAt: referencedHandoff?.expiresAt?.toISOString() ?? null,
            filter: { ownerDeviceId: source.deviceId, activeHandoffIdAbsent: true, revisionIsNotCompared: true }
          })}`)
          const locked = await database.collection('connect_sessions').updateOne(
            { userId, ownerDeviceId: source.deviceId, activeHandoffId: { $exists: false } },
            { $set: { activeHandoffId: handoff._id } },
            { session: mongoSession }
          )
          if (!locked.matchedCount) {
            const latestSession = await database.collection<{
              ownerDeviceId: string
              revision: number
              sessionId?: string
              activeHandoffId?: string
            }>('connect_sessions').findOne({ userId }, { session: mongoSession })
            const latestHandoff = latestSession?.activeHandoffId
              ? await handoffs.findOne({ _id: latestSession.activeHandoffId, userId }, { session: mongoSession })
              : null
            const failedConditions = [
              ...(latestSession?.ownerDeviceId !== source.deviceId ? ['owner_device_mismatch'] : []),
              ...(latestSession && Object.prototype.hasOwnProperty.call(latestSession, 'activeHandoffId') ? ['active_handoff_id_present'] : [])
            ]
            const reason = failedConditions.includes('active_handoff_id_present')
              ? latestHandoff && activeHandoffStates.includes(latestHandoff.state) && latestHandoff.expiresAt > new Date()
                ? 'ACTIVE_HANDOFF'
                : 'STALE_HANDOFF_LOCK'
              : failedConditions.includes('owner_device_mismatch')
                ? 'PLAYBACK_OWNERSHIP_CHANGED'
                : 'SESSION_LOCK_CONFLICT'
            lockConflict = {
              reason,
              details: {
                failedConditions,
                clientExpectedRevision: null,
                transactionRevision: currentSession.revision,
                transactionRevisionType: typeof currentSession.revision,
                currentRevision: latestSession?.revision ?? null,
                currentRevisionType: latestSession ? typeof latestSession.revision : null,
                revisionChangedDuringOperation: latestSession?.revision !== currentSession.revision,
                sessionId: latestSession?.sessionId ?? currentSession.sessionId ?? null,
                currentOwnerDeviceId: latestSession?.ownerDeviceId ?? null,
                sourceDeviceId: source.deviceId,
                destinationDeviceId: target.deviceId,
                activeHandoffId: latestSession?.activeHandoffId ?? null,
                activeHandoffState: latestHandoff?.state ?? null,
                activeHandoffExpiresAt: latestHandoff?.expiresAt?.toISOString() ?? null,
                matchedCount: locked.matchedCount,
                modifiedCount: locked.modifiedCount
              }
            }
            console.warn(`[connect-handoff-lock] ${JSON.stringify({ operationId: handoff._id, phase: 'after', ...lockConflict })}`)
            throw new Error('Playback changed while creating the handoff')
          }
          console.info(`[connect-handoff-lock] ${JSON.stringify({
            operationId: handoff._id,
            phase: 'after',
            matchedCount: locked.matchedCount,
            modifiedCount: locked.modifiedCount,
            storedRevision: currentSession.revision,
            storedRevisionType: typeof currentSession.revision,
            activeHandoffId: handoff._id
          })}`)
          await handoffs.insertOne(handoff, { session: mongoSession })
          return { handoff, created: true }
        })
      } catch (error) {
        if (error instanceof Error && error.message === 'Playback changed while creating the handoff') {
          const actualSession = await database.collection<{
            ownerDeviceId: string
            revision: number
            sessionId?: string
            activeHandoffId?: string
          }>('connect_sessions').findOne({ userId })
          const actualHandoff = actualSession?.activeHandoffId
            ? await handoffs.findOne({ _id: actualSession.activeHandoffId, userId })
            : null
          const failedConditions = [
            ...(actualSession?.ownerDeviceId !== source.deviceId ? ['owner_device_mismatch'] : []),
            ...(actualSession && Object.prototype.hasOwnProperty.call(actualSession, 'activeHandoffId') ? ['active_handoff_id_present'] : [])
          ]
          const reason = failedConditions.includes('active_handoff_id_present')
            ? actualHandoff && activeHandoffStates.includes(actualHandoff.state) && actualHandoff.expiresAt > new Date()
              ? 'ACTIVE_HANDOFF'
              : 'STALE_HANDOFF_LOCK'
            : failedConditions.includes('owner_device_mismatch')
              ? 'PLAYBACK_OWNERSHIP_CHANGED'
              : 'SESSION_LOCK_CONFLICT'
          const transactionRevision = lockConflict?.details.transactionRevision
          lockConflict = {
            reason,
            details: {
              ...lockConflict?.details,
              failedConditions,
              clientExpectedRevision: null,
              transactionRevision: transactionRevision ?? null,
              currentRevision: actualSession?.revision ?? null,
              currentRevisionType: actualSession ? typeof actualSession.revision : null,
              revisionChangedDuringOperation: actualSession?.revision !== transactionRevision,
              sessionId: actualSession?.sessionId ?? null,
              currentOwnerDeviceId: actualSession?.ownerDeviceId ?? null,
              sourceDeviceId: source.deviceId,
              destinationDeviceId: target.deviceId,
              activeHandoffId: actualSession?.activeHandoffId ?? null,
              activeHandoffState: actualHandoff?.state ?? null,
              activeHandoffExpiresAt: actualHandoff?.expiresAt?.toISOString() ?? null
            }
          }
          console.warn(`[connect-handoff-lock] ${JSON.stringify({ operationId: lockOperationId, phase: 'after_abort_fresh_read', ...lockConflict })}`)
        }
        if (error instanceof Error && (
          error.message === 'Playback ownership changed; refresh and try again' ||
          error.message === 'Playback changed while creating the handoff' ||
          error.message === 'Another playback handoff is already active'
        )) {
          return ctx.json({
            success: false,
            message: error.message,
            code: lockConflict?.reason ?? 'PLAYBACK_OWNERSHIP_CHANGED',
            details: lockConflict?.details
          }, 409)
        }
        throw error
      } finally {
        await mongoSession.endSession()
      }
      if (!outcome) return ctx.json({ success: false, message: 'Could not create the playback handoff', code: 'HANDOFF_CREATION_FAILED' }, 409)
      if (outcome.created) logHandoffTransition(outcome.handoff, 'created', null, 'PENDING')
      return ctx.json({ success: true, data: outcome.handoff }, outcome.created ? 201 : 200)
    })

    this.controller.get('/connect/handoffs/pending', async (ctx) => {
      const token = getRequestSessionToken(ctx)
      const user = await this.authService.getUserBySession(token)
      const deviceId = deviceIdModel.safeParse(ctx.req.query('deviceId'))
      if (!deviceId.success) return ctx.json({ success: false, message: 'Invalid device ID' }, 400)
      const userId = new ObjectId(user.id)
      const device = await (await getDatabase()).collection<Device>('connect_devices').findOne({ userId, deviceId: deviceId.data, revokedAt: { $exists: false }, enabled: true, allowReceiving: true })
      if (!device) return ctx.json({ success: false, message: 'Device is unavailable' }, 403)
      const pending = await (await getDatabase()).collection<Handoff>('connect_handoffs').findOne({ userId, targetDeviceId: deviceId.data, state: { $in: ['PENDING', 'ACCEPTED', 'TARGET_READY', 'COMMITTED'] }, expiresAt: { $gt: new Date() } }, { sort: { createdAt: 1 } })
      return ctx.json({ success: true, data: pending || null })
    })

    this.controller.get('/connect/handoffs/active', async (ctx) => {
      const token = getRequestSessionToken(ctx)
      const user = await this.authService.getUserBySession(token)
      const deviceId = deviceIdModel.safeParse(ctx.req.query('deviceId'))
      if (!deviceId.success) return ctx.json({ success: false, message: 'Invalid device ID' }, 400)
      const active = await (await getDatabase()).collection<Handoff>('connect_handoffs').findOne({
        userId: new ObjectId(user.id),
        sourceDeviceId: deviceId.data,
        state: { $in: ['PENDING', 'ACCEPTED', 'TARGET_READY', 'COMMITTED'] },
        expiresAt: { $gt: new Date() }
      }, { sort: { createdAt: -1 } })
      return ctx.json({ success: true, data: active || null })
    })

    this.controller.get('/connect/handoffs/:handoffId', async (ctx) => {
      const token = getRequestSessionToken(ctx)
      const user = await this.authService.getUserBySession(token)
      const handoffId = handoffIdModel.safeParse(ctx.req.param('handoffId'))
      const deviceId = deviceIdModel.safeParse(ctx.req.query('deviceId'))
      if (!handoffId.success || !deviceId.success) return ctx.json({ success: false, message: 'Invalid handoff lookup' }, 400)
      const handoffs = (await getDatabase()).collection<Handoff>('connect_handoffs')
      const request = await handoffs.findOne({ _id: handoffId.data, userId: new ObjectId(user.id), $or: [{ sourceDeviceId: deviceId.data }, { targetDeviceId: deviceId.data }] })
      if (!request) return ctx.json({ success: false, message: 'Handoff not found' }, 404)
      if (request.expiresAt <= new Date() && !['STARTED', 'CANCELLED', 'FAILED', 'EXPIRED'].includes(request.state)) {
        const previousState = request.state
        const database = await getDatabase()
        const transaction = (await getMongoClient()).startSession()
        let ownerRestored = false
        try {
          await transaction.withTransaction(async () => {
            const playback = await database.collection<{ ownerDeviceId: string; revision: number; activeHandoffId?: string }>('connect_sessions').findOne({ userId: request.userId }, { session: transaction })
            if (request.state === 'COMMITTED' && playback?.ownerDeviceId === request.targetDeviceId && playback.revision === request.baseRevision + 1) {
              const rollback = await database.collection('connect_sessions').updateOne(
                {
                  userId: request.userId,
                  ownerDeviceId: request.targetDeviceId,
                  revision: request.baseRevision + 1,
                  $or: [{ activeHandoffId: request._id }, { activeHandoffId: { $exists: false } }]
                },
                {
                  $set: {
                    ownerDeviceId: request.sourceDeviceId,
                    revision: request.baseRevision + 2,
                    snapshot: { ...request.snapshot, isPlaying: request.playbackIntent ?? request.snapshot.isPlaying, revision: request.baseRevision + 2 },
                    updatedAt: new Date()
                  },
                  $unset: { activeHandoffId: '' }
                },
                { session: transaction }
              )
              ownerRestored = rollback.matchedCount > 0
            } else ownerRestored = playback?.ownerDeviceId === request.sourceDeviceId
            await database.collection('connect_sessions').updateOne(
              { userId: request.userId, activeHandoffId: request._id },
              { $unset: { activeHandoffId: '' } },
              { session: transaction }
            )
            const expired = await handoffs.updateOne(
              { _id: request._id, state: request.state, expiresAt: { $lte: new Date() } },
              { $set: { state: 'EXPIRED', updatedAt: new Date(), error: 'The request expired before playback was confirmed', failureReason: 'NETWORK_TIMEOUT', ownerRestored } },
              { session: transaction }
            )
            if (!expired.matchedCount) throw new Error('Handoff changed while it was expiring')
          })
        } finally {
          await transaction.endSession()
        }
        request.state = 'EXPIRED'
        request.ownerRestored = ownerRestored
        request.failureReason = 'NETWORK_TIMEOUT'
        request.error = 'The request expired before playback was confirmed'
        logHandoffTransition(request, 'expired', previousState, 'EXPIRED', request.error)
      }
      return ctx.json({ success: true, data: request })
    })

    this.controller.post('/connect/handoffs/:handoffId/action', async (ctx) => {
      const token = getRequestSessionToken(ctx)
      const user = await this.authService.getUserBySession(token)
      const handoffId = handoffIdModel.safeParse(ctx.req.param('handoffId'))
      const input = z.object({
        deviceId: deviceIdModel,
        action: z.enum(['accept', 'decline', 'ready', 'source-paused', 'started', 'failed']),
        snapshot: snapshotModel.optional(),
        failureReason: z.enum(['PREPARATION_FAILED', 'PLAYBACK_START_FAILED', 'SOURCE_PAUSE_FAILED', 'NETWORK_TIMEOUT', 'DEVICE_UNAVAILABLE', 'UNKNOWN']).optional()
      }).safeParse(await ctx.req.json().catch(() => null))
      if (!handoffId.success || !input.success) return ctx.json({ success: false, message: 'Invalid handoff action' }, 400)
      const database = await getDatabase()
      const userId = new ObjectId(user.id)
      const handoffs = database.collection<Handoff>('connect_handoffs')
      const request = await handoffs.findOne({ _id: handoffId.data, userId })
      if (!request) return ctx.json({ success: false, message: 'Handoff not found' }, 404)
      const { deviceId, action, snapshot, failureReason } = input.data
      const isSource = request.sourceDeviceId === deviceId
      const isTarget = request.targetDeviceId === deviceId
      if (!isSource && !isTarget) return ctx.json({ success: false, message: 'This device is not part of the handoff' }, 403)
      const registered = await database.collection<Device>('connect_devices').findOne({ userId, deviceId, revokedAt: { $exists: false }, enabled: true, ...(isTarget ? { allowReceiving: true } : {}) })
      if (!registered) return ctx.json({ success: false, message: 'Device is unavailable' }, 403)
      if ((['accept', 'decline', 'ready', 'started'] as string[]).includes(action) && !isTarget) return ctx.json({ success: false, message: 'Only the target can perform this action' }, 403)
      if (action === 'source-paused' && !isSource) return ctx.json({ success: false, message: 'Only the source can acknowledge pausing' }, 403)
      if (action === 'failed' && !isTarget) return ctx.json({ success: false, message: 'Only the target can report a playback failure' }, 403)

      if (action === 'accept') {
        if (['ACCEPTED', 'TARGET_READY', 'COMMITTED', 'STARTED'].includes(request.state) && request.expiresAt > new Date()) {
          return ctx.json({ success: true, data: request })
        }
        if (request.state !== 'PENDING') {
          return ctx.json({
            success: false,
            message: `Cannot accept a handoff in ${request.state}`,
            code: request.expiresAt <= new Date() ? 'HANDOFF_EXPIRED' : 'HANDOFF_STATE_CONFLICT',
            details: { handoffId: request._id, state: request.state, expiresAt: request.expiresAt.toISOString() }
          }, 409)
        }
        const now = new Date()
        const accepted = await handoffs.findOneAndUpdate(
          { _id: request._id, userId, targetDeviceId: deviceId, state: 'PENDING', expiresAt: { $gt: now } },
          { $set: { state: 'ACCEPTED', acceptedAt: now, updatedAt: now } },
          { returnDocument: 'after' }
        )
        if (accepted) {
          logHandoffTransition(accepted, 'accepted', 'PENDING', 'ACCEPTED')
          return ctx.json({ success: true, data: accepted })
        }
        const latest = await handoffs.findOne({ _id: request._id, userId })
        if (latest && ['ACCEPTED', 'TARGET_READY', 'COMMITTED', 'STARTED'].includes(latest.state) && latest.expiresAt > new Date()) {
          return ctx.json({ success: true, data: latest })
        }
        return ctx.json({
          success: false,
          message: 'Handoff expired or changed',
          code: !latest || latest.expiresAt <= new Date() ? 'HANDOFF_EXPIRED' : 'HANDOFF_STATE_CONFLICT',
          details: { handoffId: request._id, state: latest?.state ?? request.state, expiresAt: latest?.expiresAt.toISOString() ?? null }
        }, 409)
      }

      if (action === 'decline' && request.state === 'CANCELLED') return ctx.json({ success: true, data: request })
      if (action === 'failed' && request.state === 'FAILED') return ctx.json({ success: true, data: request })

      if (action === 'source-paused' && ['COMMITTED', 'STARTED'].includes(request.state)) return ctx.json({ success: true, data: request })

      if (action === 'ready' && ['TARGET_READY', 'COMMITTED', 'STARTED'].includes(request.state)) return ctx.json({ success: true, data: request })

      if (action === 'started' && request.state === 'STARTED') return ctx.json({ success: true, data: request })

      if (!isAllowedHandoffTransition(action, request.state)) {
        return ctx.json({
          success: false,
          message: `Cannot ${action} a handoff in ${request.state}`,
          code: request.expiresAt <= new Date() ? 'HANDOFF_EXPIRED' : 'HANDOFF_STATE_CONFLICT',
          details: { handoffId: request._id, action, state: request.state, expiresAt: request.expiresAt.toISOString() }
        }, 409)
      }

      if (action === 'source-paused') {
        if (!snapshot) return ctx.json({ success: false, message: 'A final playback snapshot is required' }, 400)
        const client = await getMongoClient()
        const transaction = client.startSession()
        let committed: Handoff | null = null
        let destinationSnapshot: Snapshot | undefined
        try {
          await transaction.withTransaction(async () => {
            const current = await handoffs.findOne({ _id: request._id, userId, state: 'TARGET_READY', expiresAt: { $gt: new Date() } }, { session: transaction })
            if (!current) throw new Error('Handoff expired or changed')
            const revision = current.baseRevision + 1
            const intentSnapshot = { ...current.snapshot, isPlaying: current.playbackIntent ?? current.snapshot.isPlaying }
            destinationSnapshot = { ...preservePlaybackIntent(intentSnapshot, snapshot), revision }
            const now = new Date()
            const sessionResult = await database.collection('connect_sessions').updateOne(
              {
                userId,
                ownerDeviceId: current.sourceDeviceId,
                revision: current.baseRevision,
                $or: [{ activeHandoffId: current._id }, { activeHandoffId: { $exists: false } }]
              },
              {
                $set: {
                  ownerDeviceId: current.sourceDeviceId,
                  sessionId: destinationSnapshot.sessionId,
                  snapshot: destinationSnapshot,
                  revision,
                  activeHandoffId: current._id,
                  updatedAt: now
                }
              },
              { session: transaction }
            )
            if (!sessionResult.matchedCount) throw new Error('Playback ownership changed; refresh and try again')
            committed = await handoffs.findOneAndUpdate(
              { _id: current._id, userId, state: 'TARGET_READY' },
              {
                $set: {
                  state: 'COMMITTED',
                  snapshot: destinationSnapshot,
                  playbackIntent: intentSnapshot.isPlaying,
                  sourcePausedAt: now,
                  updatedAt: now
                }
              },
              { session: transaction, returnDocument: 'after' }
            )
            if (!committed) throw new Error('Handoff changed before commit')
          })
        } catch (error) {
          if (error instanceof Error && error.message === 'Playback ownership changed; refresh and try again') {
            const now = new Date()
            const playback = await database.collection<{ ownerDeviceId: string; revision: number }>('connect_sessions').findOne({ userId })
            const ownerRestored = playback?.ownerDeviceId === request.sourceDeviceId
            await database.collection('connect_sessions').updateOne({ userId, activeHandoffId: request._id }, { $unset: { activeHandoffId: '' } })
            const failed = await handoffs.findOneAndUpdate(
              { _id: request._id, userId, state: 'TARGET_READY' },
              {
                $set: {
                  state: 'FAILED',
                  ...(destinationSnapshot ? { snapshot: destinationSnapshot } : {}),
                  updatedAt: now,
                  failedAt: now,
                  failureReason: 'SOURCE_PAUSE_FAILED',
                  error: 'Playback ownership changed before the source pause was confirmed',
                  ownerRestored
                }
              },
              { returnDocument: 'after' }
            )
            if (failed) logHandoffTransition(failed, 'source-pause-failed', 'TARGET_READY', 'FAILED', failed.error)
            return ctx.json({ success: false, message: failed?.error ?? error.message, code: 'PLAYBACK_OWNERSHIP_CHANGED', details: { handoffId: request._id, ownerRestored } }, 409)
          }
          if (error instanceof Error && error.message === 'Handoff expired or changed') {
            return ctx.json({ success: false, message: error.message, code: 'HANDOFF_EXPIRED', details: { handoffId: request._id } }, 409)
          }
          throw error
        } finally {
          await transaction.endSession()
        }
        if (committed) logHandoffTransition(committed, 'source-paused', 'TARGET_READY', 'COMMITTED')
        return ctx.json({ success: true, data: committed })
      }

      const nextState: Partial<Record<typeof action, HandoffState>> = { decline: 'CANCELLED', ready: 'TARGET_READY', started: 'STARTED', failed: 'FAILED' }
      if (action === 'started') {
        const transaction = (await getMongoClient()).startSession()
        let started: Handoff | null = null
        try {
          await transaction.withTransaction(async () => {
            const current = await handoffs.findOne({ _id: request._id, userId, state: 'COMMITTED', expiresAt: { $gt: new Date() } }, { session: transaction })
            if (!current) throw new Error('Handoff expired or changed')
            const playbackResult = await database.collection('connect_sessions').updateOne(
              {
                userId,
                ownerDeviceId: current.sourceDeviceId,
                revision: current.baseRevision + 1,
                activeHandoffId: current._id
              },
              {
                $set: {
                  ownerDeviceId: current.targetDeviceId,
                  revision: current.baseRevision + 2,
                  snapshot: { ...current.snapshot, revision: current.baseRevision + 2 },
                  updatedAt: new Date()
                },
                $unset: { activeHandoffId: '' }
              },
              { session: transaction }
            )
            if (!playbackResult.matchedCount) throw new Error('Playback ownership changed before destination confirmation')
            const now = new Date()
            started = await handoffs.findOneAndUpdate(
              { _id: current._id, userId, state: 'COMMITTED', expiresAt: { $gt: now } },
              { $set: { state: 'STARTED', startedAt: now, updatedAt: now } },
              { session: transaction, returnDocument: 'after' }
            )
            if (!started) throw new Error('Handoff changed before destination confirmation')
          })
        } catch (error) {
          if (error instanceof Error) {
            const latest = await handoffs.findOne({ _id: request._id, userId })
            if (latest?.state === 'STARTED') return ctx.json({ success: true, data: latest })
            if (error.message === 'Handoff expired or changed' || error.message === 'Playback ownership changed before destination confirmation') {
              return ctx.json({
                success: false,
                message: error.message,
                code: error.message === 'Handoff expired or changed' ? 'HANDOFF_EXPIRED' : 'PLAYBACK_OWNERSHIP_CHANGED',
                details: { handoffId: request._id, state: latest?.state ?? request.state }
              }, 409)
            }
          }
          throw error
        } finally {
          await transaction.endSession()
        }
        if (started) logHandoffTransition(started, 'destination-started', 'COMMITTED', 'STARTED')
        return ctx.json({ success: true, data: started })
      }

      if (action === 'failed' || action === 'decline') {
        const transaction = (await getMongoClient()).startSession()
        let updated: Handoff | null = null
        let ownerRestored = false
        const reason: HandoffFailureReason = failureReason ?? (
          action === 'failed'
            ? request.state === 'COMMITTED' ? 'PLAYBACK_START_FAILED' : 'PREPARATION_FAILED'
            : 'UNKNOWN'
        )
        const message = action === 'decline'
          ? 'The request was declined'
          : reason === 'DEVICE_UNAVAILABLE'
            ? 'The destination device is unavailable'
            : reason === 'NETWORK_TIMEOUT'
              ? 'The destination did not respond before the request expired'
              : reason === 'SOURCE_PAUSE_FAILED'
                ? 'The source device could not pause playback'
                : reason === 'PLAYBACK_START_FAILED'
                  ? 'The destination could not start playback'
                  : 'The destination could not prepare playback'
        try {
          updated = await transaction.withTransaction(async () => {
            const current = await handoffs.findOne({ _id: request._id, userId, state: request.state, expiresAt: { $gt: new Date() } }, { session: transaction })
            if (!current) throw new Error('Handoff expired or changed')
            const sessions = database.collection<{ ownerDeviceId: string; revision: number; activeHandoffId?: string }>('connect_sessions')
            if (current.state === 'COMMITTED') {
              const rollback = await sessions.updateOne(
                {
                  userId,
                  ownerDeviceId: current.sourceDeviceId,
                  revision: current.baseRevision + 1,
                  activeHandoffId: current._id
                },
                {
                  $set: {
                    revision: current.baseRevision + 2,
                    snapshot: {
                      ...current.snapshot,
                      isPlaying: current.playbackIntent ?? current.snapshot.isPlaying,
                      revision: current.baseRevision + 2
                    },
                    updatedAt: new Date()
                  },
                  $unset: { activeHandoffId: '' }
                },
                { session: transaction }
              )
              ownerRestored = rollback.matchedCount > 0
              if (!ownerRestored) {
                const playback = await sessions.findOne({ userId }, { session: transaction })
                ownerRestored = playback?.ownerDeviceId === current.sourceDeviceId
              }
            } else {
              const playback = await sessions.findOne({ userId }, { session: transaction })
              ownerRestored = playback?.ownerDeviceId === current.sourceDeviceId
            }
            await sessions.updateOne(
              { userId, activeHandoffId: current._id },
              { $unset: { activeHandoffId: '' } },
              { session: transaction }
            )
            const now = new Date()
            const closed = await handoffs.findOneAndUpdate(
              { _id: current._id, userId, state: current.state, expiresAt: { $gt: now } },
              {
                $set: {
                  state: nextState[action],
                  updatedAt: now,
                  ...(action === 'failed' ? { failedAt: now, failureReason: reason } : {}),
                  error: message,
                  ownerRestored
                }
              },
              { session: transaction, returnDocument: 'after' }
            )
            if (!closed) throw new Error('Handoff changed before it could be closed')
            return closed
          })
        } catch (error) {
          if (error instanceof Error && (error.message === 'Handoff expired or changed' || error.message === 'Handoff changed before it could be closed')) {
            return ctx.json({
              success: false,
              message: error.message,
              code: error.message === 'Handoff expired or changed' ? 'HANDOFF_EXPIRED' : 'HANDOFF_STATE_CONFLICT',
              details: { handoffId: request._id, state: request.state }
            }, 409)
          }
          throw error
        } finally {
          await transaction.endSession()
        }
        if (updated) logHandoffTransition(updated, action, request.state, updated.state, message)
        return ctx.json({ success: true, data: updated })
      }

      const now = new Date()
      const updates = {
        state: nextState[action],
        updatedAt: now,
        ...(action === 'ready' ? { targetReadyAt: now } : {})
      }
      const updated = await handoffs.findOneAndUpdate(
        { _id: request._id, userId, state: request.state, expiresAt: { $gt: now } },
        { $set: updates },
        { returnDocument: 'after' }
      )
      if (!updated) return ctx.json({ success: false, message: 'Handoff expired or changed', code: 'HANDOFF_EXPIRED', details: { handoffId: request._id, state: request.state } }, 409)
      logHandoffTransition(updated, action, request.state, updated.state)
      return ctx.json({ success: true, data: updated })
    })
  }
}