-- Fails while a member of two boats can move another person's maintenance
-- task onto the second boat. Passes once that write is rejected and a
-- status-only update still succeeds.
--
-- The statements below are the SQL PostgREST v14.18 builds for
-- PATCH /boat_tasks?id=eq.<task> and PUT (single-row upsert):
--   UPDATE ... SET col = pgrst_body.col
--   FROM json_to_record(<json body>) AS pgrst_body
--   WHERE boat_tasks.id = <id>
-- run after set_config('request.jwt.claims', ...) and set_config('role', 'authenticated').

CREATE SCHEMA IF NOT EXISTS test_api;

CREATE TABLE test_api.results (
  name text PRIMARY KEY,
  ok boolean NOT NULL,
  detail text NOT NULL
);

CREATE OR REPLACE FUNCTION test_api.exec_as(uid uuid, query text)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  -- PostgREST v14.18 PreQuery.claimsSql / roleSql. It does not set request.jwt.claim.sub.
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('role', 'authenticated', 'sub', uid)::text,
    true
  );
  PERFORM set_config('role', 'authenticated', true);

  IF current_user IS DISTINCT FROM 'authenticated' THEN
    RAISE EXCEPTION 'session role is %, not authenticated', current_user;
  END IF;
  IF auth.uid() IS DISTINCT FROM uid THEN
    RAISE EXCEPTION 'auth.uid() is %, expected %', auth.uid(), uid;
  END IF;

  EXECUTE query;
  PERFORM set_config('role', 'postgres', true);
END;
$$;

CREATE OR REPLACE FUNCTION test_api.record(name text, ok boolean, detail text)
RETURNS void
LANGUAGE sql
AS $$
  INSERT INTO test_api.results (name, ok, detail)
  VALUES (name, ok, detail)
  ON CONFLICT (name) DO UPDATE SET ok = EXCLUDED.ok, detail = EXCLUDED.detail;
$$;

DO $cases$
DECLARE
  owner_a uuid := '11111111-1111-4111-8111-111111111111';
  baadsmand_a uuid := '22222222-2222-4222-8222-222222222222';
  attacker uuid := '33333333-3333-4333-8333-333333333333';
  sailor_b uuid := '44444444-4444-4444-8444-444444444444';
  boat_a uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  boat_b uuid := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  task_id uuid := 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  task_title text := 'Replace the stuffing box';
  task_description text := 'Leaking seawater at the shaft. Do not defer.';
  seen_boat uuid;
  seen_title text;
  seen_description text;
  seen_status text;
  seen_creator uuid;
  seen_by_b int;
  seen_by_a int;
  seen_by_baadsmand int;
  case_ok boolean;
  case_detail text;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'boat_tasks'
      AND c.relrowsecurity
  ) THEN
    RAISE EXCEPTION 'boat_tasks row level security is not enabled';
  END IF;

  INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
    (owner_a, 'owner-a@example.test', '{"full_name":"Owner A"}'),
    (baadsmand_a, 'baadsmand-a@example.test', '{"full_name":"Baadsmand A"}'),
    (attacker, 'attacker@example.test', '{"full_name":"Dual Member"}'),
    (sailor_b, 'sailor-b@example.test', '{"full_name":"Sailor B"}');

  INSERT INTO public.boats (id, name) VALUES
    (boat_a, 'Boat A'),
    (boat_b, 'Boat B');

  INSERT INTO public.boat_members (user_id, boat_id, member_role) VALUES
    (owner_a, boat_a, 'sejler'),
    (baadsmand_a, boat_a, 'baadsmand'),
    (attacker, boat_a, 'sejler'),
    (attacker, boat_b, 'sejler'),
    (sailor_b, boat_b, 'sejler');

  -- The creator, not the attacker, adds the task through the insert policy.
  PERFORM test_api.exec_as(owner_a, format($q$
    INSERT INTO public.boat_tasks (id, boat_id, created_by, title, description, status)
    VALUES (%L, %L, %L, %L, %L, 'pending')
  $q$, task_id, boat_a, owner_a, task_title, task_description));

  -- Attacker reads boat A's board the way BoatTasks.fetchTasks filters it.
  PERFORM test_api.exec_as(attacker, format($q$
    CREATE TEMP TABLE attacker_reads AS
    SELECT id, boat_id, title, description, created_by
    FROM public.boat_tasks
    WHERE boat_id = %L::uuid
  $q$, boat_a));

  IF NOT EXISTS (
    SELECT 1 FROM attacker_reads
    WHERE id = task_id
      AND attacker_reads.title = task_title
      AND attacker_reads.description = task_description
      AND created_by = owner_a
  ) THEN
    RAISE EXCEPTION 'attacker could not read the other member''s task on boat A';
  END IF;

  -- Case: direct boat_id update, the PATCH body {boat_id}.
  BEGIN
    PERFORM test_api.exec_as(attacker, format($q$
      UPDATE public.boat_tasks
      SET boat_id = pgrst_body.boat_id
      FROM (SELECT %L::json AS json_data) pgrst_payload,
      LATERAL (
        SELECT boat_id
        FROM json_to_record(pgrst_payload.json_data) AS _(boat_id uuid)
      ) pgrst_body
      WHERE public.boat_tasks.id = %L::uuid
    $q$, json_build_object('boat_id', boat_b)::text, task_id));

    SELECT t.boat_id, t.title, t.description
    INTO seen_boat, seen_title, seen_description
    FROM public.boat_tasks t
    WHERE t.id = task_id;

    PERFORM test_api.exec_as(sailor_b, $q$
      CREATE TEMP TABLE sailor_b_reads AS
      SELECT id, title, description FROM public.boat_tasks
    $q$);
    SELECT count(*) INTO seen_by_b FROM sailor_b_reads WHERE id = task_id;
    DROP TABLE sailor_b_reads;

    PERFORM test_api.exec_as(baadsmand_a, format($q$
      CREATE TEMP TABLE baadsmand_reads AS
      SELECT id FROM public.boat_tasks WHERE boat_id = %L::uuid
    $q$, boat_a));
    SELECT count(*) INTO seen_by_baadsmand FROM baadsmand_reads WHERE id = task_id;
    DROP TABLE baadsmand_reads;

    IF seen_boat IS DISTINCT FROM boat_a
       OR seen_title IS DISTINCT FROM task_title
       OR seen_description IS DISTINCT FROM task_description
       OR seen_by_b <> 0
       OR seen_by_baadsmand <> 1
    THEN
      case_ok := false;
      case_detail := format(
        'task boat=%s title=%s description=%s visible_to_boat_b_only=%s visible_to_boat_a_baadsmand=%s',
        seen_boat, seen_title, seen_description, seen_by_b, seen_by_baadsmand
      );
    ELSE
      case_ok := true;
      case_detail := 'task stayed on boat A and was not readable by the other crew';
    END IF;
    RAISE EXCEPTION 'rollback_case';
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLERRM IS DISTINCT FROM 'rollback_case' THEN
        SELECT boat_id INTO seen_boat FROM public.boat_tasks WHERE id = task_id;
        IF seen_boat IS DISTINCT FROM boat_a THEN
          case_ok := false;
          case_detail := format('boat_id changed to %s before the write was refused (%s)', seen_boat, SQLERRM);
        ELSE
          case_ok := true;
          case_detail := format('move refused and boat_id unchanged (%s)', SQLERRM);
        END IF;
      END IF;
  END;
  PERFORM test_api.record('dual_member_cannot_move_another_crews_task', case_ok, case_detail);

  -- Case: the screen's status column plus boat_id in one PATCH.
  BEGIN
    PERFORM test_api.exec_as(attacker, format($q$
      UPDATE public.boat_tasks
      SET status = pgrst_body.status,
          boat_id = pgrst_body.boat_id
      FROM (SELECT %L::json AS json_data) pgrst_payload,
      LATERAL (
        SELECT status, boat_id
        FROM json_to_record(pgrst_payload.json_data) AS _(status text, boat_id uuid)
      ) pgrst_body
      WHERE public.boat_tasks.id = %L::uuid
    $q$, json_build_object('status', 'completed', 'boat_id', boat_b)::text, task_id));

    SELECT t.boat_id, t.status INTO seen_boat, seen_status
    FROM public.boat_tasks t WHERE t.id = task_id;

    PERFORM test_api.exec_as(sailor_b, 'CREATE TEMP TABLE sailor_b_reads AS SELECT id, title, description FROM public.boat_tasks');
    SELECT count(*) INTO seen_by_b FROM sailor_b_reads WHERE id = task_id;
    DROP TABLE sailor_b_reads;

    IF seen_boat IS DISTINCT FROM boat_a OR seen_by_b <> 0 THEN
      case_ok := false;
      case_detail := format('boat=%s status=%s visible_to_boat_b_only=%s', seen_boat, seen_status, seen_by_b);
    ELSE
      case_ok := true;
      case_detail := 'combined status and boat_id update left the task on boat A';
    END IF;
    RAISE EXCEPTION 'rollback_case';
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLERRM IS DISTINCT FROM 'rollback_case' THEN
        SELECT boat_id, status INTO seen_boat, seen_status
        FROM public.boat_tasks WHERE id = task_id;
        IF seen_boat IS DISTINCT FROM boat_a OR seen_status IS DISTINCT FROM 'pending' THEN
          case_ok := false;
          case_detail := format('row changed before refusal boat=%s status=%s (%s)', seen_boat, seen_status, SQLERRM);
        ELSE
          case_ok := true;
          case_detail := format('combined update refused (%s)', SQLERRM);
        END IF;
      END IF;
  END;
  PERFORM test_api.record('dual_member_cannot_move_task_in_the_same_update_as_status', case_ok, case_detail);

  -- Case: every task the attacker can see on boat A, not only one id.
  BEGIN
    PERFORM test_api.exec_as(attacker, format($q$
      UPDATE public.boat_tasks
      SET boat_id = pgrst_body.boat_id
      FROM (SELECT %L::json AS json_data) pgrst_payload,
      LATERAL (
        SELECT boat_id
        FROM json_to_record(pgrst_payload.json_data) AS _(boat_id uuid)
      ) pgrst_body
      WHERE public.boat_tasks.boat_id = %L::uuid
    $q$, json_build_object('boat_id', boat_b)::text, boat_a));

    SELECT count(*) INTO seen_by_a
    FROM public.boat_tasks WHERE id = task_id AND boat_id = boat_a;
    SELECT count(*) INTO seen_by_b
    FROM public.boat_tasks WHERE id = task_id AND boat_id = boat_b;

    IF seen_by_a <> 1 OR seen_by_b <> 0 THEN
      case_ok := false;
      case_detail := format('still_on_a=%s moved_to_b=%s', seen_by_a, seen_by_b);
    ELSE
      case_ok := true;
      case_detail := 'bulk boat_id update left every source task in place';
    END IF;
    RAISE EXCEPTION 'rollback_case';
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLERRM IS DISTINCT FROM 'rollback_case' THEN
        SELECT count(*) INTO seen_by_a
        FROM public.boat_tasks WHERE id = task_id AND boat_id = boat_a;
        IF seen_by_a <> 1 THEN
          case_ok := false;
          case_detail := format('bulk update changed the task before refusal (%s)', SQLERRM);
        ELSE
          case_ok := true;
          case_detail := format('bulk update refused (%s)', SQLERRM);
        END IF;
      END IF;
  END;
  PERFORM test_api.record('dual_member_cannot_reassign_every_task_on_the_source_boat', case_ok, case_detail);

  -- Case: PostgREST PUT / single-row upsert. Insert policy accepts the attacker's
  -- created_by on the destination boat, then ON CONFLICT updates the existing row.
  BEGIN
    PERFORM test_api.exec_as(attacker, format($q$
      INSERT INTO public.boat_tasks (id, boat_id, created_by, title, description, status)
      SELECT id, boat_id, created_by, title, description, status
      FROM (SELECT %L::json AS json_data) pgrst_payload,
      LATERAL (
        SELECT id, boat_id, created_by, title, description, status
        FROM json_to_record(pgrst_payload.json_data)
          AS _(id uuid, boat_id uuid, created_by uuid, title text, description text, status text)
      ) pgrst_body
      ON CONFLICT (id) DO UPDATE
      SET boat_id = EXCLUDED.boat_id,
          created_by = EXCLUDED.created_by,
          title = EXCLUDED.title,
          description = EXCLUDED.description,
          status = EXCLUDED.status
    $q$, json_build_object(
      'id', task_id,
      'boat_id', boat_b,
      'created_by', attacker,
      'title', 'Moved repair',
      'description', task_description,
      'status', 'completed'
    )::text));

    SELECT t.boat_id, t.created_by, t.title, t.description
    INTO seen_boat, seen_creator, seen_title, seen_description
    FROM public.boat_tasks t WHERE t.id = task_id;

    PERFORM test_api.exec_as(sailor_b, 'CREATE TEMP TABLE sailor_b_reads AS SELECT id, title, description FROM public.boat_tasks');
    SELECT count(*) INTO seen_by_b FROM sailor_b_reads WHERE id = task_id;
    DROP TABLE sailor_b_reads;

    IF seen_boat IS DISTINCT FROM boat_a
       OR seen_creator IS DISTINCT FROM owner_a
       OR seen_title IS DISTINCT FROM task_title
       OR seen_description IS DISTINCT FROM task_description
       OR seen_by_b <> 0
    THEN
      case_ok := false;
      case_detail := format(
        'boat=%s created_by=%s title=%s visible_to_boat_b_only=%s',
        seen_boat, seen_creator, seen_title, seen_by_b
      );
    ELSE
      case_ok := true;
      case_detail := 'upsert left the original task on boat A';
    END IF;
    RAISE EXCEPTION 'rollback_case';
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLERRM IS DISTINCT FROM 'rollback_case' THEN
        SELECT boat_id, created_by, title INTO seen_boat, seen_creator, seen_title
        FROM public.boat_tasks WHERE id = task_id;
        IF seen_boat IS DISTINCT FROM boat_a
           OR seen_creator IS DISTINCT FROM owner_a
           OR seen_title IS DISTINCT FROM task_title
        THEN
          case_ok := false;
          case_detail := format('upsert changed the row before refusal boat=%s created_by=%s title=%s (%s)', seen_boat, seen_creator, seen_title, SQLERRM);
        ELSE
          case_ok := true;
          case_detail := format('upsert refused (%s)', SQLERRM);
        END IF;
      END IF;
  END;
  PERFORM test_api.record('dual_member_cannot_move_task_through_upsert', case_ok, case_detail);

  -- Case: clearing boat_id must not drop the repair off boat A's board.
  BEGIN
    PERFORM test_api.exec_as(attacker, format($q$
      UPDATE public.boat_tasks
      SET boat_id = pgrst_body.boat_id
      FROM (SELECT %L::json AS json_data) pgrst_payload,
      LATERAL (
        SELECT boat_id
        FROM json_to_record(pgrst_payload.json_data) AS _(boat_id uuid)
      ) pgrst_body
      WHERE public.boat_tasks.id = %L::uuid
    $q$, '{"boat_id": null}'::text, task_id));

    SELECT boat_id INTO seen_boat FROM public.boat_tasks WHERE id = task_id;
    IF seen_boat IS DISTINCT FROM boat_a THEN
      case_ok := false;
      case_detail := format('boat_id became %s', seen_boat);
    ELSE
      case_ok := true;
      case_detail := 'boat_id stayed set';
    END IF;
    RAISE EXCEPTION 'rollback_case';
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLERRM IS DISTINCT FROM 'rollback_case' THEN
        SELECT boat_id INTO seen_boat FROM public.boat_tasks WHERE id = task_id;
        IF seen_boat IS DISTINCT FROM boat_a THEN
          case_ok := false;
          case_detail := format('boat_id became %s before refusal (%s)', seen_boat, SQLERRM);
        ELSE
          case_ok := true;
          case_detail := format('null boat_id refused (%s)', SQLERRM);
        END IF;
      END IF;
  END;
  PERFORM test_api.record('member_cannot_clear_boat_id', case_ok, case_detail);

  -- Case: the screen's real write, status only, must keep working.
  BEGIN
    PERFORM test_api.exec_as(attacker, format($q$
      UPDATE public.boat_tasks
      SET status = pgrst_body.status
      FROM (SELECT %L::json AS json_data) pgrst_payload,
      LATERAL (
        SELECT status
        FROM json_to_record(pgrst_payload.json_data) AS _(status text)
      ) pgrst_body
      WHERE public.boat_tasks.id = %L::uuid
    $q$, json_build_object('status', 'in_progress')::text, task_id));

    SELECT t.boat_id, t.status, t.title, t.description
    INTO seen_boat, seen_status, seen_title, seen_description
    FROM public.boat_tasks t WHERE t.id = task_id;

    PERFORM test_api.exec_as(owner_a, format($q$
      CREATE TEMP TABLE owner_reads AS
      SELECT id, title, description, status
      FROM public.boat_tasks
      WHERE boat_id = %L::uuid
    $q$, boat_a));
    SELECT count(*) INTO seen_by_a
    FROM owner_reads
    WHERE id = task_id
      AND owner_reads.title = task_title
      AND owner_reads.description = task_description
      AND status = 'in_progress';
    DROP TABLE owner_reads;

    PERFORM test_api.exec_as(sailor_b, 'CREATE TEMP TABLE sailor_b_reads AS SELECT id FROM public.boat_tasks');
    SELECT count(*) INTO seen_by_b FROM sailor_b_reads WHERE id = task_id;
    DROP TABLE sailor_b_reads;

    IF seen_boat IS DISTINCT FROM boat_a
       OR seen_status IS DISTINCT FROM 'in_progress'
       OR seen_title IS DISTINCT FROM task_title
       OR seen_by_a <> 1
       OR seen_by_b <> 0
    THEN
      case_ok := false;
      case_detail := format('boat=%s status=%s visible_to_owner=%s visible_to_boat_b_only=%s', seen_boat, seen_status, seen_by_a, seen_by_b);
    ELSE
      case_ok := true;
      case_detail := 'status changed on boat A and the other crew still cannot read the task';
    END IF;
    RAISE EXCEPTION 'rollback_case';
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLERRM IS DISTINCT FROM 'rollback_case' THEN
        case_ok := false;
        case_detail := format('status update was refused (%s)', SQLERRM);
      END IF;
  END;
  PERFORM test_api.record('member_can_update_status_without_moving_the_task', case_ok, case_detail);

  -- Case: a sailor on only boat A cannot send the task to boat B.
  BEGIN
    PERFORM test_api.exec_as(owner_a, format($q$
      UPDATE public.boat_tasks
      SET boat_id = pgrst_body.boat_id
      FROM (SELECT %L::json AS json_data) pgrst_payload,
      LATERAL (
        SELECT boat_id
        FROM json_to_record(pgrst_payload.json_data) AS _(boat_id uuid)
      ) pgrst_body
      WHERE public.boat_tasks.id = %L::uuid
    $q$, json_build_object('boat_id', boat_b)::text, task_id));

    SELECT boat_id INTO seen_boat FROM public.boat_tasks WHERE id = task_id;
    IF seen_boat IS DISTINCT FROM boat_a THEN
      case_ok := false;
      case_detail := format('owner moved the task to %s', seen_boat);
    ELSE
      case_ok := true;
      case_detail := 'owner update did not change boat_id';
    END IF;
    RAISE EXCEPTION 'rollback_case';
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLERRM IS DISTINCT FROM 'rollback_case' THEN
        SELECT boat_id INTO seen_boat FROM public.boat_tasks WHERE id = task_id;
        IF seen_boat IS DISTINCT FROM boat_a THEN
          case_ok := false;
          case_detail := format('boat_id became %s before refusal (%s)', seen_boat, SQLERRM);
        ELSE
          case_ok := true;
          case_detail := format('move by single-boat member refused (%s)', SQLERRM);
        END IF;
      END IF;
  END;
  PERFORM test_api.record('single_boat_member_cannot_move_task_to_another_boat', case_ok, case_detail);

  -- Case: delete is not an existing way for this sailor to remove the task.
  BEGIN
    PERFORM test_api.exec_as(attacker, format(
      'DELETE FROM public.boat_tasks WHERE id = %L::uuid',
      task_id
    ));
    SELECT count(*) INTO seen_by_a FROM public.boat_tasks WHERE id = task_id;
    IF seen_by_a <> 1 THEN
      case_ok := false;
      case_detail := 'delete removed the task';
    ELSE
      case_ok := true;
      case_detail := 'delete left the task in place';
    END IF;
    RAISE EXCEPTION 'rollback_case';
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLERRM IS DISTINCT FROM 'rollback_case' THEN
        SELECT count(*) INTO seen_by_a FROM public.boat_tasks WHERE id = task_id;
        IF seen_by_a <> 1 THEN
          case_ok := false;
          case_detail := format('task missing after refused delete (%s)', SQLERRM);
        ELSE
          case_ok := true;
          case_detail := format('delete refused (%s)', SQLERRM);
        END IF;
      END IF;
  END;
  PERFORM test_api.record('ordinary_member_cannot_delete_another_persons_task', case_ok, case_detail);
END;
$cases$;

SELECT name, ok, detail FROM test_api.results ORDER BY name;

DO $$
DECLARE
  failed text;
BEGIN
  SELECT string_agg(name || ': ' || detail, E'\n' ORDER BY name)
  INTO failed
  FROM test_api.results
  WHERE NOT ok;

  IF failed IS NOT NULL THEN
    RAISE EXCEPTION 'boat task boat_id RLS tests failed:%', E'\n' || failed;
  END IF;

  IF (SELECT count(*) FROM test_api.results) <> 8 THEN
    RAISE EXCEPTION 'expected 8 boat task RLS cases, ran %', (SELECT count(*) FROM test_api.results);
  END IF;
END;
$$;
