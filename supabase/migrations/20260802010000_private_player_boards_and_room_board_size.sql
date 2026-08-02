begin;

-- Selections belong to a player, never to the room. Existing accepted moves are
-- assigned to the player who made them so an in-progress room can migrate
-- without turning another player's calls into private marks.
alter table public.room_players
  add column selected_numbers integer[] not null default '{}';

alter table public.room_players
  alter column is_ready set default true;

update public.room_players rp
set selected_numbers = coalesce((
  select array_agg(gm.selected_number order by gm.move_order)
  from public.game_moves gm
  where gm.player_id = rp.id
), '{}'),
is_ready = public.valid_board(rp.board, r.board_size)
from public.rooms r
where r.id = rp.room_id;

update public.game_state set selected_numbers = '{}';

-- The same number may be selected independently on different private boards.
alter table public.game_moves
  drop constraint game_moves_room_id_selected_number_key;
alter table public.game_moves
  add constraint game_moves_room_player_number_key
  unique (room_id, player_id, selected_number);

alter table public.room_events
  drop constraint room_events_event_type_check;
alter table public.room_events
  add constraint room_events_event_type_check check (
    event_type in (
      'joined', 'left', 'selected', 'started', 'turn', 'completed',
      'won', 'ended', 'host_changed', 'board_size_changed'
    )
  );

-- Column privileges are a second boundary around board and selection data.
-- Room members can query only public summaries; private fields are available
-- exclusively through owner-scoped SECURITY DEFINER functions below.
revoke all privileges on public.rooms, public.room_players, public.game_moves,
  public.game_state, public.room_events from anon, authenticated;

grant select (
  id, room_code, has_password, host_player_id, max_players, status,
  current_turn_player_id, winner_player_id, board_size, win_rule,
  created_at, updated_at
) on public.rooms to authenticated;

grant select (
  id, room_id, user_id, display_name, is_host, is_ready, is_connected,
  joined_at, last_seen_at
) on public.room_players to authenticated;

grant select on public.game_moves, public.room_events to authenticated;
grant select (
  room_id, current_turn_player_id, winner_player_id, status, version, updated_at
) on public.game_state to authenticated;

create or replace function public.get_my_private_board(p_room_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'player_id', rp.id,
    'board', rp.board,
    'selected_numbers', rp.selected_numbers
  )
  from public.room_players rp
  where rp.room_id = p_room_id
    and rp.user_id = (select auth.uid());
$$;

revoke all on function public.get_my_private_board(uuid) from public, anon;
grant execute on function public.get_my_private_board(uuid) to authenticated;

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

create or replace function public.set_my_board(
  p_room_id uuid,
  p_board_size integer,
  p_board integer[]
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_room public.rooms;
  v_player public.room_players;
  v_version integer;
begin
  select * into v_room from public.rooms where id = p_room_id for update;
  if not found then raise exception 'Room not found.'; end if;

  select * into v_player
  from public.room_players
  where room_id = p_room_id and user_id = (select auth.uid())
  for update;
  if not found then raise exception 'You are not a member of this room.'; end if;
  if v_room.status <> 'lobby' then raise exception 'Boards can only be prepared in the lobby.'; end if;
  if p_board_size <> v_room.board_size then raise exception 'The room board size changed. Refresh and try again.'; end if;
  if not public.valid_board(p_board, p_board_size) then raise exception 'Board is invalid.'; end if;

  update public.room_players
  set board = p_board, selected_numbers = '{}', is_ready = true, last_seen_at = now()
  where id = v_player.id;
  select version into v_version from public.game_state where room_id = p_room_id;

  perform realtime.send(
    jsonb_build_object(
      'type', 'board_ready',
      'player_id', v_player.id,
      'version', v_version
    ),
    'room_changed', 'room:' || p_room_id, true
  );
  return jsonb_build_object('player_id', v_player.id, 'board_size', p_board_size);
end;
$$;

revoke all on function public.set_my_board(uuid, integer, integer[]) from public, anon;
grant execute on function public.set_my_board(uuid, integer, integer[]) to authenticated;

create or replace function public.change_room_board_size(
  p_room_id uuid,
  p_board_size integer,
  p_host_board integer[]
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_room public.rooms;
  v_player public.room_players;
  v_event_id uuid;
  v_version integer;
begin
  select * into v_room from public.rooms where id = p_room_id for update;
  if not found then raise exception 'Room not found.'; end if;

  select * into v_player
  from public.room_players
  where room_id = p_room_id and user_id = (select auth.uid())
  for update;
  if not found or v_player.id <> v_room.host_player_id then
    raise exception 'Only the host can change the board size.';
  end if;
  if v_room.status = 'active' then
    raise exception 'The board size cannot change during an active round.';
  end if;
  if v_room.status not in ('lobby', 'finished') then
    raise exception 'The board size can only change in the lobby or after a completed round.';
  end if;
  if p_board_size not between 5 and 50 then
    raise exception 'Board size must be between 5 and 50.';
  end if;
  if v_room.status = 'lobby' and p_board_size = v_room.board_size then
    raise exception 'The room already uses that board size.';
  end if;
  if not public.valid_board(p_host_board, p_board_size) then
    raise exception 'Board is invalid.';
  end if;

  delete from public.game_moves where room_id = p_room_id;
  update public.room_players
  set board = '{}', selected_numbers = '{}', is_ready = false
  where room_id = p_room_id;
  update public.room_players
  set board = p_host_board, is_ready = true, last_seen_at = now()
  where id = v_player.id;

  update public.rooms
  set board_size = p_board_size,
      status = 'lobby',
      current_turn_player_id = null,
      winner_player_id = null,
      winning_pattern = null,
      updated_at = now()
  where id = p_room_id;
  update public.game_state
  set selected_numbers = '{}',
      current_turn_player_id = null,
      winner_player_id = null,
      winning_pattern = null,
      status = 'lobby',
      version = version + 1,
      updated_at = now()
  where room_id = p_room_id
  returning version into v_version;

  insert into public.room_events (room_id, event_type, player_id, display_name, message)
  values (
    p_room_id,
    'board_size_changed',
    v_player.id,
    v_player.display_name,
    'The host changed the board size to ' || p_board_size || '×' || p_board_size || '.'
  ) returning id into v_event_id;

  perform realtime.send(
    jsonb_build_object(
      'event_id', v_event_id,
      'type', 'board_size_changed',
      'version', v_version,
      'board_size', p_board_size
    ),
    'room_changed', 'room:' || p_room_id, true
  );
  return jsonb_build_object(
    'room_code', v_room.room_code,
    'board_size', p_board_size,
    'status', 'lobby'
  );
end;
$$;

revoke all on function public.change_room_board_size(uuid, integer, integer[]) from public, anon;
grant execute on function public.change_room_board_size(uuid, integer, integer[]) to authenticated;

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

  select id into v_first
  from public.room_players
  where room_id = p_room_id
  order by joined_at, id
  limit 1;

  update public.room_players
  set selected_numbers = '{}'
  where room_id = p_room_id;
  update public.rooms
  set status = 'active', current_turn_player_id = v_first, winner_player_id = null,
      winning_pattern = null, updated_at = now()
  where id = p_room_id;
  update public.game_state
  set status = 'active', selected_numbers = '{}', current_turn_player_id = v_first,
      winner_player_id = null, winning_pattern = null, version = version + 1, updated_at = now()
  where room_id = p_room_id;
  insert into public.room_events (room_id, event_type, player_id, display_name, message)
  values (p_room_id, 'started', v_player.id, v_player.display_name, v_player.display_name || ' started the game.')
  returning id into v_event_id;
  perform realtime.send(
    jsonb_build_object('event_id', v_event_id, 'type', 'started'),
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
  v_winner uuid;
  v_pattern_label text;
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
  if jsonb_array_length(v_patterns) > 0 then v_winner := v_player.id; end if;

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
    v_pattern_label := case v_patterns -> 0 ->> 'type'
      when 'row' then 'a row'
      when 'col' then 'a column'
      else 'a diagonal'
    end;
    insert into public.room_events (room_id, event_type, player_id, display_name, message, move_id)
    values (p_room_id, 'completed', v_player.id, v_player.display_name,
            v_player.display_name || ' completed ' || v_pattern_label || '.', v_move_id);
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
    'winner_player_id', v_winner
  );
exception
  when unique_violation then
    raise exception 'That number was already selected on your board. Refreshing game state is recommended.';
end;
$$;

revoke all on function public.make_move(uuid, integer) from public, anon;
grant execute on function public.make_move(uuid, integer) to authenticated;

commit;
