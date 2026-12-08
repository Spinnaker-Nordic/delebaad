/**
 * Revoked boat members must not be able to delete maintenance rows they
 * created after their membership is gone.
 *
 * The app deletes through PostgREST (@supabase/postgrest-js 2.100.1
 * PostgrestQueryBuilder.delete, shipped by @supabase/supabase-js 2.100.1).
 * PostgREST 14.18 runs that as the authenticated role with
 * set_config('request.jwt.claims', ...) and set_config('role', ...)
 * (src/PostgREST/Query/PreQuery.hs), then:
 *
 *   WITH pgrst_source AS (
 *     DELETE FROM <table> [WHERE <filter>] RETURNING 1
 *   )
 *   SELECT count(*) FROM (SELECT * FROM pgrst_source) _postgrest_t;
 *
 * RETURNING 1 is what returningF emits when the request has no select list
 * (src/PostgREST/Query/SqlFragment.hs). A DELETE whose WHERE or RETURNING
 * clause reads a column of the table is also filtered by SELECT policies
 * (PostgreSQL 16 CREATE POLICY, DELETE command, footnote [a]). A delete
 * with no filter does not read a column, so only the DELETE policy applies.
 * That is the call that removes a former member's rows today:
 * supabase.from(table).delete() with no .eq().
 *
 * These tests fail while that DELETE policy still lets the creator through
 * without a current membership on the same boat. They pass once it does not.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const schemaPath = path.join(repoRoot, 'supabase_schema.sql')
const DB = 'delebaad_revoked_delete_test'

const adminId = '11111111-1111-4111-8111-111111111111'
const sailorId = '22222222-2222-4222-8222-222222222222'
const crewId = '33333333-3333-4333-8333-333333333333'
const boatA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const boatB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const taskA = 'aaaa1111-1111-4111-8111-111111111111'
const taskB = 'bbbb1111-1111-4111-8111-111111111111'
const taskCrew = 'aaaa2222-2222-4222-8222-222222222222'
const expenseA = 'cccc1111-1111-4111-8111-111111111111'
const expenseB = 'dddd1111-1111-4111-8111-111111111111'
const expenseCrew = 'cccc2222-2222-4222-8222-222222222222'
const logA = 'eeee1111-1111-4111-8111-111111111111'
const logB = 'ffff1111-1111-4111-8111-111111111111'
const logCrew = 'eeee2222-2222-4222-8222-222222222222'
const bookingA = '99991111-1111-4111-8111-111111111111'
const bookingB = '99992222-2222-4222-8222-222222222222'
const bookingCrew = '99993333-3333-4333-8333-333333333333'

function psql(database, args) {
  try {
    return execFileSync('sudo', ['-u', 'postgres', 'psql', '-d', database, '-v', 'ON_ERROR_STOP=1', '--no-psqlrc', ...args], {
      encoding: 'utf8',
    })
  } catch (error) {
    const stderr = error.stderr ? error.stderr.toString() : ''
    const stdout = error.stdout ? error.stdout.toString() : ''
    throw new Error(`psql failed:\n${stdout}\n${stderr}\n${error.message}`)
  }
}

function sql(database, statement) {
  return psql(database, ['-At', '-c', statement])
}

function sqlFile(database, file) {
  return psql(database, ['-f', file])
}

function sqlInput(database, statement) {
  try {
    return execFileSync('sudo', ['-u', 'postgres', 'psql', '-d', database, '-v', 'ON_ERROR_STOP=1', '--no-psqlrc'], {
      encoding: 'utf8',
      input: statement,
    })
  } catch (error) {
    const stderr = error.stderr ? error.stderr.toString() : ''
    const stdout = error.stdout ? error.stdout.toString() : ''
    throw new Error(`psql failed:\n${stdout}\n${stderr}\n${error.message}`)
  }
}

function quote(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

// Same session switch PostgREST 14.18 performs before the DELETE.
function asUser(userId, statement) {
  const claims = JSON.stringify({ sub: userId, role: 'authenticated' })
  sql(DB, `
    BEGIN;
    SELECT set_config('request.jwt.claims', ${quote(claims)}, true);
    SELECT set_config('role', 'authenticated', true);
    ${statement}
    COMMIT;
  `)
}

function postgrestDelete(userId, table, whereClause) {
  const where = whereClause ? `WHERE ${whereClause}` : ''
  asUser(userId, `
    WITH pgrst_source AS (
      DELETE FROM public.${table} ${where} RETURNING 1
    )
    SELECT pg_catalog.count(_postgrest_t)
    FROM (SELECT * FROM pgrst_source) _postgrest_t;
  `)
}

function columnEquals(table, column, value) {
  return `"public".${quoteIdent(table)}.${quoteIdent(column)} = ${quote(value)}`
}

function quoteIdent(ident) {
  return `"${ident.replaceAll('"', '""')}"`
}

function remaining(table, column) {
  const out = sql(DB, `SELECT ${column} FROM public.${table} ORDER BY 1`).trim()
  return out ? out.split('\n') : []
}

function resetRows() {
  sql(DB, `
    TRUNCATE public.boat_tasks, public.boat_expenses, public.boat_logs,
             public.bookings, public.boat_members, public.boats;
  `)
}

function removeSailorFromBoatA() {
  asUser(adminId, `
    DELETE FROM public.boat_members
    WHERE boat_id = ${quote(boatA)} AND user_id = ${quote(sailorId)};
  `)
}

function seed({ crewRole = 'sejler' } = {}) {
  resetRows()
  asUser(adminId, `
    INSERT INTO public.boats (id, name) VALUES
      (${quote(boatA)}, 'Boat A'),
      (${quote(boatB)}, 'Boat B');
    INSERT INTO public.boat_members (user_id, boat_id, member_role) VALUES
      (${quote(sailorId)}, ${quote(boatA)}, 'sejler'),
      (${quote(sailorId)}, ${quote(boatB)}, 'sejler'),
      (${quote(crewId)}, ${quote(boatA)}, ${quote(crewRole)});
  `)
  asUser(sailorId, `
    INSERT INTO public.boat_tasks (id, boat_id, created_by, title) VALUES
      (${quote(taskA)}, ${quote(boatA)}, auth.uid(), 'Polish hull A'),
      (${quote(taskB)}, ${quote(boatB)}, auth.uid(), 'Polish hull B');
    INSERT INTO public.boat_expenses (id, boat_id, paid_by_user_id, amount, description) VALUES
      (${quote(expenseA)}, ${quote(boatA)}, auth.uid(), 10, 'Paint A'),
      (${quote(expenseB)}, ${quote(boatB)}, auth.uid(), 20, 'Paint B');
    INSERT INTO public.boat_logs (id, boat_id, user_id, content) VALUES
      (${quote(logA)}, ${quote(boatA)}, auth.uid(), 'Log A'),
      (${quote(logB)}, ${quote(boatB)}, auth.uid(), 'Log B');
    INSERT INTO public.bookings (id, boat_id, user_id, start_date, end_date) VALUES
      (${quote(bookingA)}, ${quote(boatA)}, auth.uid(), '2026-06-01T00:00:00Z', '2026-06-02T00:00:00Z'),
      (${quote(bookingB)}, ${quote(boatB)}, auth.uid(), '2026-07-01T00:00:00Z', '2026-07-02T00:00:00Z');
  `)
  asUser(crewId, `
    INSERT INTO public.boat_tasks (id, boat_id, created_by, title) VALUES
      (${quote(taskCrew)}, ${quote(boatA)}, auth.uid(), 'Crew task');
    INSERT INTO public.boat_expenses (id, boat_id, paid_by_user_id, amount, description) VALUES
      (${quote(expenseCrew)}, ${quote(boatA)}, auth.uid(), 30, 'Crew paint');
    INSERT INTO public.boat_logs (id, boat_id, user_id, content) VALUES
      (${quote(logCrew)}, ${quote(boatA)}, auth.uid(), 'Crew log');
    INSERT INTO public.bookings (id, boat_id, user_id, start_date, end_date) VALUES
      (${quote(bookingCrew)}, ${quote(boatA)}, auth.uid(), '2026-08-01T00:00:00Z', '2026-08-02T00:00:00Z');
  `)
  removeSailorFromBoatA()
}

before(() => {
  sql('postgres', `DROP DATABASE IF EXISTS ${DB};`)
  sql('postgres', `
    DO $$ BEGIN CREATE ROLE anon NOLOGIN NOINHERIT; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE authenticated NOLOGIN NOINHERIT; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
  `)
  sql('postgres', `CREATE DATABASE ${DB};`)

  const harness = `
    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;

    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth.users (
      id uuid PRIMARY KEY,
      email varchar(255),
      raw_user_meta_data jsonb
    );
    -- Latest auth.uid() in supabase/auth migrations (20220224000811_update_auth_functions.up.sql)
    -- at commit 0c8e2523a25d295cc56ad8dda3175bb0d131fcae. No later migration replaces it.
    CREATE OR REPLACE FUNCTION auth.uid()
    RETURNS uuid
    LANGUAGE sql
    STABLE
    AS $$
      SELECT coalesce(
        nullif(current_setting('request.jwt.claim.sub', true), ''),
        (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
      )::uuid
    $$;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;

    CREATE SCHEMA IF NOT EXISTS storage;
    CREATE TABLE IF NOT EXISTS storage.buckets (
      id text PRIMARY KEY,
      name text,
      public boolean
    );
    CREATE TABLE IF NOT EXISTS storage.objects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      bucket_id text,
      name text
    );
    GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
    GRANT ALL ON storage.buckets, storage.objects TO anon, authenticated, service_role;
  `
  sqlInput(DB, harness)
  sqlFile(DB, schemaPath)

  sql(DB, `
    INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
      (${quote(adminId)}, 'admin@example.test', '{"full_name":"Admin"}'),
      (${quote(sailorId)}, 'sailor@example.test', '{"full_name":"Sailor"}'),
      (${quote(crewId)}, 'crew@example.test', '{"full_name":"Crew"}');
    UPDATE public.profiles SET role = 'admin' WHERE id = ${quote(adminId)};
  `)
})

after(() => {
  sql('postgres', `DROP DATABASE IF EXISTS ${DB};`)
})

test('unfiltered task delete leaves tasks on a boat the creator has left', () => {
  seed()
  postgrestDelete(sailorId, 'boat_tasks')
  const titles = remaining('boat_tasks', 'title')
  assert.deepEqual(titles, ['Crew task', 'Polish hull A'])
})

test('task delete filtered by creator leaves the revoked boat and removes only the current one', () => {
  seed()
  postgrestDelete(sailorId, 'boat_tasks', columnEquals('boat_tasks', 'created_by', sailorId))
  const titles = remaining('boat_tasks', 'title')
  assert.deepEqual(titles, ['Crew task', 'Polish hull A'])
})

test('task delete filtered by id does not remove a task on a boat the creator has left', () => {
  seed()
  postgrestDelete(sailorId, 'boat_tasks', columnEquals('boat_tasks', 'id', taskA))
  const titles = remaining('boat_tasks', 'title')
  assert.ok(titles.includes('Polish hull A'))
  assert.ok(titles.includes('Polish hull B'))
  assert.ok(titles.includes('Crew task'))
})

test('unfiltered expense delete leaves expenses on a boat the payer has left', () => {
  seed()
  postgrestDelete(sailorId, 'boat_expenses')
  assert.deepEqual(remaining('boat_expenses', 'description'), ['Crew paint', 'Paint A'])
})

test('expense delete filtered by payer leaves the revoked boat and removes only the current one', () => {
  seed()
  postgrestDelete(sailorId, 'boat_expenses', columnEquals('boat_expenses', 'paid_by_user_id', sailorId))
  assert.deepEqual(remaining('boat_expenses', 'description'), ['Crew paint', 'Paint A'])
})

test('unfiltered log delete leaves logs on a boat the author has left', () => {
  seed()
  postgrestDelete(sailorId, 'boat_logs')
  assert.deepEqual(remaining('boat_logs', 'content'), ['Crew log', 'Log A'])
})

test('log delete filtered by author leaves the revoked boat and removes only the current one', () => {
  seed()
  postgrestDelete(sailorId, 'boat_logs', columnEquals('boat_logs', 'user_id', sailorId))
  assert.deepEqual(remaining('boat_logs', 'content'), ['Crew log', 'Log A'])
})

test('unfiltered booking delete leaves bookings on a boat the booker has left', () => {
  seed()
  postgrestDelete(sailorId, 'bookings')
  assert.deepEqual(remaining('bookings', 'id'), [bookingA, bookingCrew].sort())
})

test('booking delete filtered by booker leaves the revoked boat and removes only the current one', () => {
  seed()
  postgrestDelete(sailorId, 'bookings', columnEquals('bookings', 'user_id', sailorId))
  assert.deepEqual(remaining('bookings', 'id'), [bookingA, bookingCrew].sort())
})

test('booking delete filtered by id does not remove a booking on a boat the booker has left', () => {
  seed()
  postgrestDelete(sailorId, 'bookings', columnEquals('bookings', 'id', bookingA))
  const ids = remaining('bookings', 'id')
  assert.ok(ids.includes(bookingA))
  assert.ok(ids.includes(bookingB))
  assert.ok(ids.includes(bookingCrew))
})

test('a current boatswain can still delete a task they did not create', () => {
  seed({ crewRole: 'baadsmand' })
  postgrestDelete(crewId, 'boat_tasks', columnEquals('boat_tasks', 'id', taskA))
  const titles = remaining('boat_tasks', 'title')
  assert.ok(!titles.includes('Polish hull A'))
  assert.ok(titles.includes('Crew task'))
})

test('removing a member deletes only the membership row and keeps the tasks', () => {
  seed()
  const members = remaining('boat_members', 'user_id || \' \' || boat_id')
  assert.ok(!members.some((row) => row.startsWith(sailorId) && row.endsWith(boatA)))
  assert.ok(remaining('boat_tasks', 'title').includes('Polish hull A'))
})
