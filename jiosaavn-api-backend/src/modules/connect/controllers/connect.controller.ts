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
  queue: z.array(trackModel).max(500),
  currentIndex: z.number().int().min(-1).max(500),
  shuffle: z.boolean(),
  repeat: z.union([z.boolean(), z.string()]),
  autoplay: z.boolean()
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
      state: { $in: ['PENDING', 'ACCEPTED', 'TARGET_READY'] }
    }).toArray()

    for (const handoff of affected) {
      const playback = await database.collection<{ ownerDeviceId: string }>('connect_sessions').findOne({ userId })
      const ownerRestored = playback?.ownerDeviceId === handoff.sourceDeviceId
      const cancelled = await handoffs.findOneAndUpdate(
        { _id: handoff._id, state: handoff.state },
        { $set: { state: 'CANCELLED', updatedAt: now, error, ownerRestored } },
        { returnDocument: 'after' }
      )
      if (!cancelled) continue
      await database.collection('connect_sessions').updateOne(
        { userId, activeHandoffId: handoff._id },
        { $unset: { activeHandoffId: '' } }
      )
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
      if (activeHandoff || current?.activeHandoffId) {
        return ctx.json({ success: false, message: 'Playback is locked while a handoff is in progress' }, 409)
      }
      if (current && current.ownerDeviceId !== input.data.deviceId && !input.data.claim) {
        const ownerDevice = await database.collection<Device>('connect_devices').findOne({ userId, deviceId: current.ownerDeviceId })
        const ownerStatus = ownerDevice ? getConnectDeviceStatus(ownerDevice.lastSeenAt) : 'offline'
        if (ownerStatus === 'online' && current.snapshot?.isPlaying) {
          return ctx.json({ success: false, message: 'Playback is owned by another device' }, 409)
        }
      }
      const revision = (current?.revision ?? -1) + 1
      const snapshot = { ...input.data.snapshot, revision }
      if (current) {
        const result = await sessions.updateOne(
          { userId, ownerDeviceId: current.ownerDeviceId, revision: current.revision, activeHandoffId: { $exists: false } },
          { $set: { ownerDeviceId: input.data.deviceId, sessionId: input.data.snapshot.sessionId, revision, snapshot, updatedAt: new Date() } }
        )
        if (!result.matchedCount) return ctx.json({ success: false, message: 'Playback changed on another device' }, 409)
      } else {
        try {
          await sessions.insertOne({ userId, ownerDeviceId: input.data.deviceId, sessionId: input.data.snapshot.sessionId, revision, snapshot, createdAt: new Date(), updatedAt: new Date() })
        } catch (error) {
          if (typeof error === 'object' && error !== null && 'code' in error && error.code === 11000) {
            return ctx.json({ success: false, message: 'Playback changed on another device' }, 409)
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
      if (!source || !target || getConnectDeviceStatus(target.lastSeenAt) !== 'online') return ctx.json({ success: false, message: 'Target device is not eligible to receive playback' }, 409)
      if (!session || !session.snapshot?.track) return ctx.json({ success: false, message: 'There is no transferable playback session on this device' }, 409)
      const handoffs = database.collection<Handoff>('connect_handoffs')
      const activeFilter = { userId, sourceDeviceId: source.deviceId, targetDeviceId: target.deviceId, state: { $in: activeHandoffStates }, expiresAt: { $gt: new Date() } }
      const existing = await handoffs.findOne(activeFilter)
      if (existing) return ctx.json({ success: true, data: existing })
      const now = new Date()
      const mongoSession = (await getMongoClient()).startSession()
      let outcome: { handoff: Handoff; created: boolean } | undefined
      try {
        outcome = await mongoSession.withTransaction(async () => {
          const currentHandoff = await handoffs.findOne({
            userId,
            sourceDeviceId: source.deviceId,
            targetDeviceId: target.deviceId,
            state: { $in: activeHandoffStates },
            expiresAt: { $gt: new Date() }
          }, { session: mongoSession })
          if (currentHandoff) return { handoff: currentHandoff, created: false }

          const currentSession = await database.collection<{ userId: ObjectId; ownerDeviceId: string; revision: number; snapshot?: Snapshot; activeHandoffId?: string }>('connect_sessions')
            .findOne({ userId }, { session: mongoSession })
          if (!currentSession?.snapshot?.track || currentSession.ownerDeviceId !== source.deviceId) {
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
          const locked = await database.collection('connect_sessions').updateOne(
            { userId, ownerDeviceId: source.deviceId, revision: currentSession.revision, activeHandoffId: { $exists: false } },
            { $set: { activeHandoffId: handoff._id } },
            { session: mongoSession }
          )
          if (!locked.matchedCount) throw new Error('Playback changed while creating the handoff')
          await handoffs.insertOne(handoff, { session: mongoSession })
          return { handoff, created: true }
        })
      } catch (error) {
        if (error instanceof Error && (error.message === 'Playback ownership changed; refresh and try again' || error.message === 'Playback changed while creating the handoff')) {
          return ctx.json({ success: false, message: error.message }, 409)
        }
        throw error
      } finally {
        await mongoSession.endSession()
      }
      if (!outcome) return ctx.json({ success: false, message: 'Could not create the playback handoff' }, 409)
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
        if (request.state === 'ACCEPTED' && request.expiresAt > new Date()) return ctx.json({ success: true, data: request })
        if (request.state !== 'PENDING') return ctx.json({ success: false, message: `Cannot accept a handoff in ${request.state}` }, 409)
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
        if (latest?.state === 'ACCEPTED' && latest.expiresAt > new Date()) return ctx.json({ success: true, data: latest })
        return ctx.json({ success: false, message: 'Handoff expired or changed' }, 409)
      }

      if (action === 'source-paused' && ['COMMITTED', 'STARTED'].includes(request.state)) return ctx.json({ success: true, data: request })

      if (action === 'ready' && request.state === 'TARGET_READY') return ctx.json({ success: true, data: request })

      if (action === 'started' && request.state === 'STARTED') return ctx.json({ success: true, data: request })

      if (!isAllowedHandoffTransition(action, request.state)) return ctx.json({ success: false, message: `Cannot ${action} a handoff in ${request.state}` }, 409)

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
                  ownerDeviceId: current.targetDeviceId,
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
            return ctx.json({ success: false, message: failed?.error ?? error.message }, 409)
          }
          if (error instanceof Error && error.message === 'Handoff expired or changed') {
            return ctx.json({ success: false, message: error.message }, 409)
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
                ownerDeviceId: current.targetDeviceId,
                revision: current.baseRevision + 1,
                $or: [{ activeHandoffId: current._id }, { activeHandoffId: { $exists: false } }]
              },
              { $unset: { activeHandoffId: '' } },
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
              return ctx.json({ success: false, message: error.message }, 409)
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
                  ownerDeviceId: current.targetDeviceId,
                  revision: current.baseRevision + 1,
                  $or: [{ activeHandoffId: current._id }, { activeHandoffId: { $exists: false } }]
                },
                {
                  $set: {
                    ownerDeviceId: current.sourceDeviceId,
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
            return ctx.json({ success: false, message: error.message }, 409)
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
      if (!updated) return ctx.json({ success: false, message: 'Handoff expired or changed' }, 409)
      logHandoffTransition(updated, action, request.state, updated.state)
      return ctx.json({ success: true, data: updated })
    })
  }
}