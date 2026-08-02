begin;

-- Count stable winning-pattern identities so repeated calculations, refreshes,
-- and Realtime delivery can never award the same line more than once.
create or replace function public.completed_pattern_count(p_patterns jsonb)
returns integer
language sql
immutable
set search_path = public, pg_temp
as $$
  select count(distinct pattern_key)::integer
  from (
    select case pattern ->> 'type'
      when 'row' then 'row:' || (pattern ->> 'index')
      when 'col' then 'column:' || (pattern ->> 'index')
      when 'diag' then case pattern ->> 'index'
        when '0' then 'diagonal:main'
        when '1' then 'diagonal:anti'
        else null
      end
      else null
    end as pattern_key
    from jsonb_array_elements(coalesce(p_patterns, '[]'::jsonb)) pattern
  ) identified
  where pattern_key is not null;
$$;

revoke all on function public.completed_pattern_count(jsonb) from public, anon, authenticated;
grant execute on function public.completed_pattern_count(jsonb) to service_role;

-- The default seed is generated inside PostgreSQL. The optional seed exists so
-- service-role integration tests can deterministically prove every eligible
-- position; authenticated clients have no EXECUTE privilege on this helper.
create or replace function public.select_starting_player(
  p_room_id uuid,
  p_random_seed uuid default gen_random_uuid()
)
returns uuid
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_count integer;
  v_offset integer;
  v_player_id uuid;
begin
  select count(*) into v_count
  from public.room_players rp
  join public.rooms r on r.id = rp.room_id
  where rp.room_id = p_room_id
    and rp.is_ready
    and public.valid_board(rp.board, r.board_size);

  if v_count = 0 then return null; end if;
  -- Use 32 random bits rather than a single byte so modulo bias is negligible
  -- even at the maximum supported room capacity.
  v_offset := (
    get_byte(uuid_send(p_random_seed), 0)::bigint * 16777216
    + get_byte(uuid_send(p_random_seed), 1)::bigint * 65536
    + get_byte(uuid_send(p_random_seed), 2)::bigint * 256
    + get_byte(uuid_send(p_random_seed), 3)::bigint
  ) % v_count;

  select rp.id into v_player_id
  from public.room_players rp
  join public.rooms r on r.id = rp.room_id
  where rp.room_id = p_room_id
    and rp.is_ready
    and public.valid_board(rp.board, r.board_size)
  order by rp.joined_at, rp.id
  offset v_offset
  limit 1;
  return v_player_id;
end;
$$;

revoke all on function public.select_starting_player(uuid, uuid) from public, anon, authenticated;
grant execute on function public.select_starting_player(uuid, uuid) to service_role;

create or replace function public.start_game(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_room public.rooms;
  v_player public.room_players;
  v_first uuid;
  v_first_name text;
  v_count integer;
  v_unready integer;
  v_event_id uuid;
begin
  select * into v_room from public.rooms where id = p_room_id for update;
  if not found then raise exception 'Room not found.'; end if;
  select * into v_player
  from public.room_players
  where room_id = p_room_id and user_id = (select auth.uid());
  if not found or v_player.id <> v_room.host_player_id then
    raise exception 'Only the host can start the game.';
  end if;
  if v_room.status <> 'lobby' then raise exception 'The room is not waiting in the lobby.'; end if;

  select count(*) into v_count from public.room_players where room_id = p_room_id;
  if v_count <> v_room.max_players then
    raise exception 'The room needs exactly % players before starting.', v_room.max_players;
  end if;
  select count(*) into v_unready
  from public.room_players rp
  where rp.room_id = p_room_id
    and (not rp.is_ready or not public.valid_board(rp.board, v_room.board_size));
  if v_unready > 0 then
    raise exception 'Every player must finish preparing a private board before starting.';
  end if;

  -- The room row lock makes selection and initialization atomic. A concurrent
  -- start waits, observes active status, and cannot choose a second starter.
  v_first := public.select_starting_player(p_room_id);
  if v_first is null then raise exception 'No eligible player can start this round.'; end if;
  select display_name into v_first_name from public.room_players where id = v_first;

  update public.room_players set selected_numbers = '{}' where room_id = p_room_id;
  update public.rooms
  set status = 'active', current_turn_player_id = v_first, winner_player_id = null,
      winning_pattern = null, updated_at = now()
  where id = p_room_id;
  update public.game_state
  set status = 'active', selected_numbers = '{}', current_turn_player_id = v_first,
      winner_player_id = null, winning_pattern = null, version = version + 1, updated_at = now()
  where room_id = p_room_id;
  insert into public.room_events (room_id, event_type, player_id, display_name, message)
  values (p_room_id, 'started', v_player.id, v_player.display_name, v_player.display_name || ' started the game.');
  insert into public.room_events (room_id, event_type, player_id, display_name, message)
  values (p_room_id, 'turn', v_first, v_first_name, 'It is ' || v_first_name || '''s turn.')
  returning id into v_event_id;
  perform realtime.send(
    jsonb_build_object(
      'event_id', v_event_id,
      'type', 'started',
      'current_turn_player_id', v_first
    ),
    'room_changed', 'room:' || p_room_id, true
  );
  return jsonb_build_object('status', 'active', 'current_turn_player_id', v_first);
end;
$$;

revoke all on function public.start_game(uuid) from public, anon;
grant execute on function public.start_game(uuid) to authenticated;

create or replace function public.make_move(p_room_id uuid, p_selected_number integer)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_room public.rooms;
  v_state public.game_state;
  v_player public.room_players;
  v_next uuid;
  v_selected integer[];
  v_patterns jsonb;
  v_pattern_count integer;
  v_winner uuid;
  v_next_name text;
  v_move_id uuid;
  v_event_id uuid;
begin
  select * into v_room from public.rooms where id = p_room_id for update;
  if not found then raise exception 'Room not found.'; end if;
  select * into v_state from public.game_state where room_id = p_room_id for update;
  select * into v_player
  from public.room_players
  where room_id = p_room_id and user_id = (select auth.uid())
  for update;
  if not found then raise exception 'You are not a member of this room.'; end if;
  if v_room.status <> 'active' or v_state.status <> 'active' then raise exception 'The game is not active.'; end if;
  if v_state.current_turn_player_id <> v_player.id then raise exception 'It is not your turn.'; end if;
  if not public.valid_board(v_player.board, v_room.board_size) then raise exception 'Your private board is not ready.'; end if;
  if p_selected_number < 1 or p_selected_number > v_room.board_size * v_room.board_size then
    raise exception 'That number is outside this board.';
  end if;
  if p_selected_number = any(v_player.selected_numbers) then
    raise exception 'That number has already been selected on your board.';
  end if;

  v_selected := array_append(v_player.selected_numbers, p_selected_number);
  update public.room_players
  set selected_numbers = v_selected, last_seen_at = now()
  where id = v_player.id;
  insert into public.game_moves (room_id, player_id, player_display_name, selected_number, move_order)
  values (p_room_id, v_player.id, v_player.display_name, p_selected_number, v_state.version + 1)
  returning id into v_move_id;

  v_patterns := public.calculate_winning_patterns(
    v_player.board, v_selected, v_room.board_size, v_room.win_rule
  );
  v_pattern_count := public.completed_pattern_count(v_patterns);
  if v_pattern_count >= 5 then v_winner := v_player.id; end if;

  insert into public.room_events (room_id, event_type, player_id, display_name, message, move_id)
  values (
    p_room_id, 'selected', v_player.id, v_player.display_name,
    v_player.display_name || ' selected ' || p_selected_number || '.', v_move_id
  ) returning id into v_event_id;

  if v_winner is not null then
    update public.rooms
    set status = 'finished', current_turn_player_id = null, winner_player_id = v_winner,
        winning_pattern = v_patterns, updated_at = now()
    where id = p_room_id;
    update public.game_state
    set selected_numbers = '{}', current_turn_player_id = null, winner_player_id = v_winner,
        winning_pattern = v_patterns, status = 'finished', version = version + 1, updated_at = now()
    where room_id = p_room_id;
    insert into public.room_events (room_id, event_type, player_id, display_name, message, move_id)
    values (p_room_id, 'completed', v_player.id, v_player.display_name,
            v_player.display_name || ' completed BINGO.', v_move_id);
    insert into public.room_events (room_id, event_type, player_id, display_name, message, move_id)
    values (p_room_id, 'won', v_player.id, v_player.display_name,
            v_player.display_name || ' won the game.', v_move_id)
    returning id into v_event_id;
    insert into public.room_events (room_id, event_type, player_id, display_name, message, move_id)
    values (p_room_id, 'ended', v_player.id, v_player.display_name, 'Game ended.', v_move_id)
    returning id into v_event_id;
  else
    select id, display_name into v_next, v_next_name
    from public.room_players
    where room_id = p_room_id and (joined_at, id) > (v_player.joined_at, v_player.id)
    order by joined_at, id
    limit 1;
    if v_next is null then
      select id, display_name into v_next, v_next_name
      from public.room_players
      where room_id = p_room_id
      order by joined_at, id
      limit 1;
    end if;
    update public.rooms set current_turn_player_id = v_next, updated_at = now() where id = p_room_id;
    update public.game_state
    set selected_numbers = '{}', current_turn_player_id = v_next,
        version = version + 1, updated_at = now()
    where room_id = p_room_id;
    insert into public.room_events (room_id, event_type, player_id, display_name, message, move_id)
    values (p_room_id, 'turn', v_next, v_next_name, 'It is ' || v_next_name || '''s turn.', v_move_id)
    returning id into v_event_id;
  end if;

  perform realtime.send(
    jsonb_build_object(
      'event_id', v_event_id,
      'type', case when v_winner is null then 'turn' else 'ended' end,
      'version', v_state.version + 1
    ),
    'room_changed', 'room:' || p_room_id, true
  );
  return jsonb_build_object(
    'move_id', v_move_id,
    'version', v_state.version + 1,
    'winner_player_id', v_winner,
    'bingo_progress', least(v_pattern_count, 5)
  );
exception
  when unique_violation then
    raise exception 'That number was already selected on your board. Refreshing game state is recommended.';
end;
$$;

revoke all on function public.make_move(uuid, integer) from public, anon;
grant execute on function public.make_move(uuid, integer) to authenticated;

commit;
