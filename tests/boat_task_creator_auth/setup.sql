-- Test harness only. Mirrors the Supabase API roles and auth.uid() the
-- schema policies call, then grants the same default table privileges the
-- hosted project gives anon/authenticated/service_role.
--
-- auth.uid() matches supabase/postgres migrations/schema-17.sql:
--   select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
-- Default privileges match supabase/postgres
-- migrations/db/init-scripts/00000000000000-initial-schema.sql.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end;
$$;

create schema if not exists auth;

create table auth.users (
  id uuid primary key,
  email text unique,
  raw_user_meta_data jsonb
);

create or replace function auth.uid()
returns uuid
language sql
stable
as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;

create schema if not exists storage;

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

grant usage on schema public to postgres, anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to postgres, anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to postgres, anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to postgres, anon, authenticated, service_role;
