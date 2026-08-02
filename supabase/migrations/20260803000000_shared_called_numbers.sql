begin;

-- Rebuild the room-wide called-number history from accepted moves so active
-- rooms migrate without losing calls made under the previous per-player model.
update public.game_state gs
set selected_numbers = coalesce((
  select array_agg(first_call.selected_number order by first_call.move_order)
  from (
    select gm.selected_number, min(gm.move_order) as move_order
    from public.game_moves gm
    where gm.room_id = gs.room_id
    group by gm.selected_number
  ) first_call
), '{}');

-- Return the shared history under an explicit public name. Private boards stay
-- owner-scoped in `me`; public player summaries still contain no board data.
create or replace function public.get_room_snapshot(p_room_code text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_room_id uuid;
  v_me_id uuid;
begin
  select id into v_room_id
  from public.rooms
  where room_code = upper(trim(p_room_code));
  if v_room_id is null then raise exception 'Room not found.'; end if;

  select id into v_me_id
  from public.room_players
  where room_id = v_room_id and user_id = (select auth.uid());
  if v_me_id is null then raise exception 'Join this room before opening it.'; end if;

  return jsonb_build_object(
    'room', (select jsonb_build_object(
      'id', r.id,
      'room_code', r.room_code,
      'host_player_id', r.host_player_id,
      'max_players', r.max_players,
      'status', r.status,
      'current_turn_player_id', r.current_turn_player_id,
      'winner_player_id', r.winner_player_id,
      'board_size', r.board_size,
      'win_rule', r.win_rule,
      'has_password', r.has_password,
      'created_at', r.created_at,
      'updated_at', r.updated_at
    ) from public.rooms r where r.id = v_room_id),
    'players', coalesce((select jsonb_agg(jsonb_build_object(
      'id', p.id,
      'room_id', p.room_id,
      'user_id', p.user_id,
      'display_name', p.display_name,
      'is_host', p.is_host,
      'is_ready', p.is_ready,
      'is_connected', p.is_connected,
      'joined_at', p.joined_at,
      'last_seen_at', p.last_seen_at
    ) order by p.joined_at, p.id)
    from public.room_players p where p.room_id = v_room_id), '[]'::jsonb),
    'gameState', (select jsonb_build_object(
      'room_id', g.room_id,
      'called_numbers', g.selected_numbers,
      'current_turn_player_id', g.current_turn_player_id,
      'winner_player_id', g.winner_player_id,
      'status', g.status,
      'version', g.version,
      'updated_at', g.updated_at
    ) from public.game_state g where g.room_id = v_room_id),
    'events', coalesce((select jsonb_agg(to_jsonb(e) order by e.created_at desc, e.id desc)
      from (
        select id, room_id, event_type, player_id, display_name, message, move_id, created_at
        from public.room_events
        where room_id = v_room_id
        order by created_at desc, id desc
        limit 60
      ) e), '[]'::jsonb),
    'me', (select jsonb_build_object(
      'id', m.id,
      'room_id', m.room_id,
      'user_id', m.user_id,
      'display_name', m.display_name,
      'is_host', m.is_host,
      'is_ready', m.is_ready,
      'is_connected', m.is_connected,
      'board', m.board,
      'selected_numbers', m.selected_numbers,
      'joined_at', m.joined_at,
      'last_seen_at', m.last_seen_at
    ) from public.room_players m where m.id = v_me_id)
  );
end;
$$;

revoke all on function public.get_room_snapshot(text) from public, anon;
grant execute on function public.get_room_snapshot(text) to authenticated;

-- A move appends one room-wide call, evaluates that call against every private
-- board, persists the next turn, and broadcasts only a safe refetch hint.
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
  v_candidate public.room_players;
  v_next uuid;
  v_selected integer[];
  v_candidate_patterns jsonb;
  v_candidate_pattern_count integer;
  v_actor_progress integer := 0;
  v_winner uuid;
  v_winner_name text;
  v_winner_patterns jsonb;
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
  if p_selected_number = any(v_state.selected_numbers) then
    raise exception 'That number has already been called.';
  end if;

  v_selected := array_append(v_state.selected_numbers, p_selected_number);
  update public.room_players set last_seen_at = now() where id = v_player.id;
  insert into public.game_moves (room_id, player_id, player_display_name, selected_number, move_order)
  values (p_room_id, v_player.id, v_player.display_name, p_selected_number, v_state.version + 1)
  returning id into v_move_id;

  -- The first eligible player in stable membership order wins a rare
  -- simultaneous completion. Every board is evaluated against the same calls.
  for v_candidate in
    select * from public.room_players
    where room_id = p_room_id
    order by joined_at, id
  loop
    v_candidate_patterns := public.calculate_winning_patterns(
      v_candidate.board, v_selected, v_room.board_size, v_room.win_rule
    );
    v_candidate_pattern_count := public.completed_pattern_count(v_candidate_patterns);
    if v_candidate.id = v_player.id then
      v_actor_progress := least(v_candidate_pattern_count, 5);
    end if;
    if v_winner is null and v_candidate_pattern_count >= 5 then
      v_winner := v_candidate.id;
      v_winner_name := v_candidate.display_name;
      v_winner_patterns := v_candidate_patterns;
    end if;
  end loop;

  insert into public.room_events (room_id, event_type, player_id, display_name, message, move_id)
  values (
    p_room_id, 'selected', v_player.id, v_player.display_name,
    v_player.display_name || ' selected ' || p_selected_number || '.', v_move_id
  ) returning id into v_event_id;

  if v_winner is not null then
    update public.rooms
    set status = 'finished', current_turn_player_id = null, winner_player_id = v_winner,
        winning_pattern = v_winner_patterns, updated_at = now()
    where id = p_room_id;
    update public.game_state
    set selected_numbers = v_selected, current_turn_player_id = null, winner_player_id = v_winner,
        winning_pattern = v_winner_patterns, status = 'finished', version = version + 1, updated_at = now()
    where room_id = p_room_id;
    insert into public.room_events (room_id, event_type, player_id, display_name, message, move_id)
    values (p_room_id, 'completed', v_winner, v_winner_name,
            v_winner_name || ' completed BINGO.', v_move_id);
    insert into public.room_events (room_id, event_type, player_id, display_name, message, move_id)
    values (p_room_id, 'won', v_winner, v_winner_name,
            v_winner_name || ' won the game.', v_move_id)
    returning id into v_event_id;
    insert into public.room_events (room_id, event_type, player_id, display_name, message, move_id)
    values (p_room_id, 'ended', v_winner, v_winner_name, 'Game ended.', v_move_id)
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
    set selected_numbers = v_selected, current_turn_player_id = v_next,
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
    'bingo_progress', v_actor_progress
  );
exception
  when unique_violation then
    raise exception 'That number was already called. Refreshing game state is recommended.';
end;
$$;

revoke all on function public.make_move(uuid, integer) from public, anon;
grant execute on function public.make_move(uuid, integer) to authenticated;

commit;
