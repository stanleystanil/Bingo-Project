begin;

create extension if not exists pgcrypto with schema extensions;

create table public.rooms (
  id uuid primary key default gen_random_uuid(),
  room_code varchar(8) not null unique check (room_code ~ '^[A-Z0-9]{6,8}$'),
  password_hash text,
  has_password boolean generated always as (password_hash is not null) stored,
  host_player_id uuid,
  max_players smallint not null check (max_players between 2 and 12),
  status text not null default 'lobby' check (status in ('lobby', 'active', 'finished', 'closed')),
  current_turn_player_id uuid,
  winner_player_id uuid,
  winning_pattern jsonb,
  board_size smallint not null check (board_size between 5 and 50),
  win_rule text not null check (win_rule in ('all', 'rc', 'rows')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.room_players (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  display_name varchar(24) not null check (
    char_length(display_name) between 2 and 24
      and display_name !~ '[[:cntrl:]]'
      and display_name ~ '^[[:alnum:]][[:alnum:] ._''-]*$'
  ),
  is_host boolean not null default false,
  is_ready boolean not null default false,
  is_connected boolean not null default true,
  board integer[] not null,
  joined_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unique (room_id, user_id)
);

alter table public.rooms
  add constraint rooms_host_player_id_fkey foreign key (host_player_id) references public.room_players(id) on delete set null,
  add constraint rooms_current_turn_player_id_fkey foreign key (current_turn_player_id) references public.room_players(id) on delete set null,
  add constraint rooms_winner_player_id_fkey foreign key (winner_player_id) references public.room_players(id) on delete set null;

create unique index room_players_display_name_unique
  on public.room_players (room_id, lower(display_name));
create unique index room_players_one_host
  on public.room_players (room_id) where is_host;
create index room_players_room_joined_idx
  on public.room_players (room_id, joined_at, id);
create index room_players_user_idx on public.room_players (user_id);

create table public.game_moves (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  player_id uuid references public.room_players(id) on delete set null,
  player_display_name varchar(24) not null,
  selected_number integer not null check (selected_number > 0),
  move_order integer not null check (move_order > 0),
  created_at timestamptz not null default now(),
  unique (room_id, selected_number),
  unique (room_id, move_order)
);

create index game_moves_room_created_idx on public.game_moves (room_id, created_at desc);

create table public.game_state (
  room_id uuid primary key references public.rooms(id) on delete cascade,
  selected_numbers integer[] not null default '{}',
  current_turn_player_id uuid references public.room_players(id) on delete set null,
  winner_player_id uuid references public.room_players(id) on delete set null,
  winning_pattern jsonb,
  status text not null default 'lobby' check (status in ('lobby', 'active', 'finished', 'closed')),
  version integer not null default 0 check (version >= 0),
  updated_at timestamptz not null default now()
);

create table public.room_events (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  event_type text not null check (event_type in ('joined', 'left', 'selected', 'started', 'turn', 'completed', 'won', 'ended', 'host_changed')),
  player_id uuid references public.room_players(id) on delete set null,
  display_name varchar(24),
  message varchar(180) not null,
  move_id uuid references public.game_moves(id) on delete set null,
  created_at timestamptz not null default now()
);

create index room_events_room_created_idx on public.room_events (room_id, created_at desc);

create or replace function public.is_room_member(p_room_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.room_players
    where room_id = p_room_id and user_id = (select auth.uid())
  );
$$;

revoke all on function public.is_room_member(uuid) from public;
grant execute on function public.is_room_member(uuid) to authenticated;

alter table public.rooms enable row level security;
alter table public.room_players enable row level security;
alter table public.game_moves enable row level security;
alter table public.game_state enable row level security;
alter table public.room_events enable row level security;

create policy rooms_member_select on public.rooms
  for select to authenticated using ((select public.is_room_member(id)));
create policy room_players_member_select on public.room_players
  for select to authenticated using ((select public.is_room_member(room_id)));
create policy game_moves_member_select on public.game_moves
  for select to authenticated using ((select public.is_room_member(room_id)));
create policy game_state_member_select on public.game_state
  for select to authenticated using ((select public.is_room_member(room_id)));
create policy room_events_member_select on public.room_events
  for select to authenticated using ((select public.is_room_member(room_id)));

revoke all on public.rooms, public.room_players, public.game_moves, public.game_state, public.room_events from anon, authenticated;
grant select (id, room_code, has_password, host_player_id, max_players, status, current_turn_player_id, winner_player_id, winning_pattern, board_size, win_rule, created_at, updated_at)
  on public.rooms to authenticated;
grant select (id, room_id, user_id, display_name, is_host, is_ready, is_connected, joined_at, last_seen_at)
  on public.room_players to authenticated;
grant select on public.game_moves, public.game_state, public.room_events to authenticated;

create or replace function public.valid_board(p_board integer[], p_size integer)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select cardinality(p_board) = p_size * p_size
    and (select count(distinct value) = p_size * p_size from unnest(p_board) value)
    and (select min(value) = 1 and max(value) = p_size * p_size from unnest(p_board) value);
$$;

revoke all on function public.valid_board(integer[], integer) from public;

create or replace function public.valid_display_name(p_display_name text)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select coalesce(
    char_length(p_display_name) between 2 and 24
      and p_display_name !~ '[[:cntrl:]]'
      and p_display_name ~ '^[[:alnum:]][[:alnum:] ._''-]*$',
    false
  );
$$;

revoke all on function public.valid_display_name(text) from public;

create or replace function public.calculate_winning_patterns(
  p_board integer[], p_selected_numbers integer[], p_size integer, p_rule text
)
returns jsonb
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_patterns jsonb := '[]'::jsonb;
  v_complete boolean;
  v_row integer;
  v_col integer;
begin
  for v_row in 0..p_size - 1 loop
    v_complete := true;
    for v_col in 0..p_size - 1 loop
      if not (p_board[v_row * p_size + v_col + 1] = any(p_selected_numbers)) then
        v_complete := false;
        exit;
      end if;
    end loop;
    if v_complete then
      v_patterns := v_patterns || jsonb_build_array(jsonb_build_object('type', 'row', 'index', v_row));
    end if;
  end loop;

  if p_rule <> 'rows' then
    for v_col in 0..p_size - 1 loop
      v_complete := true;
      for v_row in 0..p_size - 1 loop
        if not (p_board[v_row * p_size + v_col + 1] = any(p_selected_numbers)) then
          v_complete := false;
          exit;
        end if;
      end loop;
      if v_complete then
        v_patterns := v_patterns || jsonb_build_array(jsonb_build_object('type', 'col', 'index', v_col));
      end if;
    end loop;
  end if;

  if p_rule = 'all' then
    v_complete := true;
    for v_row in 0..p_size - 1 loop
      if not (p_board[v_row * p_size + v_row + 1] = any(p_selected_numbers)) then
        v_complete := false;
        exit;
      end if;
    end loop;
    if v_complete then
      v_patterns := v_patterns || jsonb_build_array(jsonb_build_object('type', 'diag', 'index', 0));
    end if;

    v_complete := true;
    for v_row in 0..p_size - 1 loop
      if not (p_board[v_row * p_size + (p_size - v_row - 1) + 1] = any(p_selected_numbers)) then
        v_complete := false;
        exit;
      end if;
    end loop;
    if v_complete then
      v_patterns := v_patterns || jsonb_build_array(jsonb_build_object('type', 'diag', 'index', 1));
    end if;
  end if;

  return v_patterns;
end;
$$;

revoke all on function public.calculate_winning_patterns(integer[], integer[], integer, text) from public;

create or replace function public.create_room_secure(
  p_user_id uuid,
  p_room_code text,
  p_password text,
  p_display_name text,
  p_max_players integer,
  p_board_size integer,
  p_win_rule text,
  p_board integer[]
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_room public.rooms;
  v_player public.room_players;
  v_event_id uuid;
begin
  p_room_code := upper(trim(p_room_code));
  p_display_name := regexp_replace(trim(p_display_name), '\s+', ' ', 'g');
  if p_room_code !~ '^[A-Z0-9]{6,8}$' then raise exception 'Room code must contain 6 to 8 letters or numbers.'; end if;
  if not public.valid_display_name(p_display_name) then raise exception 'Display name must be 2 to 24 characters and use only letters, numbers, spaces, periods, underscores, apostrophes, or hyphens.'; end if;
  if p_max_players not between 2 and 12 then raise exception 'Player limit must be between 2 and 12.'; end if;
  if p_board_size not between 5 and 50 then raise exception 'Board size must be between 5 and 50.'; end if;
  if p_win_rule not in ('all', 'rc', 'rows') then raise exception 'Unknown win rule.'; end if;
  if p_password is not null and char_length(p_password) not between 6 and 72 then raise exception 'Room credentials must be 6 to 72 characters.'; end if;
  if not public.valid_board(p_board, p_board_size) then raise exception 'Board is invalid.'; end if;
  if not exists (select 1 from auth.users where id = p_user_id) then raise exception 'Session user does not exist.'; end if;

  insert into public.rooms (room_code, password_hash, max_players, board_size, win_rule)
  values (p_room_code, case when p_password is null then null else crypt(p_password, gen_salt('bf', 10)) end, p_max_players, p_board_size, p_win_rule)
  returning * into v_room;

  insert into public.room_players (room_id, user_id, display_name, is_host, board)
  values (v_room.id, p_user_id, p_display_name, true, p_board)
  returning * into v_player;

  update public.rooms set host_player_id = v_player.id, updated_at = now() where id = v_room.id;
  insert into public.game_state (room_id) values (v_room.id);
  insert into public.room_events (room_id, event_type, player_id, display_name, message)
  values (v_room.id, 'joined', v_player.id, v_player.display_name, v_player.display_name || ' created the room.')
  returning id into v_event_id;

  perform realtime.send(jsonb_build_object('event_id', v_event_id, 'type', 'joined'), 'room_changed', 'room:' || v_room.id, true);
  return jsonb_build_object('room_code', v_room.room_code, 'player_id', v_player.id);
end;
$$;

revoke all on function public.create_room_secure(uuid, text, text, text, integer, integer, text, integer[]) from public, anon, authenticated;
grant execute on function public.create_room_secure(uuid, text, text, text, integer, integer, text, integer[]) to service_role;

create or replace function public.inspect_room_secure(p_room_code text)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'room_code', room_code,
    'board_size', board_size,
    'has_password', has_password,
    'status', status,
    'max_players', max_players,
    'player_count', (select count(*) from public.room_players where room_id = rooms.id)
  )
  from public.rooms
  where room_code = upper(trim(p_room_code));
$$;

revoke all on function public.inspect_room_secure(text) from public, anon, authenticated;
grant execute on function public.inspect_room_secure(text) to service_role;

create or replace function public.join_room_secure(
  p_user_id uuid,
  p_room_code text,
  p_password text,
  p_display_name text,
  p_board integer[]
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_room public.rooms;
  v_player public.room_players;
  v_count integer;
  v_event_id uuid;
begin
  p_room_code := upper(trim(p_room_code));
  p_display_name := regexp_replace(trim(p_display_name), '\s+', ' ', 'g');
  select * into v_room from public.rooms where room_code = p_room_code for update;
  if not found then raise exception 'Room not found.'; end if;
  if v_room.status = 'closed' then raise exception 'This room is closed.'; end if;
  if v_room.status <> 'lobby' then raise exception 'This game has already started.'; end if;
  if not public.valid_display_name(p_display_name) then raise exception 'Display name must be 2 to 24 characters and use only letters, numbers, spaces, periods, underscores, apostrophes, or hyphens.'; end if;
  if not public.valid_board(p_board, v_room.board_size) then raise exception 'Board is invalid.'; end if;
  if v_room.password_hash is not null and (p_password is null or crypt(p_password, v_room.password_hash) <> v_room.password_hash) then
    raise exception 'Incorrect room credentials.';
  end if;

  select * into v_player from public.room_players where room_id = v_room.id and user_id = p_user_id;
  if found then
    update public.room_players set is_connected = true, last_seen_at = now() where id = v_player.id returning * into v_player;
    return jsonb_build_object('room_code', v_room.room_code, 'player_id', v_player.id);
  end if;

  select count(*) into v_count from public.room_players where room_id = v_room.id;
  if v_count >= v_room.max_players then raise exception 'This room is full.'; end if;
  if exists (select 1 from public.room_players where room_id = v_room.id and lower(display_name) = lower(p_display_name)) then
    raise exception 'That display name is already active in this room.';
  end if;

  insert into public.room_players (room_id, user_id, display_name, board)
  values (v_room.id, p_user_id, p_display_name, p_board)
  returning * into v_player;
  insert into public.room_events (room_id, event_type, player_id, display_name, message)
  values (v_room.id, 'joined', v_player.id, v_player.display_name, v_player.display_name || ' joined the room.')
  returning id into v_event_id;
  update public.rooms set updated_at = now() where id = v_room.id;
  perform realtime.send(jsonb_build_object('event_id', v_event_id, 'type', 'joined'), 'room_changed', 'room:' || v_room.id, true);
  return jsonb_build_object('room_code', v_room.room_code, 'player_id', v_player.id);
end;
$$;

revoke all on function public.join_room_secure(uuid, text, text, text, integer[]) from public, anon, authenticated;
grant execute on function public.join_room_secure(uuid, text, text, text, integer[]) to service_role;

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
  select id into v_room_id from public.rooms where room_code = upper(trim(p_room_code));
  if v_room_id is null then raise exception 'Room not found.'; end if;
  select id into v_me_id from public.room_players where room_id = v_room_id and user_id = (select auth.uid());
  if v_me_id is null then raise exception 'Join this room before opening it.'; end if;

  return jsonb_build_object(
    'room', (select to_jsonb(r) from (
      select id, room_code, host_player_id, max_players, status, current_turn_player_id, winner_player_id,
             winning_pattern, board_size, win_rule, has_password, created_at, updated_at
      from public.rooms where id = v_room_id
    ) r),
    'players', coalesce((select jsonb_agg(to_jsonb(p) order by p.joined_at, p.id) from (
      select id, room_id, user_id, display_name, is_host, is_ready, is_connected, joined_at, last_seen_at
      from public.room_players where room_id = v_room_id
    ) p), '[]'::jsonb),
    'gameState', (select to_jsonb(g) from public.game_state g where room_id = v_room_id),
    'events', coalesce((select jsonb_agg(to_jsonb(e) order by e.created_at desc, e.id desc) from (
      select id, room_id, event_type, player_id, display_name, message, move_id, created_at
      from public.room_events where room_id = v_room_id order by created_at desc, id desc limit 60
    ) e), '[]'::jsonb),
    'me', (select to_jsonb(m) from public.room_players m where id = v_me_id)
  );
end;
$$;

revoke all on function public.get_room_snapshot(text) from public, anon;
grant execute on function public.get_room_snapshot(text) to authenticated;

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
  v_event_id uuid;
begin
  select * into v_room from public.rooms where id = p_room_id for update;
  if not found then raise exception 'Room not found.'; end if;
  select * into v_player from public.room_players where room_id = p_room_id and user_id = (select auth.uid());
  if not found or v_player.id <> v_room.host_player_id then raise exception 'Only the host can start the game.'; end if;
  if v_room.status <> 'lobby' then raise exception 'The room is not waiting in the lobby.'; end if;
  select count(*) into v_count from public.room_players where room_id = p_room_id;
  if v_count <> v_room.max_players then raise exception 'The room needs exactly % players before starting.', v_room.max_players; end if;
  select id into v_first from public.room_players where room_id = p_room_id order by joined_at, id limit 1;

  update public.rooms set status = 'active', current_turn_player_id = v_first, winner_player_id = null,
    winning_pattern = null, updated_at = now() where id = p_room_id;
  update public.game_state set status = 'active', selected_numbers = '{}', current_turn_player_id = v_first,
    winner_player_id = null, winning_pattern = null, version = version + 1, updated_at = now() where room_id = p_room_id;
  insert into public.room_events (room_id, event_type, player_id, display_name, message)
  values (p_room_id, 'started', v_player.id, v_player.display_name, v_player.display_name || ' started the game.')
  returning id into v_event_id;
  perform realtime.send(jsonb_build_object('event_id', v_event_id, 'type', 'started'), 'room_changed', 'room:' || p_room_id, true);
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
  v_candidate public.room_players;
  v_next uuid;
  v_selected integer[];
  v_patterns jsonb;
  v_winner uuid;
  v_winner_name text;
  v_pattern_label text;
  v_next_name text;
  v_move_id uuid;
  v_event_id uuid;
begin
  select * into v_room from public.rooms where id = p_room_id for update;
  if not found then raise exception 'Room not found.'; end if;
  select * into v_state from public.game_state where room_id = p_room_id for update;
  select * into v_player from public.room_players where room_id = p_room_id and user_id = (select auth.uid());
  if not found then raise exception 'You are not a member of this room.'; end if;
  if v_room.status <> 'active' or v_state.status <> 'active' then raise exception 'The game is not active.'; end if;
  if v_state.current_turn_player_id <> v_player.id then raise exception 'It is not your turn.'; end if;
  if p_selected_number < 1 or p_selected_number > v_room.board_size * v_room.board_size then raise exception 'That number is outside this board.'; end if;
  if p_selected_number = any(v_state.selected_numbers) then raise exception 'That number has already been selected.'; end if;

  v_selected := array_append(v_state.selected_numbers, p_selected_number);
  insert into public.game_moves (room_id, player_id, player_display_name, selected_number, move_order)
  values (p_room_id, v_player.id, v_player.display_name, p_selected_number, v_state.version + 1)
  returning id into v_move_id;

  for v_candidate in select * from public.room_players where room_id = p_room_id order by joined_at, id loop
    v_patterns := public.calculate_winning_patterns(v_candidate.board, v_selected, v_room.board_size, v_room.win_rule);
    if jsonb_array_length(v_patterns) > 0 then
      v_winner := v_candidate.id;
      v_winner_name := v_candidate.display_name;
      exit;
    end if;
  end loop;

  insert into public.room_events (room_id, event_type, player_id, display_name, message, move_id)
  values (p_room_id, 'selected', v_player.id, v_player.display_name,
          v_player.display_name || ' selected ' || p_selected_number || '.', v_move_id)
  returning id into v_event_id;

  if v_winner is not null then
    update public.rooms set status = 'finished', current_turn_player_id = null, winner_player_id = v_winner,
      winning_pattern = v_patterns, updated_at = now() where id = p_room_id;
    update public.game_state set selected_numbers = v_selected, current_turn_player_id = null, winner_player_id = v_winner,
      winning_pattern = v_patterns, status = 'finished', version = version + 1, updated_at = now() where room_id = p_room_id;
    v_pattern_label := case v_patterns -> 0 ->> 'type'
      when 'row' then 'a row'
      when 'col' then 'a column'
      else 'a diagonal'
    end;
    insert into public.room_events (room_id, event_type, player_id, display_name, message, move_id)
    values (p_room_id, 'completed', v_winner, v_winner_name, v_winner_name || ' completed ' || v_pattern_label || '.', v_move_id);
    insert into public.room_events (room_id, event_type, player_id, display_name, message, move_id)
    values (p_room_id, 'won', v_winner, v_winner_name, v_winner_name || ' won the game.', v_move_id)
    returning id into v_event_id;
    insert into public.room_events (room_id, event_type, player_id, display_name, message, move_id)
    values (p_room_id, 'ended', v_winner, v_winner_name, 'Game ended.', v_move_id)
    returning id into v_event_id;
  else
    select id, display_name into v_next, v_next_name from public.room_players
      where room_id = p_room_id and (joined_at, id) > (v_player.joined_at, v_player.id)
      order by joined_at, id limit 1;
    if v_next is null then
      select id, display_name into v_next, v_next_name from public.room_players where room_id = p_room_id order by joined_at, id limit 1;
    end if;
    update public.rooms set current_turn_player_id = v_next, updated_at = now() where id = p_room_id;
    update public.game_state set selected_numbers = v_selected, current_turn_player_id = v_next,
      version = version + 1, updated_at = now() where room_id = p_room_id;
    insert into public.room_events (room_id, event_type, player_id, display_name, message, move_id)
    values (p_room_id, 'turn', v_next, v_next_name, 'It is ' || v_next_name || '''s turn.', v_move_id)
    returning id into v_event_id;
  end if;

  perform realtime.send(
    jsonb_build_object('event_id', v_event_id, 'type', case when v_winner is null then 'turn' else 'ended' end, 'version', v_state.version + 1),
    'room_changed', 'room:' || p_room_id, true
  );
  return jsonb_build_object('move_id', v_move_id, 'version', v_state.version + 1, 'winner_player_id', v_winner);
exception
  when unique_violation then raise exception 'That number was already selected. Refreshing game state is recommended.';
end;
$$;

revoke all on function public.make_move(uuid, integer) from public, anon;
grant execute on function public.make_move(uuid, integer) to authenticated;

create or replace function public.set_player_connection(p_room_id uuid, p_connected boolean)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.room_players
    set is_connected = p_connected, last_seen_at = now()
    where room_id = p_room_id and user_id = (select auth.uid());
  if not found then raise exception 'You are not a member of this room.'; end if;
end;
$$;

revoke all on function public.set_player_connection(uuid, boolean) from public, anon;
grant execute on function public.set_player_connection(uuid, boolean) to authenticated;

create or replace function public.leave_room(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_room public.rooms;
  v_player public.room_players;
  v_successor public.room_players;
  v_event_id uuid;
begin
  select * into v_room from public.rooms where id = p_room_id for update;
  select * into v_player from public.room_players where room_id = p_room_id and user_id = (select auth.uid());
  if not found then raise exception 'You are not a member of this room.'; end if;
  select * into v_successor from public.room_players
    where room_id = p_room_id and id <> v_player.id order by joined_at, id limit 1;

  if v_successor.id is null then
    update public.rooms set host_player_id = null, current_turn_player_id = null, winner_player_id = null,
      status = 'closed', updated_at = now() where id = p_room_id;
    update public.game_state set current_turn_player_id = null, winner_player_id = null,
      status = 'closed', version = version + 1, updated_at = now() where room_id = p_room_id;
  else
    if v_player.id = v_room.host_player_id then
      update public.room_players set is_host = false where id = v_player.id;
      update public.room_players set is_host = true where id = v_successor.id;
      update public.rooms set host_player_id = v_successor.id, updated_at = now() where id = p_room_id;
      insert into public.room_events (room_id, event_type, player_id, display_name, message)
      values (p_room_id, 'host_changed', v_successor.id, v_successor.display_name, v_successor.display_name || ' is now the host.');
    end if;
    if v_player.id = v_room.current_turn_player_id then
      update public.rooms set current_turn_player_id = v_successor.id, updated_at = now() where id = p_room_id;
      update public.game_state set current_turn_player_id = v_successor.id, version = version + 1, updated_at = now() where room_id = p_room_id;
    end if;
  end if;

  insert into public.room_events (room_id, event_type, player_id, display_name, message)
  values (p_room_id, 'left', v_player.id, v_player.display_name, v_player.display_name || ' left the room.')
  returning id into v_event_id;
  delete from public.room_players where id = v_player.id;
  perform realtime.send(jsonb_build_object('event_id', v_event_id, 'type', 'left'), 'room_changed', 'room:' || p_room_id, true);
end;
$$;

revoke all on function public.leave_room(uuid) from public, anon;
grant execute on function public.leave_room(uuid) to authenticated;

create or replace function public.realtime_room_id()
returns uuid
language plpgsql
stable
security definer
set search_path = public, realtime, pg_temp
as $$
declare
  v_topic text := realtime.topic();
begin
  if v_topic ~ '^room:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return split_part(v_topic, ':', 2)::uuid;
  end if;
  return null;
exception when invalid_text_representation then
  return null;
end;
$$;

revoke all on function public.realtime_room_id() from public;
grant execute on function public.realtime_room_id() to authenticated;

create policy room_members_receive_realtime on realtime.messages
  for select to authenticated
  using (
    extension in ('broadcast', 'presence')
    and (select public.is_room_member((select public.realtime_room_id())))
  );

create policy room_members_send_realtime on realtime.messages
  for insert to authenticated
  with check (
    extension in ('broadcast', 'presence')
    and (select public.is_room_member((select public.realtime_room_id())))
  );

commit;
