import { compareSync, hashSync } from 'bcryptjs'

// Mirrors GoTrue signup and the password grant at supabase/auth
// de07a71a7245e11076c5cc385afd6cd55b71ef76.
// Password hashing follows internal/crypto/password.go GenerateFromPassword,
// which calls golang.org/x/crypto/bcrypt GenerateFromPassword at DefaultCost
// (10) unless the quick test cost is selected. Comparison follows
// CompareHashAndPassword in that file, which calls bcrypt.CompareHashAndPassword.
// bcryptjs 3.0.3 compareSync re-hashes with the salt stored in the hash and
// compares in constant time (bcryptjs index.js compareSync).

const BCRYPT_COST = 10
const MIN_PASSWORD_LENGTH = 6
const MAX_PASSWORD_LENGTH = 72

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function readBody(init) {
  const body = init?.body
  if (typeof body !== 'string') {
    throw new Error('Auth stand-in expected a JSON string body')
  }
  return JSON.parse(body)
}

function passwordByteLength(password) {
  return new TextEncoder().encode(password).length
}

function authError(status, code, message) {
  return json(status, {
    error: code,
    error_code: code,
    msg: message,
  })
}

function publicUser(user) {
  return {
    id: user.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: user.email,
    email_confirmed_at: user.emailConfirmedAt,
    phone: '',
    user_metadata: user.userMetadata,
    app_metadata: { provider: 'email', providers: ['email'] },
    created_at: user.createdAt,
    updated_at: user.createdAt,
  }
}

export function installAuthFetch() {
  const users = new Map()
  const assignedPasswords = []

  function signup(init) {
    const params = readBody(init)
    const email = String(params.email || '').toLowerCase()
    const password = params.password
    if (typeof password !== 'string' || password === '') {
      return authError(400, 'validation_failed', 'Signup requires a valid password')
    }
    if ([...password].length < MIN_PASSWORD_LENGTH) {
      return authError(400, 'weak_password', 'Password should be at least 6 characters.')
    }
    if (passwordByteLength(password) > MAX_PASSWORD_LENGTH) {
      return authError(400, 'validation_failed', 'Password cannot be longer than 72 characters')
    }
    if (users.has(email)) {
      return authError(422, 'user_already_exists', 'User already registered')
    }

    // Mailer.Autoconfirm defaults to false (Go bool zero value; signup.go only
    // confirms immediately when config.Mailer.Autoconfirm is set). The user is
    // stored with the hashed password and email_confirmed_at left unset.
    const user = {
      id: crypto.randomUUID(),
      email,
      encryptedPassword: hashSync(password, BCRYPT_COST),
      emailConfirmedAt: null,
      invitedAt: null,
      userMetadata: params.data ?? {},
      createdAt: new Date().toISOString(),
      boatIds: [],
    }
    users.set(email, user)
    assignedPasswords.push(password)
    return json(200, publicUser(user))
  }

  function passwordGrant(init) {
    const params = readBody(init)
    const email = String(params.email || '').toLowerCase()
    const password = typeof params.password === 'string' ? params.password : ''
    const user = users.get(email)
    if (!user || !user.encryptedPassword) {
      return authError(400, 'invalid_credentials', 'Invalid login credentials')
    }
    const matches = compareSync(password, user.encryptedPassword)
    if (!matches) {
      return authError(400, 'invalid_credentials', 'Invalid login credentials')
    }
    // ResourceOwnerPasswordGrant checks confirmation only after the password matches.
    if (!user.emailConfirmedAt) {
      return authError(400, 'email_not_confirmed', 'Email not confirmed')
    }
    return json(200, {
      access_token: crypto.randomUUID(),
      token_type: 'bearer',
      expires_in: 3600,
      refresh_token: crypto.randomUUID(),
      user: publicUser(user),
    })
  }

  const fetchImpl = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    if (url.hostname !== '127.0.0.1') {
      throw new Error(`Auth stand-in refused a request to ${url.origin}`)
    }
    const method = (init.method || 'GET').toUpperCase()
    if (method === 'POST' && url.pathname.endsWith('/auth/v1/signup')) {
      return signup(init)
    }
    if (
      method === 'POST' &&
      url.pathname.endsWith('/auth/v1/token') &&
      url.searchParams.get('grant_type') === 'password'
    ) {
      return passwordGrant(init)
    }
    if (method === 'POST' && url.pathname.endsWith('/logout')) {
      return new Response(null, { status: 204 })
    }
    if (url.pathname.includes('/rest/v1/')) {
      return json(200, [])
    }
    return authError(404, 'unexpected_request', `${method} ${url.pathname}`)
  }

  globalThis.fetch = fetchImpl

  return {
    assignedPasswords() {
      return assignedPasswords.slice()
    },
    user(email) {
      return users.get(String(email).toLowerCase()) ?? null
    },
    // signupVerify calls User.Confirm, which sets email_confirmed_at and does
    // not change encrypted_password. A missing password is replaced only for
    // invited users; accounts created with a password keep it.
    confirmEmail(email) {
      const user = users.get(String(email).toLowerCase())
      if (!user) {
        throw new Error(`No account to confirm for ${email}`)
      }
      if (!user.encryptedPassword || user.invitedAt) {
        throw new Error('Refusing to confirm an invited account with no password')
      }
      user.emailConfirmedAt = new Date().toISOString()
    },
    addBoatMembership(email, boatId) {
      const user = users.get(String(email).toLowerCase())
      if (!user) {
        throw new Error(`No account to add to a boat for ${email}`)
      }
      user.boatIds.push(boatId)
    },
  }
}
