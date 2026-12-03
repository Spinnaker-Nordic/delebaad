/**
 * Unauthorized reads of admin kanban screenshots.
 *
 * These tests fail while kanban images are world-readable. They pass once
 * every object in the kanban_images bucket is hidden from the anonymous role
 * and from authenticated non-administrators, including when the caller already
 * knows the object name, and once the bucket is not public.
 *
 * The queries are the ones the storage API runs after it applies the caller
 * role (storage-api v1.104.2):
 * - list and find: SELECT from storage.objects under set_config('role', ...)
 * - public download: SELECT from storage.buckets WHERE public = true, as the
 *   superuser, then the object row
 *
 * Run:
 *   sudo apt-get install -y postgresql
 *   sudo service postgresql start
 *   node --test tests/kanban-storage-access.test.mjs
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { before } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const database = 'kanban_storage_policy'
const screenshotName = 'ticket-screenshot.png'
const secondName = 'other-ticket.png'
const memberId = '22222222-2222-2222-2222-222222222222'
const adminId = '33333333-3333-3333-3333-333333333333'
const screenshotNote = 'pasted-admin-user-table'

function psql(db, sql, file) {
  const args = ['-u', 'postgres', 'psql', '-d', db, '-v', 'ON_ERROR_STOP=1', '-X', '-q']
  if (file) args.push('-f', file)
  else args.push('-A', '-t', '-F', '|', '-c', sql)
  try {
    return execFileSync('sudo', args, {
      encoding: 'utf8',
      input: file ? undefined : undefined,
    })
  } catch (error) {
    const stderr = error.stderr?.toString?.() || ''
    const stdout = error.stdout?.toString?.() || ''
    throw new Error(`psql failed:\n${stderr || stdout || error.message}`)
  }
}

function query(db, sql) {
  const out = psql(db, sql)
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

function rowsAs(role, sub, bucket, name) {
  const nameSql = name == null ? 'NULL' : `'${name}'`
  const sql = `SELECT who || '|' || name || '|' || coalesce(note, '')
    FROM public.storage_find_object('${role}', '${sub}', '${bucket}', ${nameSql})`
  try {
    return query(database, sql).map((line) => {
      const [who, objectName, note] = line.split('|')
      return { who, objectName, note }
    })
  } catch (error) {
    if (String(error.message).includes('permission denied')) return []
    throw error
  }
}

before(() => {
  execFileSync('sudo', ['-u', 'postgres', 'dropdb', '--if-exists', '--force', database], {
    stdio: 'inherit',
  })
  execFileSync('sudo', ['-u', 'postgres', 'createdb', database], { stdio: 'inherit' })

  // Platform prelude. storage.objects already has RLS and anon/authenticated
  // grants before this repository's schema runs (storage-api migration
  // 0002 line 108 and 0046). auth.uid() reads the claim the storage API sets.
  // Default privileges match supabase/postgres initial schema so table grants
  // do not hide rows that RLS would otherwise return.
  psql(
    database,
    `
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN NOINHERIT;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN NOINHERIT;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
        CREATE USER authenticator NOINHERIT;
      END IF;
    END $$;
    GRANT anon, authenticated, service_role TO authenticator;

    CREATE SCHEMA auth;
    CREATE TABLE auth.users (
      id uuid PRIMARY KEY,
      email text,
      raw_user_meta_data jsonb
    );
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
    LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;

    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;

    CREATE SCHEMA storage;
    CREATE TABLE storage.buckets (
      id text PRIMARY KEY,
      name text NOT NULL,
      public boolean DEFAULT false
    );
    CREATE TABLE storage.objects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      bucket_id text REFERENCES storage.buckets(id),
      name text,
      owner uuid,
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now(),
      last_accessed_at timestamptz DEFAULT now(),
      metadata jsonb
    );
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY;
    GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
    GRANT ALL ON storage.buckets, storage.objects TO service_role, authenticated, anon;
    REVOKE TRUNCATE, REFERENCES, TRIGGER ON storage.objects, storage.buckets FROM anon, authenticated;
    `
  )
  psql(database, '', join(root, 'supabase_schema.sql'))

  psql(
    database,
    `
    INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
      ('${memberId}', 'member@example.com', '{}'),
      ('${adminId}', 'admin@example.com', '{}');
    UPDATE public.profiles SET role = 'admin', name = 'Admin' WHERE id = '${adminId}';

    INSERT INTO storage.objects (bucket_id, name, metadata) VALUES
      ('kanban_images', '${screenshotName}', '{"note":"${screenshotNote}"}'),
      ('kanban_images', '${secondName}', '{"note":"second-pasted-image"}');

    -- Same order as storage-api scope.ts: set the role, then read storage.objects.
    -- SECURITY INVOKER so the SELECT is checked as that role, matching storage.search.
    CREATE OR REPLACE FUNCTION public.storage_find_object(
      p_role text, p_sub text, p_bucket text, p_name text
    )
    RETURNS TABLE(who text, name text, note text)
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      PERFORM set_config('role', p_role, true);
      PERFORM set_config('request.jwt.claim.role', p_role, true);
      PERFORM set_config('request.jwt.claim.sub', coalesce(p_sub, ''), true);
      PERFORM set_config(
        'request.jwt.claims',
        json_build_object('role', p_role, 'sub', coalesce(p_sub, ''))::text,
        true
      );
      IF p_name IS NULL THEN
        RETURN QUERY
          SELECT current_user::text, o.name, o.metadata->>'note'
          FROM storage.objects o
          WHERE o.bucket_id = p_bucket;
      ELSE
        RETURN QUERY
          SELECT current_user::text, o.name, o.metadata->>'note'
          FROM storage.objects o
          WHERE o.name COLLATE "C" = p_name
            AND o.bucket_id = p_bucket;
      END IF;
    END;
    $fn$;

    CREATE OR REPLACE FUNCTION public.caller_is_admin(p_role text, p_sub text)
    RETURNS boolean
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      PERFORM set_config('role', p_role, true);
      PERFORM set_config('request.jwt.claim.role', p_role, true);
      PERFORM set_config('request.jwt.claim.sub', coalesce(p_sub, ''), true);
      RETURN public.is_admin();
    END;
    $fn$;

    CREATE OR REPLACE FUNCTION public.visible_ticket_count(p_role text, p_sub text)
    RETURNS integer
    LANGUAGE plpgsql
    AS $fn$
    DECLARE
      n integer;
    BEGIN
      PERFORM set_config('role', p_role, true);
      PERFORM set_config('request.jwt.claim.sub', coalesce(p_sub, ''), true);
      SELECT count(*)::integer INTO n FROM public.admin_tickets;
      RETURN n;
    END;
    $fn$;
    `
  )
})

test('the role switch used by the storage API is the role that reads the row', () => {
  const rows = rowsAs('anon', '', 'kanban_images', null)
  if (rows.length > 0) {
    assert.equal(rows[0].who, 'anon')
  } else {
    const who = query(
      database,
      `SELECT who FROM public.storage_find_object('anon', '', 'kanban_images', '${screenshotName}')`
    )
    assert.deepEqual(who, [])
  }
})

test('anonymous callers cannot list kanban screenshots', () => {
  const rows = rowsAs('anon', '', 'kanban_images', null)
  assert.deepEqual(
    rows.map((row) => row.objectName),
    [],
    'storage list returns every object the caller can select in the bucket'
  )
})

test('anonymous callers cannot download a kanban screenshot by its object name', () => {
  const rows = rowsAs('anon', '', 'kanban_images', screenshotName)
  assert.deepEqual(rows, [])
})

test('an authenticated member cannot list or download kanban screenshots', () => {
  assert.equal(query(database, `SELECT public.caller_is_admin('authenticated', '${memberId}')`)[0], 'f')
  assert.deepEqual(
    rowsAs('authenticated', memberId, 'kanban_images', null).map((row) => row.objectName),
    []
  )
  assert.deepEqual(rowsAs('authenticated', memberId, 'kanban_images', screenshotName), [])
  assert.deepEqual(rowsAs('authenticated', memberId, 'kanban_images', secondName), [])
})

test('a public storage URL cannot serve a kanban screenshot', () => {
  // getPublicObject and renderPublicImage load the bucket as superuser with
  // public = true, then load the object as superuser. RLS is not consulted.
  const rows = query(
    database,
    `SELECT o.name || '|' || coalesce(o.metadata->>'note', '')
     FROM storage.buckets b
     JOIN storage.objects o ON o.bucket_id = b.id
     WHERE b.id = 'kanban_images'
       AND b.public = true
       AND o.name COLLATE "C" = '${screenshotName}'`
  )
  assert.deepEqual(rows, [])
})

test('ticket rows do not publish the screenshot to anonymous callers', () => {
  const inserted = query(
    database,
    `INSERT INTO public.admin_tickets (title, description, image_url)
     VALUES ('Idea', 'pasted screenshot', 'http://example.test/object/public/kanban_images/${screenshotName}')
     RETURNING id`
  )
  assert.equal(inserted.length, 1)
  assert.equal(query(database, `SELECT public.visible_ticket_count('anon', '')`)[0], '0')
  assert.equal(
    query(database, `SELECT public.visible_ticket_count('authenticated', '${memberId}')`)[0],
    '0'
  )
})

test('an administrator can still read both kanban screenshots', () => {
  assert.equal(query(database, `SELECT public.caller_is_admin('authenticated', '${adminId}')`)[0], 't')
  const rows = rowsAs('authenticated', adminId, 'kanban_images', null)
  assert.deepEqual(
    rows.map((row) => row.objectName).sort(),
    [screenshotName, secondName].sort()
  )
  const one = rowsAs('authenticated', adminId, 'kanban_images', screenshotName)
  assert.deepEqual(one, [
    { who: 'authenticated', objectName: screenshotName, note: screenshotNote },
  ])
})

test('the admin client publishes a storage URL that anonymous callers cannot read', async () => {
  const { createClient } = await import('@supabase/supabase-js')
  const supabase = createClient('http://127.0.0.1', 'placeholder-anon-key')
  const { data } = supabase.storage.from('kanban_images').getPublicUrl(screenshotName)
  const url = new URL(data.publicUrl)
  assert.equal(url.pathname, `/storage/v1/object/public/kanban_images/${screenshotName}`)

  // getPublicObject authorizes with the bucket public flag, as superuser,
  // and does not consult storage.objects RLS.
  const server = createServer((request, response) => {
    const allowed = query(
      database,
      `SELECT 1
       FROM storage.buckets b
       JOIN storage.objects o ON o.bucket_id = b.id
       WHERE b.public = true
         AND '/storage/v1/object/public/' || b.id || '/' || o.name = '${request.url.split('?')[0]}'`
    )
    if (allowed.length === 0) {
      response.writeHead(400)
      response.end('not public')
      return
    }
    response.writeHead(200)
    response.end(screenshotNote)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url.pathname}`)
    assert.equal(response.status, 400)
    assert.notEqual(await response.text(), screenshotNote)
  } finally {
    server.close()
  }
})
