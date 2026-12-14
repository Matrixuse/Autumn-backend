import bcrypt from 'bcryptjs'
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import process from 'node:process'
import { OAuth2Client } from 'google-auth-library'
import { ObjectId } from 'mongodb'
import { getDatabase } from '#common/database'
import type { User } from '#modules/auth/models'

interface UserDocument {
  _id: ObjectId
  username: string
  email: string
  passwordHash: string
  phoneNumber?: string
  googleId?: string
  avatar?: string
  image?: string
  createdAt: Date
}

interface OtpDocument {
  _id: ObjectId
  mobile: string
  otpHash: string
  expiresAt: Date
  resendAt: Date
  attempts: number
  createdAt: Date
}

interface SessionDocument {
  _id: ObjectId
  tokenHash: string
  userId: ObjectId
  expiresAt: Date
}

export class AuthError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 401 | 409 | 429 | 500
  ) {
    super(message)
    this.name = 'AuthError'
  }
}

const SESSION_DURATION_MS = 1000 * 60 * 60 * 24 * 365 * 10
const OTP_DURATION_MS = 5 * 60 * 1000
const OTP_RESEND_MS = 30 * 1000
const OTP_MAX_ATTEMPTS = 5
const GOOGLE_CLIENT_ID =
  process.env.GOOGLE_CLIENT_ID || '36232842622-0cfa2jhn3fv20iq16ro2c05uhhrj9td0.apps.googleusercontent.com'
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID)

const OTP_HASH_SECRET = process.env.OTP_HASH_SECRET || process.env.MONGO_URI || 'change-this-in-production'

const getGoogleAvatar = (picture: unknown) => {
  if (typeof picture !== 'string' || !picture.trim()) return undefined

  try {
    const url = new URL(picture)
    return url.protocol === 'https:' ? url.toString() : undefined
  } catch {
    return undefined
  }
}

const normalizeEmail = (email: string) => email.trim().toLowerCase()

const normalizeMobile = (mobile: string) => {
  const digits = mobile.replace(/\D/g, '')
  if (digits.length === 10) return `+91${digits}`
  if (digits.startsWith('91') && digits.length === 12) return `+${digits}`
  return `+${digits}`
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

const hashOtp = (mobile: string, otp: string) =>
  createHmac('sha256', OTP_HASH_SECRET).update(`${mobile}:${otp}`).digest('hex')

const otpMatches = (mobile: string, otp: string, storedHash: string) => {
  const actual = Buffer.from(hashOtp(mobile, otp), 'hex')
  const expected = Buffer.from(storedHash, 'hex')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

const sendTwilioSms = async (mobile: string, otp: string) => {
  const accountSid = process.env.TWILIO_ACCOUNT_SID
  const authToken = process.env.TWILIO_AUTH_TOKEN
  const messagingServiceSid = process.env.TWILIO_MESSAGING_SERVICE_SID
  const from = process.env.TWILIO_PHONE_NUMBER

  if (!accountSid || !authToken || (!messagingServiceSid && !from)) {
    throw new AuthError('SMS provider is not configured', 500)
  }

  const body = new URLSearchParams({
    To: mobile,
    Body: `Your Autumn verification code is ${otp}. It expires in 5 minutes.`,
    ...(messagingServiceSid ? { MessagingServiceSid: messagingServiceSid } : { From: from as string })
  })

  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body
  })

  if (!response.ok) {
    const details = await response.text()
    console.error('Twilio SMS send failed', response.status, details)
    throw new AuthError('Unable to send SMS OTP. Please try again.', 500)
  }
}

const toUser = (user: UserDocument): User => ({
  id: user._id.toHexString(),
  username: user.username,
  email: user.email,
  phoneNumber: user.phoneNumber || undefined,
  avatar: user.avatar || user.image || undefined,
  createdAt: user.createdAt.toISOString()
})

export class AuthService {
  async register(username: string, email: string, password: string) {
    const database = await getDatabase()
    const user: UserDocument = {
      _id: new ObjectId(),
      username: username.trim(),
      email: normalizeEmail(email),
      passwordHash: await bcrypt.hash(password, 12),
      createdAt: new Date()
    }

    try {
      await database.collection<UserDocument>('users').insertOne(user)
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 11000) {
        throw new AuthError('Username or email is already registered', 409)
      }
      throw error
    }

    return this.createSession(user)
  }

  async login(email: string, password: string) {
    const database = await getDatabase()
    const user = await database.collection<UserDocument>('users').findOne({ email: normalizeEmail(email) })

    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      throw new AuthError('Invalid email or password', 401)
    }

    return this.createSession(user)
  }

  async loginWithGoogle(idToken: string) {
    let payload
    try {
      const allowedClientIds = Array.from(
        new Set(
          [
            GOOGLE_CLIENT_ID,
            process.env.GOOGLE_CLIENT_ID,
            '872084480442-kj5p86nofrabklfl29t7t9rabscohua6.apps.googleusercontent.com',
            '36232842622-0cfa2jhn3fv20iq16ro2c05uhhrj9td0.apps.googleusercontent.com'
          ].filter(Boolean)
        )
      ) as string[]

      const ticket = await googleClient.verifyIdToken({ idToken, audience: allowedClientIds })
      payload = ticket.getPayload()
    } catch {
      throw new AuthError('Invalid Google identity token', 401)
    }

    if (!payload?.sub || !payload.email || payload.email_verified !== true) {
      throw new AuthError('Google account email is not verified', 401)
    }
    const googleAvatar = getGoogleAvatar(payload.picture)

    const database = await getDatabase()
    const users = database.collection<UserDocument>('users')
    let user = await users.findOne({ googleId: payload.sub })

    if (!user) {
      user = await users.findOne({ email: normalizeEmail(payload.email) })
    }

    if (user) {
      const updates: { googleId: string; avatar?: string } = { googleId: payload.sub }
      if (!user.avatar && !user.image && googleAvatar) updates.avatar = googleAvatar
      await users.updateOne({ _id: user._id }, { $set: updates })
      user.googleId = payload.sub
      if (updates.avatar) user.avatar = updates.avatar
    } else {
      const baseUsername =
        (payload.name || payload.email.split('@')[0]).replaceAll(/\W/g, '').slice(0, 24) || 'autumn_user'
      const username = await this.getAvailableUsername(baseUsername)
      user = {
        _id: new ObjectId(),
        username,
        email: normalizeEmail(payload.email),
        passwordHash: '',
        googleId: payload.sub,
        avatar: googleAvatar,
        createdAt: new Date()
      }
      await users.insertOne(user)
    }

    return this.createSession(user)
  }

  async sendOtp(rawMobile: string) {
    const mobile = normalizeMobile(rawMobile)
    const digitsOnly = mobile.replace(/\D/g, '')
    if (digitsOnly.length < 10 || digitsOnly.length > 15) {
      throw new AuthError('Invalid mobile number. Please enter a valid 10-digit number.', 400)
    }

    const database = await getDatabase()
    const now = new Date()
    const existingOtp = await database.collection<OtpDocument>('otps').findOne({ mobile })

    if (existingOtp) {
      if (now < existingOtp.resendAt) {
        const seconds = Math.ceil((existingOtp.resendAt.getTime() - now.getTime()) / 1000)
        throw new AuthError(`Please wait ${seconds} seconds before requesting another OTP.`, 429)
      }
      if (existingOtp.attempts >= OTP_MAX_ATTEMPTS) {
        throw new AuthError('Maximum OTP verification attempts reached. Please try again later.', 429)
      }

      const otp = randomInt(100000, 1000000).toString()
      const expiresAt = new Date(Date.now() + OTP_DURATION_MS)
      await database.collection<OtpDocument>('otps').updateOne(
        { _id: existingOtp._id },
        {
          $set: {
            otpHash: hashOtp(mobile, otp),
            expiresAt,
            resendAt: new Date(Date.now() + OTP_RESEND_MS),
            attempts: existingOtp.attempts,
            createdAt: new Date()
          }
        }
      )

      await sendTwilioSms(mobile, otp)
      return { mobile, message: 'OTP sent successfully' }
    }

    const otp = randomInt(100000, 1000000).toString()
    await database.collection<OtpDocument>('otps').insertOne({
      _id: new ObjectId(),
      mobile,
      otpHash: hashOtp(mobile, otp),
      expiresAt: new Date(Date.now() + OTP_DURATION_MS),
      resendAt: new Date(Date.now() + OTP_RESEND_MS),
      attempts: 0,
      createdAt: new Date()
    })

    await sendTwilioSms(mobile, otp)
    return { mobile, message: 'OTP sent successfully' }
  }

  async verifyOtp(rawMobile: string, inputOtp: string) {
    const mobile = normalizeMobile(rawMobile)
    const database = await getDatabase()
    const otps = database.collection<OtpDocument>('otps')
    const record = await otps.findOne({ mobile, expiresAt: { $gt: new Date() } })

    if (!record) throw new AuthError('Invalid or expired OTP', 400)
    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      await otps.deleteOne({ _id: record._id })
      throw new AuthError('Maximum verification attempts reached. Request a new OTP.', 429)
    }

    if (!otpMatches(mobile, inputOtp.trim(), record.otpHash)) {
      const attempts = record.attempts + 1
      await otps.updateOne({ _id: record._id }, { $set: { attempts } })
      const remaining = OTP_MAX_ATTEMPTS - attempts
      throw new AuthError(remaining > 0 ? `Invalid OTP. ${remaining} attempts remaining.` : 'Maximum verification attempts reached.', 400)
    }

    await otps.deleteOne({ _id: record._id })

    const users = database.collection<UserDocument>('users')
    let user = await users.findOne({ phoneNumber: mobile })

    if (!user) {
      const cleanPhone = mobile.replace(/\D/g, '')
      const baseUsername = `user_${cleanPhone.slice(-6)}`
      const username = await this.getAvailableUsername(baseUsername)
      user = {
        _id: new ObjectId(),
        username,
        email: `${cleanPhone}@autumn.app`,
        phoneNumber: mobile,
        passwordHash: '',
        createdAt: new Date()
      }
      await users.insertOne(user)
    }

    return this.createSession(user)
  }

  async getUserBySession(token: string | undefined) {
    if (!token) {
      throw new AuthError('Authentication required', 401)
    }

    const database = await getDatabase()
    const session = await database.collection<SessionDocument>('sessions').findOne({
      tokenHash: hashToken(token),
      expiresAt: { $gt: new Date() }
    })

    if (!session) {
      throw new AuthError('Authentication required', 401)
    }

    const expiresAt = new Date(Date.now() + SESSION_DURATION_MS)
    await database.collection<SessionDocument>('sessions').updateOne({ _id: session._id }, { $set: { expiresAt } })

    const user = await database.collection<UserDocument>('users').findOne({ _id: session.userId })
    if (!user) {
      throw new AuthError('User not found', 401)
    }

    return toUser(user)
  }

  async updateProfile(userId: string, username: string, email: string) {
    if (!ObjectId.isValid(userId)) throw new AuthError('Invalid session', 401)
    const database = await getDatabase()
    const users = database.collection<UserDocument>('users')
    try {
      await users.updateOne(
        { _id: new ObjectId(userId) },
        { $set: { username: username.trim(), email: normalizeEmail(email) } }
      )
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 11000) {
        throw new AuthError('Username or email is already registered', 409)
      }
      throw error
    }
    const user = await users.findOne({ _id: new ObjectId(userId) })
    if (!user) throw new AuthError('User not found', 401)
    return toUser(user)
  }

  async logout(token: string | undefined) {
    if (!token) return

    const database = await getDatabase()
    await database.collection<SessionDocument>('sessions').deleteOne({ tokenHash: hashToken(token) })
  }

  private async createSession(user: UserDocument) {
    const database = await getDatabase()
    const token = randomBytes(32).toString('hex')
    const expiresAt = new Date(Date.now() + SESSION_DURATION_MS)

    await database.collection<SessionDocument>('sessions').insertOne({
      _id: new ObjectId(),
      tokenHash: hashToken(token),
      userId: user._id,
      expiresAt
    })

    return { token, user: toUser(user), expiresAt }
  }

  private async getAvailableUsername(baseUsername: string) {
    const database = await getDatabase()
    const users = database.collection<UserDocument>('users')
    let username = baseUsername
    let suffix = 1

    while (await users.findOne({ username })) {
      username = `${baseUsername.slice(0, 27)}_${suffix}`
      suffix += 1
    }

    return username
  }
}