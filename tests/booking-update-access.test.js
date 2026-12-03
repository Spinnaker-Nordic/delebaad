/**
 * Access-control spec for booking updates.
 *
 * These tests fail while a member of one boat can retarget a booking they own
 * onto a boat they were never added to. They pass once an update is rejected
 * unless the caller belongs to the boat stored on the row afterwards.
 *
 * The HTTP calls are the ones @supabase/postgrest-js 2.100.1 sends
 * (PATCH with the JSON body, id=eq.<id>) to PostgREST 14.18, which is the
 * REST version pinned by the Supabase stack this schema is written for.
 * PostgREST applies the request as the authenticated role with request.jwt.claims
 * set, and the schema's RLS policies are what allow or reject the write.
 *
 * Run:
 *   sudo apt-get install -y postgresql postgresql-client
 *   node --test tests/booking-update-access.test.js
 *
 * POSTGREST_BIN may point at a PostgREST 14.18 binary. Otherwise the test
 * downloads that release into the temp directory.
 *
 * boat_tasks, boat_logs, and boat_expenses are not covered here. Their update
 * policies do not let a member move a row onto a boat they do not belong to.
 * Upsert is covered because PostgREST turns it into INSERT ... ON CONFLICT DO
 * UPDATE; with one JSON body that path is already rejected by the insert check.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { once } from 'node:events'
import { createWriteStream } from 'node:fs'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test, before, after } from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const schemaPath = path.join(repoRoot, 'supabase_schema.sql')

const ATTACKER = '11111111-1111-1111-1111-111111111111'
const VICTIM = '22222222-2222-2222-2222-222222222222'
const OWN_BOAT = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const SECOND_OWN_BOAT = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
const VICTIM_BOAT = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'

const OUTSIDE_CALENDAR = {
  start_date: '2030-05-01T00:00:00.000Z',
  end_date: '2030-05-20T00:00:00.000Z',
}

let ctx

function findTool(name) {
  const candidates = [
    name,
    `/usr/lib/postgresql/16/bin/${name}`,
    `/usr/lib/postgresql/17/bin/${name}`,
    `/usr/lib/postgresql/18/bin/${name}`,
  ]
  let lastError
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' })
      return candidate
    } catch (error) {
      lastError = error
    }
  }
  throw new Error(
    `PostgreSQL tool "${name}" was not found (${lastError?.message ?? 'no candidate'}). Install the server and client packages, then rerun this test.`
  )
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

function signJwt(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const signature = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url')
  return `${header}.${body}.${signature}`
}

function userToken(secret, sub) {
  const now = Math.floor(Date.now() / 1000)
  return signJwt(
    {
      aud: 'authenticated',
      role: 'authenticated',
      sub,
      iat: now - 10,
      exp: now + 60 * 60,
    },
    secret
  )
}

async function run(bin, args, options = {}) {
  const child = spawn(bin, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const [code] = await once(child, 'close')
  if (code !== 0) {
    throw new Error(`${path.basename(bin)} exited ${code}\n${redact(stderr || stdout)}`)
  }
  return stdout
}

function redact(text) {
  return text
    .replace(/jwt-secret\s*=\s*\S+/gi, 'jwt-secret=[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer [redacted]')
}

async function psqlStdin(ctx, sql, user = 'postgres') {
  const child = spawn(
    ctx.psqlBin,
    ['-h', ctx.socketDir, '-p', String(ctx.pgPort), '-U', user, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-X', '-q', '-t', '-A'],
    { env: { ...process.env, PGUSER: user }, stdio: ['pipe', 'pipe', 'pipe'] }
  )
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  child.stdin.end(sql)
  const [code] = await once(child, 'close')
  if (code !== 0) {
    throw new Error(`psql exited ${code}\n${redact(stderr || stdout)}\nSQL:\n${sql}`)
  }
  return stdout.trim()
}

async function queryJson(ctx, sql) {
  const raw = await psqlStdin(ctx, `select coalesce(json_agg(t), '[]'::json)::text from (${sql}) t;`)
  return JSON.parse(raw)
}

async function ensurePostgrest(dir) {
  if (process.env.POSTGREST_BIN) return process.env.POSTGREST_BIN
  const destDir = path.join(dir, 'postgrest')
  const bin = path.join(destDir, 'postgrest')
  try {
    await access(bin)
    return bin
  } catch {
    // download below
  }
  const archive = path.join(dir, 'postgrest.tar.xz')
  await run('curl', [
    '-fsSL',
    '-o',
    archive,
    'https://github.com/PostgREST/postgrest/releases/download/v14.18/postgrest-v14.18-linux-static-x86-64.tar.xz',
  ])
  await run('mkdir', ['-p', destDir])
  await run('tar', ['-xJf', archive, '-C', destDir])
  return bin
}

async function waitForHttp(url, timeoutMs) {
  const started = Date.now()
  let last = ''
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url)
      if (response.ok || response.status === 404) return
      last = `status ${response.status}`
    } catch (error) {
      last = error.message
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`PostgREST did not become ready: ${last}`)
}

async function api(ctx, token, method, resource, body, extraHeaders = {}) {
  const headers = {
    Accept: 'application/json',
    ...extraHeaders,
  }
  if (token) headers.Authorization = `Bearer ${token}`
  let payload
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const response = await fetch(`${ctx.api}${resource}`, { method, headers, body: payload })
  const text = await response.text()
  let parsed = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = text
    }
  }
  return { status: response.status, body: parsed }
}

async function bookingRow(ctx, id) {
  const rows = await queryJson(
    ctx,
    `select id::text, boat_id::text, user_id::text, start_date, end_date from public.bookings where id = '${id}'`
  )
  return rows[0] ?? null
}

async function countOnBoat(ctx, boatId) {
  const rows = await queryJson(ctx, `select count(*)::int as n from public.bookings where boat_id = '${boatId}'`)
  return rows[0].n
}

function assertNoForeignBoat(response, foreignBoatId) {
  if (!Array.isArray(response.body)) {
    assert.ok(response.status >= 400, `write was accepted (status ${response.status})`)
    return
  }
  for (const row of response.body) {
    assert.notEqual(row.boat_id, foreignBoatId)
  }
}

describe('booking update access control', { concurrency: 1 }, () => {
  before(async () => {
    const work = await mkdtemp(path.join(tmpdir(), 'booking-rls-'))
    const socketDir = path.join(work, 'sock')
    const dataDir = path.join(work, 'data')
    await run('mkdir', ['-p', socketDir])
    const initdb = findTool('initdb')
    const pgCtl = findTool('pg_ctl')
    const psqlBin = findTool('psql')
    await run(initdb, ['-D', dataDir, '--username=postgres', '--auth=trust', '--no-instructions'])
    const pgPort = await freePort()
    const log = path.join(work, 'postgres.log')
    await run(pgCtl, ['-D', dataDir, '-l', log, '-o', `-p ${pgPort} -k ${socketDir}`, 'start'])

    const jwtSecret = crypto.randomBytes(48).toString('hex')
    ctx = {
      work,
      socketDir,
      dataDir,
      pgPort,
      pgCtl,
      psqlBin,
      log,
      jwtSecret,
    }

    // Platform objects the schema assumes. auth.uid() is the body installed by
    // GoTrue v2.199.0 (supabase/auth migration 20220224000811). Table grants match
    // supabase/postgres init-scripts/00000000000000-initial-schema.sql default privileges.
    await psqlStdin(
      ctx,
      `
      create role anon nologin noinherit;
      create role authenticated nologin noinherit;
      create role service_role nologin noinherit bypassrls;
      create user authenticator noinherit login;
      grant anon to authenticator;
      grant authenticated to authenticator;
      grant service_role to authenticator;
      grant usage on schema public to postgres, anon, authenticated, service_role, authenticator;
      alter default privileges for role postgres in schema public grant all on tables to postgres, anon, authenticated, service_role;
      alter default privileges for role postgres in schema public grant all on sequences to postgres, anon, authenticated, service_role;
      alter default privileges for role postgres in schema public grant all on functions to postgres, anon, authenticated, service_role;

      create schema auth;
      create table auth.users (
        id uuid primary key,
        email text,
        raw_user_meta_data jsonb
      );
      create or replace function auth.uid()
      returns uuid
      language sql
      stable
      as $$
        select
        coalesce(
          nullif(current_setting('request.jwt.claim.sub', true), ''),
          (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
        )::uuid
      $$;
      grant usage on schema auth to anon, authenticated, service_role, authenticator;
      grant execute on function auth.uid() to anon, authenticated, service_role;

      create schema storage;
      create table storage.buckets (
        id text primary key,
        name text,
        public boolean
      );
      create table storage.objects (
        id uuid primary key default gen_random_uuid(),
        bucket_id text,
        name text
      );
      grant usage on schema storage to postgres, anon, authenticated, service_role, authenticator;
      `
    )
    await psqlStdin(ctx, await readFile(schemaPath, 'utf8'))

    await psqlStdin(
      ctx,
      `
      insert into auth.users (id, email, raw_user_meta_data) values
        ('${ATTACKER}', 'attacker@example.test', '{"full_name":"attacker"}'),
        ('${VICTIM}', 'victim@example.test', '{"full_name":"victim"}');
      insert into public.boats (id, name) values
        ('${OWN_BOAT}', 'Own boat'),
        ('${SECOND_OWN_BOAT}', 'Second own boat'),
        ('${VICTIM_BOAT}', 'Victim boat');
      insert into public.boat_members (user_id, boat_id, member_role) values
        ('${ATTACKER}', '${OWN_BOAT}', 'sejler'),
        ('${ATTACKER}', '${SECOND_OWN_BOAT}', 'sejler'),
        ('${VICTIM}', '${VICTIM_BOAT}', 'sejler');
      `
    )

    const apiPort = await freePort()
    const configPath = path.join(work, 'postgrest.conf')
    const config = [
      `db-uri = "postgresql://authenticator@127.0.0.1:${pgPort}/postgres"`,
      'db-schemas = "public"',
      'db-anon-role = "anon"',
      'db-extra-search-path = "public"',
      `jwt-secret = "${jwtSecret}"`,
      'server-host = "127.0.0.1"',
      `server-port = ${apiPort}`,
    ].join('\n')
    await writeFile(configPath, config, { mode: 0o600 })
    const postgrestBin = await ensurePostgrest(work)
    const postgrestLog = createWriteStream(path.join(work, 'postgrest.log'))
    const postgrest = spawn(postgrestBin, [configPath], { stdio: ['ignore', 'pipe', 'pipe'] })
    postgrest.stdout.pipe(postgrestLog)
    postgrest.stderr.pipe(postgrestLog)
    ctx.postgrest = postgrest
    ctx.api = `http://127.0.0.1:${apiPort}`
    ctx.attacker = userToken(jwtSecret, ATTACKER)
    ctx.victim = userToken(jwtSecret, VICTIM)
    try {
      await waitForHttp(ctx.api, 10000)
    } catch (error) {
      postgrest.kill('SIGTERM')
      throw error
    }
  })

  after(async () => {
    if (!ctx) return
    if (ctx.postgrest) {
      ctx.postgrest.kill('SIGTERM')
      await once(ctx.postgrest, 'close').catch(() => {})
    }
    if (ctx.pgCtl && ctx.dataDir) {
      await run(ctx.pgCtl, ['-D', ctx.dataDir, 'stop', '-m', 'fast']).catch(() => {})
    }
    if (ctx.work) await rm(ctx.work, { recursive: true, force: true })
  })

  test('anonymous callers can read every boat id', async () => {
    const listed = await api(ctx, null, 'GET', '/boats?select=id,name&order=name.asc')
    assert.equal(listed.status, 200)
    const names = listed.body.map((boat) => boat.name).sort()
    assert.deepEqual(names, ['Own boat', 'Second own boat', 'Victim boat'])
    const victim = listed.body.find((boat) => boat.name === 'Victim boat')
    assert.equal(victim.id, VICTIM_BOAT)
  })

  test('a member cannot insert a booking directly onto a boat they do not belong to', async () => {
    const before = await countOnBoat(ctx, VICTIM_BOAT)
    const created = await api(ctx, ctx.attacker, 'POST', '/bookings', {
      boat_id: VICTIM_BOAT,
      user_id: ATTACKER,
      start_date: '2030-04-10T06:00:00.000Z',
      end_date: '2030-04-10T09:00:00.000Z',
    }, { Prefer: 'return=representation' })
    assert.ok(created.status >= 400, `direct insert was stored (status ${created.status})`)
    assert.equal(await countOnBoat(ctx, VICTIM_BOAT), before)
  })

  test('a member cannot retarget an owned booking onto a boat listed publicly, keeping a calendar timeslot', async () => {
    const boats = await api(ctx, null, 'GET', '/boats?select=id,name')
    const victimBoatId = boats.body.find((boat) => boat.name === 'Victim boat').id
    const ownBoatId = boats.body.find((boat) => boat.name === 'Own boat').id
    assert.notEqual(victimBoatId, ownBoatId)

    const created = await api(ctx, ctx.attacker, 'POST', '/bookings', {
      boat_id: ownBoatId,
      user_id: ATTACKER,
      start_date: '2030-04-10T06:00:00.000Z',
      end_date: '2030-04-10T09:00:00.000Z',
    }, { Prefer: 'return=representation' })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const bookingId = created.body[0].id
    const victimBefore = await countOnBoat(ctx, victimBoatId)

    const moved = await api(ctx, ctx.attacker, 'PATCH', `/bookings?id=eq.${bookingId}`, {
      boat_id: victimBoatId,
    }, { Prefer: 'return=representation' })

    const stored = await bookingRow(ctx, bookingId)
    assert.equal(stored.boat_id, ownBoatId, 'update wrote a boat the caller was not a member of')
    assert.equal(stored.user_id, ATTACKER)
    assert.equal(stored.start_date && new Date(stored.start_date).toISOString(), '2030-04-10T06:00:00.000Z')
    assert.equal(await countOnBoat(ctx, victimBoatId), victimBefore)
    assertNoForeignBoat(moved, victimBoatId)

    const victimBooks = await api(ctx, ctx.victim, 'POST', '/bookings', {
      boat_id: victimBoatId,
      user_id: VICTIM,
      start_date: '2030-04-10T06:00:00.000Z',
      end_date: '2030-04-10T09:00:00.000Z',
    }, { Prefer: 'return=representation' })
    assert.equal(victimBooks.status, 201, `victim lost the slot: ${JSON.stringify(victimBooks.body)}`)
  })

  test('a member cannot retarget an owned booking onto another boat with a range the calendar never offers', async () => {
    const created = await api(ctx, ctx.attacker, 'POST', '/bookings', {
      boat_id: OWN_BOAT,
      user_id: ATTACKER,
      start_date: '2030-03-01T06:00:00.000Z',
      end_date: '2030-03-01T09:00:00.000Z',
    }, { Prefer: 'return=representation' })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const bookingId = created.body[0].id
    const victimBefore = await countOnBoat(ctx, VICTIM_BOAT)

    const moved = await api(ctx, ctx.attacker, 'PATCH', `/bookings?id=eq.${bookingId}`, {
      boat_id: VICTIM_BOAT,
      start_date: OUTSIDE_CALENDAR.start_date,
      end_date: OUTSIDE_CALENDAR.end_date,
    }, { Prefer: 'return=representation' })

    const stored = await bookingRow(ctx, bookingId)
    assert.equal(stored.boat_id, OWN_BOAT, 'update wrote a boat the caller was not a member of')
    assert.equal(new Date(stored.start_date).toISOString(), '2030-03-01T06:00:00.000Z')
    assert.equal(new Date(stored.end_date).toISOString(), '2030-03-01T09:00:00.000Z')
    assert.equal(await countOnBoat(ctx, VICTIM_BOAT), victimBefore)
    assertNoForeignBoat(moved, VICTIM_BOAT)

    const victimBooks = await api(ctx, ctx.victim, 'POST', '/bookings', {
      boat_id: VICTIM_BOAT,
      user_id: VICTIM,
      ...OUTSIDE_CALENDAR,
    }, { Prefer: 'return=representation' })
    assert.equal(victimBooks.status, 201, `victim lost the range: ${JSON.stringify(victimBooks.body)}`)
  })

  test('a member can still change the dates of a booking that stays on their own boat', async () => {
    const created = await api(ctx, ctx.attacker, 'POST', '/bookings', {
      boat_id: OWN_BOAT,
      user_id: ATTACKER,
      start_date: '2030-04-11T06:00:00.000Z',
      end_date: '2030-04-11T09:00:00.000Z',
    }, { Prefer: 'return=representation' })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const bookingId = created.body[0].id

    const updated = await api(ctx, ctx.attacker, 'PATCH', `/bookings?id=eq.${bookingId}`, {
      start_date: '2030-04-11T09:00:00.000Z',
      end_date: '2030-04-11T12:00:00.000Z',
    }, { Prefer: 'return=representation' })
    assert.equal(updated.status, 200, JSON.stringify(updated.body))
    const stored = await bookingRow(ctx, bookingId)
    assert.equal(stored.boat_id, OWN_BOAT)
    assert.equal(new Date(stored.start_date).toISOString(), '2030-04-11T09:00:00.000Z')
    assert.equal(new Date(stored.end_date).toISOString(), '2030-04-11T12:00:00.000Z')
  })

  test('a member can move a booking between boats they belong to', async () => {
    const created = await api(ctx, ctx.attacker, 'POST', '/bookings', {
      boat_id: OWN_BOAT,
      user_id: ATTACKER,
      start_date: '2030-04-12T12:00:00.000Z',
      end_date: '2030-04-12T15:00:00.000Z',
    }, { Prefer: 'return=representation' })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const bookingId = created.body[0].id

    const moved = await api(ctx, ctx.attacker, 'PATCH', `/bookings?id=eq.${bookingId}`, {
      boat_id: SECOND_OWN_BOAT,
    }, { Prefer: 'return=representation' })
    assert.equal(moved.status, 200, JSON.stringify(moved.body))
    const stored = await bookingRow(ctx, bookingId)
    assert.equal(stored.boat_id, SECOND_OWN_BOAT)
    assert.equal(stored.user_id, ATTACKER)
  })

  test('a member cannot update a booking they do not own', async () => {
    const created = await api(ctx, ctx.attacker, 'POST', '/bookings', {
      boat_id: OWN_BOAT,
      user_id: ATTACKER,
      start_date: '2030-04-13T15:00:00.000Z',
      end_date: '2030-04-13T18:00:00.000Z',
    }, { Prefer: 'return=representation' })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const bookingId = created.body[0].id

    const moved = await api(ctx, ctx.victim, 'PATCH', `/bookings?id=eq.${bookingId}`, {
      boat_id: VICTIM_BOAT,
      start_date: '2030-09-01T06:00:00.000Z',
      end_date: '2030-09-01T09:00:00.000Z',
    }, { Prefer: 'return=representation' })

    const stored = await bookingRow(ctx, bookingId)
    assert.equal(stored.boat_id, OWN_BOAT)
    assert.equal(stored.user_id, ATTACKER)
    assert.equal(new Date(stored.start_date).toISOString(), '2030-04-13T15:00:00.000Z')
    assertNoForeignBoat(moved, VICTIM_BOAT)
  })

  test('an upsert whose payload names another boat does not move an owned booking', async () => {
    const created = await api(ctx, ctx.attacker, 'POST', '/bookings', {
      boat_id: OWN_BOAT,
      user_id: ATTACKER,
      start_date: '2030-04-14T18:00:00.000Z',
      end_date: '2030-04-14T21:00:00.000Z',
    }, { Prefer: 'return=representation' })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const bookingId = created.body[0].id
    const victimBefore = await countOnBoat(ctx, VICTIM_BOAT)

    const upserted = await api(ctx, ctx.attacker, 'POST', '/bookings?on_conflict=id', {
      id: bookingId,
      boat_id: VICTIM_BOAT,
      user_id: ATTACKER,
      start_date: '2030-10-01T06:00:00.000Z',
      end_date: '2030-10-02T06:00:00.000Z',
    }, { Prefer: 'return=representation,resolution=merge-duplicates' })

    const stored = await bookingRow(ctx, bookingId)
    assert.equal(stored.boat_id, OWN_BOAT)
    assert.equal(new Date(stored.start_date).toISOString(), '2030-04-14T18:00:00.000Z')
    assert.ok(upserted.status >= 400, `upsert retarget returned ${upserted.status}`)
    assert.equal(await countOnBoat(ctx, VICTIM_BOAT), victimBefore)
  })
})
