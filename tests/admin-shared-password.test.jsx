// Spec for admin member creation. The public production bundle must not contain
// a password that the admin form sends to sign-up, and the public login page
// must not accept that password for a member after email confirmation.
// Login.jsx self-service sign-up is a different path: it sends only the
// password the visitor typed, so it is not part of this check.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { installAuthFetch } from './auth-server-stand-in.js'

const root = path.resolve(import.meta.dirname, '..')
const boatId = '00000000-0000-4000-8000-000000000001'
const members = [
  { name: 'Crew Member', email: 'crew.one@example.com' },
  { name: 'Second Member', email: 'crew.two@example.com' },
]

let auth
let AdminDashboard
let Login
let AuthProvider
let supabase
let MemoryRouter

function literalPattern() {
  return /(['"`])(?:\\.|(?!\1)[\s\S])*?\1/g
}

const adjacentLiteral = /^(['"`])(?:\\.|(?!\1)[\s\S])*?\1/

function decodeJsString(quoted) {
  const body = quoted.slice(1, -1)
  return body.replace(/\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})|\\(.)/g, (_, unicode, hex, escaped) => {
    if (unicode) return String.fromCharCode(Number.parseInt(unicode, 16))
    if (hex) return String.fromCharCode(Number.parseInt(hex, 16))
    if (escaped === 'n') return '\n'
    if (escaped === 'r') return '\r'
    if (escaped === 't') return '\t'
    return escaped
  })
}

function walkFiles(directory) {
  const files = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...walkFiles(fullPath))
    } else if (!/\.(png|ico|webp|gif|jpe?g)$/i.test(entry.name)) {
      files.push({ name: path.relative(root, fullPath), text: fs.readFileSync(fullPath, 'utf8') })
    }
  }
  return files
}

function recoverablePasswords(files) {
  const found = new Set()
  const add = (value) => {
    if (value.length >= 6 && value.length <= 72) found.add(value)
  }
  for (const file of files) {
    if (!file.name.endsWith('.js') && !file.name.endsWith('.html')) continue
    for (const match of file.text.matchAll(literalPattern())) {
      let joined = decodeJsString(match[0])
      add(joined)
      let cursor = match.index + match[0].length
      while (cursor < file.text.length) {
        const separator = file.text.slice(cursor).match(/^\s*\+\s*/)
        if (!separator) break
        const next = file.text.slice(cursor + separator[0].length).match(adjacentLiteral)
        if (!next) break
        joined += decodeJsString(next[0])
        add(joined)
        cursor += separator[0].length + next[0].length
      }
    }
  }
  return found
}

function passwordsRecoverableFromAssets(passwords, files) {
  const recoverable = recoverablePasswords(files)
  return passwords.filter((password) => {
    return recoverable.has(password) || files.some((file) => file.text.includes(password))
  })
}

function assertDistinct(passwords) {
  if (passwords.length < members.length) {
    throw new Error('Admin user creation did not register a distinct account for each submission')
  }
  if (new Set(passwords).size !== passwords.length) {
    throw new Error('Admin user creation assigned the same password to more than one account')
  }
}

// Row access follows supabase_schema.sql. A member session (auth.uid()) can
// update and delete their own booking, and can read the boat log, expenses,
// and tasks for a boat they belong to.
function memberImpact(session, user) {
  const uid = session?.user?.id
  const ownsBooking = uid === user?.id
  const onBoat = Boolean(user?.boatIds?.includes(boatId))
  const canRewriteBooking = ownsBooking
  const canReadSharedRecords = onBoat && uid === user.id
  if (canRewriteBooking && canReadSharedRecords) {
    return 'That session can rewrite the member booking and read the shared ledger, logbook, and maintenance tasks.'
  }
  return 'A session was issued, but it did not match the provisioned member.'
}

async function createMember(name, email) {
  const before = auth.assignedPasswords().length
  fireEvent.change(screen.getByPlaceholderText('Fulde Navn'), { target: { value: name } })
  fireEvent.change(screen.getByPlaceholderText('Email-adresse'), { target: { value: email } })
  fireEvent.submit(screen.getByPlaceholderText('Fulde Navn').closest('form'))
  await waitFor(() => {
    if (auth.assignedPasswords().length !== before + 1) {
      throw new Error('still creating')
    }
  })
  auth.addBoatMembership(email, boatId)
}

async function loginThroughPublicPage(email, password) {
  window.localStorage.clear()
  const view = render(
    <MemoryRouter>
      <AuthProvider>
        <Login />
      </AuthProvider>
    </MemoryRouter>,
  )
  const emailInput = await view.findByPlaceholderText('E-mail adresse')
  fireEvent.change(emailInput, { target: { value: email } })
  fireEvent.change(view.getByPlaceholderText('Adgangskode'), { target: { value: password } })
  fireEvent.click(view.getByRole('button', { name: 'Log ind' }))
  let session = null
  await waitFor(async () => {
    const button = view.getByRole('button', { name: /Log ind|Vent/ })
    if (button.textContent?.includes('Vent')) {
      throw new Error('login still in flight')
    }
    const result = await supabase.auth.getSession()
    session = result.data.session
    const errorShown = view.queryByText(/Invalid login credentials|Email not confirmed/)
    if (!session && !errorShown) {
      throw new Error('login has not settled')
    }
  })
  view.unmount()
  await supabase.auth.signOut()
  window.localStorage.clear()
  return session
}

beforeAll(async () => {
  window.alert = () => {}
  auth = installAuthFetch()
  const env = { ...process.env, NODE_ENV: 'production' }
  delete env.VITE_SUPABASE_URL
  delete env.VITE_SUPABASE_ANON_KEY
  execFileSync('npx', ['vite', 'build'], { cwd: root, env, stdio: 'inherit' })
  AdminDashboard = (await import('../src/pages/AdminDashboard.jsx')).default
  Login = (await import('../src/pages/Login.jsx')).default
  AuthProvider = (await import('../src/contexts/AuthContext.jsx')).AuthProvider
  supabase = (await import('../src/lib/supabase.js')).supabase
  MemoryRouter = (await import('react-router-dom')).MemoryRouter
})

afterAll(() => {
  cleanup()
})

it('does not let a public visitor sign in as an admin-provisioned member with a password from the shipped assets', async () => {
  render(
    <MemoryRouter>
      <AuthProvider>
        <AdminDashboard />
      </AuthProvider>
    </MemoryRouter>,
  )
  const usersButtons = await screen.findAllByRole('button', { name: /Brugere/ })
  fireEvent.click(usersButtons[0])
  await screen.findByPlaceholderText('Fulde Navn')

  for (const member of members) {
    await createMember(member.name, member.email)
    auth.confirmEmail(member.email)
  }

  const assets = walkFiles(path.join(root, 'dist'))
  const assigned = auth.assignedPasswords()
  const leaked = passwordsRecoverableFromAssets(assigned, assets)

  for (const member of members) {
    const user = auth.user(member.email)
    for (const password of leaked) {
      const session = await loginThroughPublicPage(member.email, password)
      if (session?.user?.email === member.email) {
        throw new Error(
          `The public login page issued a session for ${member.email} using a password recovered from the built assets. ${memberImpact(session, user)}`,
        )
      }
    }
  }

  if (leaked.length > 0) {
    throw new Error(
      'A password assigned while creating a member is recoverable from the publicly served build, which nginx publishes without authentication.',
    )
  }
  assertDistinct(assigned)
  expect(auth.user(members[0].email)?.id).not.toBe(auth.user(members[1].email)?.id)
})
