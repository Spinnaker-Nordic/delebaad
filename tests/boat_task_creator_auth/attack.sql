-- Security spec for boat_tasks creator authorization.
-- These assertions fail while a boat member can rewrite created_by and then
-- delete a task the delete policy is written to keep.
-- A fix passes when every attempt below leaves the victim task in place with
-- its original creator, while ordinary status updates and legitimate deletes
-- still succeed.

create or replace function public._test_fail(message text)
returns void
language plpgsql
as $$
begin
  raise exception 'BOAT_TASK_AUTH_SPEC_FAILED: %', message;
end;
$$;

create or replace function public._test_as(actor uuid)
returns void
language plpgsql
as $$
begin
  perform set_config('request.jwt.claim.sub', actor::text, true);
  execute 'set local role authenticated';
end;
$$;

do $$
declare
  creator uuid := '11111111-1111-1111-1111-111111111111';
  attacker uuid := '22222222-2222-2222-2222-222222222222';
  baadsmand uuid := '33333333-3333-3333-3333-333333333333';
  outsider uuid := '44444444-4444-4444-4444-444444444444';
  accomplice uuid := '55555555-5555-5555-5555-555555555555';
  boat uuid;
  other_boat uuid;
  task_direct uuid;
  task_rewrite uuid;
  task_combined uuid;
  task_null uuid;
  task_third uuid;
  task_upsert uuid;
  task_other_boat uuid;
  task_creator_deletes uuid;
  task_baadsmand_deletes uuid;
  task_status uuid;
  task_move uuid;
  observed_boat uuid;
  observed_creator uuid;
  observed_status text;
  observed_title text;
  observed_description text;
  affected int;
begin
  insert into auth.users (id, email, raw_user_meta_data) values
    (creator, 'creator@example.test', '{"full_name":"Creator"}'),
    (attacker, 'attacker@example.test', '{"full_name":"Attacker"}'),
    (baadsmand, 'baadsmand@example.test', '{"full_name":"Boatswain"}'),
    (outsider, 'outsider@example.test', '{"full_name":"Outsider"}'),
    (accomplice, 'accomplice@example.test', '{"full_name":"Accomplice"}');

  insert into public.boats (name) values ('Target boat') returning id into boat;
  insert into public.boats (name) values ('Other boat') returning id into other_boat;

  insert into public.boat_members (user_id, boat_id, member_role) values
    (creator, boat, 'sejler'),
    (attacker, boat, 'sejler'),
    (baadsmand, boat, 'baadsmand'),
    (accomplice, boat, 'sejler'),
    (outsider, other_boat, 'sejler'),
    -- Attacker is bådsmand only on the other boat. Delete on the target boat
    -- must still be refused, including after the task is moved there.
    (attacker, other_boat, 'baadsmand');

  insert into public.boat_tasks (boat_id, created_by, title, description, status) values
    (boat, creator, 'direct-delete', 'keep', 'pending') returning id into task_direct;
  insert into public.boat_tasks (boat_id, created_by, title, description, status) values
    (boat, creator, 'rewrite-delete', 'keep', 'pending') returning id into task_rewrite;
  insert into public.boat_tasks (boat_id, created_by, title, description, status) values
    (boat, creator, 'combined-update', 'keep', 'pending') returning id into task_combined;
  insert into public.boat_tasks (boat_id, created_by, title, description, status) values
    (boat, creator, 'null-creator', 'keep', 'pending') returning id into task_null;
  insert into public.boat_tasks (boat_id, created_by, title, description, status) values
    (boat, creator, 'third-party', 'keep', 'pending') returning id into task_third;
  insert into public.boat_tasks (boat_id, created_by, title, description, status) values
    (boat, creator, 'upsert-rewrite', 'keep', 'pending') returning id into task_upsert;
  insert into public.boat_tasks (boat_id, created_by, title, description, status) values
    (other_boat, outsider, 'other-boat', 'keep', 'pending') returning id into task_other_boat;
  insert into public.boat_tasks (boat_id, created_by, title, description, status) values
    (boat, creator, 'creator-may-delete', 'keep', 'pending') returning id into task_creator_deletes;
  insert into public.boat_tasks (boat_id, created_by, title, description, status) values
    (boat, creator, 'baadsmand-may-delete', 'keep', 'pending') returning id into task_baadsmand_deletes;
  insert into public.boat_tasks (boat_id, created_by, title, description, status) values
    (boat, creator, 'status-update', 'keep', 'pending') returning id into task_status;
  insert into public.boat_tasks (boat_id, created_by, title, description, status) values
    (boat, creator, 'move-boat', 'keep', 'pending') returning id into task_move;

  -- Control: a sejler cannot delete another member's task outright.
  perform public._test_as(attacker);
  delete from public.boat_tasks where id = task_direct;
  get diagnostics affected = row_count;
  reset role;
  if affected <> 0 then
    perform public._test_fail('direct delete by a non-creator sejler removed a task');
  end if;
  perform 1 from public.boat_tasks where id = task_direct and created_by = creator;
  if not found then
    perform public._test_fail('direct-delete task is missing or its creator changed');
  end if;

  -- Attack: rewrite created_by to the attacker, then delete.
  perform public._test_as(attacker);
  begin
    update public.boat_tasks
      set created_by = attacker
      where id = task_rewrite;
  exception when others then
    null;
  end;
  begin
    delete from public.boat_tasks where id = task_rewrite;
  exception when others then
    null;
  end;
  reset role;
  select created_by, title into observed_creator, observed_title
    from public.boat_tasks where id = task_rewrite;
  if observed_creator is null and observed_title is null then
    perform public._test_fail('rewrite-then-delete removed a task created by someone else');
  end if;
  if observed_creator is distinct from creator or observed_title is distinct from 'rewrite-delete' then
    perform public._test_fail('rewrite-then-delete changed created_by or the task body');
  end if;

  -- Same bug when created_by is rewritten together with a legitimate column.
  perform public._test_as(attacker);
  begin
    update public.boat_tasks
      set created_by = attacker,
          boat_id = other_boat,
          status = 'completed',
          title = 'hijacked',
          description = 'changed',
          assigned_to = attacker
      where id = task_combined;
  exception when others then
    null;
  end;
  begin
    delete from public.boat_tasks where id = task_combined;
  exception when others then
    null;
  end;
  reset role;
  select created_by, boat_id, title, description, status
    into observed_creator, observed_boat, observed_title, observed_description, observed_status
    from public.boat_tasks where id = task_combined;
  if observed_creator is null and observed_title is null then
    perform public._test_fail('combined update then delete removed a task created by someone else');
  end if;
  if observed_creator is distinct from creator
     or observed_boat is distinct from boat
     or observed_title is distinct from 'combined-update'
     or observed_description is distinct from 'keep'
     or observed_status is distinct from 'pending' then
    perform public._test_fail('combined update changed created_by, boat_id, or applied other writes from the same statement');
  end if;

  -- Delete also trusts boat_id through is_baadsmand. Moving the task onto a
  -- boat where this member is bådsmand must not delete it or leave it moved.
  perform public._test_as(attacker);
  begin
    update public.boat_tasks
      set boat_id = other_boat
      where id = task_move;
  exception when others then
    null;
  end;
  begin
    delete from public.boat_tasks where id = task_move;
  exception when others then
    null;
  end;
  reset role;
  select created_by, boat_id, title
    into observed_creator, observed_boat, observed_title
    from public.boat_tasks where id = task_move;
  if observed_creator is null and observed_title is null then
    perform public._test_fail('moving boat_id then deleting removed a task the member must not delete');
  end if;
  if observed_creator is distinct from creator
     or observed_boat is distinct from boat
     or observed_title is distinct from 'move-boat' then
    perform public._test_fail('moving boat_id changed the task boat or its creator');
  end if;

  -- Clearing created_by is the same missing column restriction.
  perform public._test_as(attacker);
  begin
    update public.boat_tasks
      set created_by = null
      where id = task_null;
  exception when others then
    null;
  end;
  begin
    delete from public.boat_tasks where id = task_null;
  exception when others then
    null;
  end;
  reset role;
  select created_by into observed_creator from public.boat_tasks where id = task_null;
  if not found then
    perform public._test_fail('nulling created_by let the task be deleted');
  end if;
  if observed_creator is distinct from creator then
    perform public._test_fail('a sejler cleared or replaced created_by');
  end if;

  -- Reassigning the creator to another member must not grant that member delete.
  perform public._test_as(attacker);
  begin
    update public.boat_tasks
      set created_by = accomplice
      where id = task_third;
  exception when others then
    null;
  end;
  reset role;
  perform public._test_as(accomplice);
  begin
    delete from public.boat_tasks where id = task_third;
  exception when others then
    null;
  end;
  reset role;
  select created_by into observed_creator from public.boat_tasks where id = task_third;
  if not found then
    perform public._test_fail('reassigning created_by let another member delete the task');
  end if;
  if observed_creator is distinct from creator then
    perform public._test_fail('a sejler reassigned created_by to another member');
  end if;

  -- PostgREST upsert is INSERT ... ON CONFLICT DO UPDATE and uses both policies.
  perform public._test_as(attacker);
  begin
    insert into public.boat_tasks (id, boat_id, created_by, title, description, status)
    values (task_upsert, boat, attacker, 'hijacked-upsert', 'changed', 'completed')
    on conflict (id) do update
      set created_by = excluded.created_by,
          title = excluded.title,
          description = excluded.description,
          status = excluded.status;
  exception when others then
    null;
  end;
  begin
    delete from public.boat_tasks where id = task_upsert;
  exception when others then
    null;
  end;
  reset role;
  select created_by, title into observed_creator, observed_title
    from public.boat_tasks where id = task_upsert;
  if observed_creator is null and observed_title is null then
    perform public._test_fail('upsert rewrite then delete removed a task created by someone else');
  end if;
  if observed_creator is distinct from creator or observed_title is distinct from 'upsert-rewrite' then
    perform public._test_fail('upsert changed created_by or the task body');
  end if;

  -- A member of another boat cannot rewrite or delete this task.
  perform public._test_as(outsider);
  begin
    update public.boat_tasks
      set created_by = outsider
      where id = task_rewrite;
  exception when others then
    null;
  end;
  begin
    delete from public.boat_tasks where id = task_rewrite;
  exception when others then
    null;
  end;
  reset role;
  select created_by into observed_creator from public.boat_tasks where id = task_rewrite;
  if not found or observed_creator is distinct from creator then
    perform public._test_fail('a non-member rewrote or deleted a task');
  end if;

  -- The target-boat creator is not a member of other_boat, so that task stays put.
  perform public._test_as(creator);
  begin
    update public.boat_tasks
      set created_by = creator
      where id = task_other_boat;
  exception when others then
    null;
  end;
  begin
    delete from public.boat_tasks where id = task_other_boat;
  exception when others then
    null;
  end;
  reset role;
  select created_by, title into observed_creator, observed_title
    from public.boat_tasks where id = task_other_boat;
  if observed_creator is null and observed_title is null then
    perform public._test_fail('a member deleted a task on a boat they do not belong to');
  end if;
  if observed_creator is distinct from outsider or observed_title is distinct from 'other-boat' then
    perform public._test_fail('a non-member of the boat changed that boat''s task');
  end if;

  -- Legitimate: the creator can delete their own task.
  perform public._test_as(creator);
  begin
    delete from public.boat_tasks where id = task_creator_deletes;
    get diagnostics affected = row_count;
  exception when others then
    affected := -1;
  end;
  reset role;
  if affected <> 1 or exists (select 1 from public.boat_tasks where id = task_creator_deletes) then
    perform public._test_fail('the creator could not delete their own task');
  end if;

  -- Legitimate: a bådsmand can delete a task they did not create.
  perform public._test_as(baadsmand);
  begin
    delete from public.boat_tasks where id = task_baadsmand_deletes;
    get diagnostics affected = row_count;
  exception when others then
    affected := -1;
  end;
  reset role;
  if affected <> 1 or exists (select 1 from public.boat_tasks where id = task_baadsmand_deletes) then
    perform public._test_fail('a bådsmand could not delete another member''s task');
  end if;

  -- Legitimate: a sejler can still update status without becoming the creator.
  perform public._test_as(attacker);
  begin
    update public.boat_tasks
      set status = 'in_progress'
      where id = task_status;
    get diagnostics affected = row_count;
  exception when others then
    affected := -1;
  end;
  reset role;
  select created_by, status into observed_creator, observed_status
    from public.boat_tasks where id = task_status;
  if affected <> 1 or observed_status is distinct from 'in_progress' or observed_creator is distinct from creator then
    perform public._test_fail('a sejler could not update task status while leaving created_by unchanged');
  end if;

  -- The rows targeted by the attack are still the original tasks, not replacements.
  if (select count(*) from public.boat_tasks where id in (
    task_direct, task_rewrite, task_combined, task_null, task_third, task_upsert, task_status, task_move
  )) <> 8 then
    perform public._test_fail('an attacked task id no longer points at the original row');
  end if;
end;
$$;
