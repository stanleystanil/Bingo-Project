import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const migration = readFileSync(
  resolve(root, 'supabase/migrations/20260802010000_private_player_boards_and_room_board_size.sql'),
  'utf8',
);
const progressMigration = readFileSync(
  resolve(root, 'supabase/migrations/20260802020000_restore_bingo_progress_and_random_starts.sql'),
  'utf8',
);
const sharedCallsMigration = readFileSync(
  resolve(root, 'supabase/migrations/20260803000000_shared_called_numbers.sql'),
  'utf8',
);
const types = readFileSync(resolve(root, 'src/types.ts'), 'utf8');
const client = readFileSync(resolve(root, 'src/supabase.ts'), 'utf8');
const app = readFileSync(resolve(root, 'src/main.ts'), 'utf8');

function functionBody(name: string, nextName?: string, source = migration): string {
  const start = source.indexOf(`create or replace function public.${name}`);
  const end = nextName
    ? source.indexOf(`create or replace function public.${nextName}`, start + 1)
    : source.length;
  expect(start).toBeGreaterThan(-1);
  return source.slice(start, end === -1 ? source.length : end);
}

const privateBoard = functionBody('get_my_private_board', 'get_room_snapshot');
const snapshot = functionBody('get_room_snapshot', 'set_my_board');
const setBoard = functionBody('set_my_board', 'change_room_board_size');
const changeSize = functionBody('change_room_board_size', 'start_game');
const startGame = functionBody('start_game', 'make_move');
const patternCount = functionBody('completed_pattern_count', 'select_starting_player', progressMigration);
const randomStarter = functionBody('select_starting_player', 'start_game', progressMigration);
const currentStartGame = functionBody('start_game', 'make_move', progressMigration);
const currentSnapshot = functionBody('get_room_snapshot', 'make_move', sharedCallsMigration);
const currentMakeMove = functionBody('make_move', undefined, sharedCallsMigration);

describe('private board authorization and synchronization contract', () => {
  it('lets Player A fetch only Player A board data', () => {
    expect(privateBoard).toContain('rp.user_id = (select auth.uid())');
    expect(privateBoard).toContain("'board', rp.board");
    expect(privateBoard).not.toContain('p_player_id');
  });

  it('lets Player B fetch only Player B board data through the same owner-scoped RPC', () => {
    expect(privateBoard).toContain('where rp.room_id = p_room_id');
    expect(privateBoard).toContain('grant execute on function public.get_my_private_board(uuid) to authenticated');
  });

  it('does not let Player A request Player B board', () => {
    expect(privateBoard).not.toMatch(/p_(target_)?player_id/);
    expect(migration).not.toMatch(/grant select \([^)]*board[^)]*\) on public\.room_players/s);
  });

  it('does not let Player B request Player A selections', () => {
    expect(privateBoard).not.toMatch(/p_(target_)?user_id/);
    expect(migration).not.toMatch(/grant select \([^)]*selected_numbers[^)]*\) on public\.room_players/s);
  });

  it('returns room-player summaries with no private board fields', () => {
    const playersSection = snapshot.slice(snapshot.indexOf("'players'"), snapshot.indexOf("'gameState'"));
    expect(playersSection).not.toMatch(/'board'|'selected_numbers'|winning_pattern/);
    const summaryType = types.slice(types.indexOf('export interface RoomPlayerSummary'), types.indexOf('export interface GameState'));
    expect(summaryType).not.toMatch(/board|selected_numbers/);
  });

  it('keeps Realtime and Presence payloads free of private board data', () => {
    const payloads = [migration, sharedCallsMigration, client]
      .join('\n')
      .match(/(?:realtime\.send|channel\.track)\([\s\S]*?\);/g) ?? [];
    expect(payloads.length).toBeGreaterThan(0);
    for (const payload of payloads) {
      expect(payload).not.toMatch(/'board'|'selected_numbers'|'winning_pattern'|private board coordinates/i);
    }
    expect(client).toContain("channel.track({ player_id: player.id, display_name: player.display_name })");
    expect(client).toContain("handlers.onChanged({ type: 'subscribed' })");
  });

  it('uses one shared called-number history without exposing private boards', () => {
    expect(currentSnapshot).toContain("'called_numbers', g.selected_numbers");
    expect(currentMakeMove).toContain('v_selected := array_append(v_state.selected_numbers, p_selected_number)');
    expect(currentMakeMove).toContain('for v_candidate in');
    expect(currentMakeMove).toContain('v_candidate.board, v_selected');
    expect(app).toContain('snapshot.gameState.called_numbers ?? snapshot.me.selected_numbers');
  });

  it('keeps the selected-number activity public without exposing a board', () => {
    expect(currentMakeMove).toContain("v_player.display_name || ' selected ' || p_selected_number || '.'");
    expect(currentSnapshot).toContain("'events'");
    expect(currentMakeMove).not.toMatch(/jsonb_build_object\([^)]*board/s);
  });

  it('does not modify any private board when a shared number is called', () => {
    const playerUpdates = currentMakeMove.match(/update public\.room_players[\s\S]*?;/g) ?? [];
    expect(playerUpdates).toHaveLength(1);
    expect(playerUpdates[0]).toContain('set last_seen_at = now()');
    expect(playerUpdates[0]).not.toMatch(/(?:board|selected_numbers)\s*=/);
    expect(currentMakeMove).toContain('set selected_numbers = v_selected');
    expect(currentMakeMove).toContain('where room_id = p_room_id');
  });
});

describe('same-room board-size and next-round contract', () => {
  it('allows the host to change size from the lobby or a finished round', () => {
    expect(changeSize).toContain("v_room.status not in ('lobby', 'finished')");
    expect(changeSize).toContain('v_player.id <> v_room.host_player_id');
  });

  it('rejects a non-host size change', () => {
    expect(changeSize).toContain('Only the host can change the board size.');
  });

  it('broadcasts the persisted board-size update to all room clients', () => {
    expect(changeSize).toContain("'type', 'board_size_changed'");
    expect(changeSize).toContain("'board_size', p_board_size");
    expect(client).toContain("onChanged: (payload:");
  });

  it('persists the selected size for refresh recovery', () => {
    expect(changeSize).toMatch(/update public\.rooms[\s\S]*board_size = p_board_size/);
    expect(snapshot).toContain("'board_size', r.board_size");
    expect(app).toContain('ensurePrivateBoard(await loadRoom(roomCode))');
  });

  it('does not allow size changes during an active round', () => {
    expect(changeSize).toContain("if v_room.status = 'active'");
    expect(changeSize).toContain('The board size cannot change during an active round.');
    expect(app).toContain("snapshot.room.status === 'active'");
  });

  it('preserves player membership in the same room', () => {
    expect(changeSize).not.toContain('delete from public.room_players');
    expect(changeSize).not.toContain('insert into public.rooms');
    expect(changeSize).toContain('where room_id = p_room_id');
  });

  it('preserves room ID and password configuration', () => {
    expect(changeSize).not.toMatch(/set[\s\S]*room_code\s*=/);
    expect(changeSize).not.toMatch(/set[\s\S]*password_hash\s*=/);
    expect(changeSize).toContain("'room_code', v_room.room_code");
  });

  it('prepares a new private board for each player at the selected size', () => {
    expect(changeSize).toContain("set board = '{}', selected_numbers = '{}', is_ready = false");
    expect(setBoard).toContain('p_board_size <> v_room.board_size');
    expect(setBoard).toContain('public.valid_board(p_board, p_board_size)');
    expect(setBoard).toContain('where id = v_player.id');
    expect(startGame).toContain('public.valid_board(rp.board, v_room.board_size)');
    expect(app).toContain('flattenGrid(generateGrid(size))');
  });

  it('clears round moves and winner state but retains durable activity', () => {
    expect(changeSize).toContain('delete from public.game_moves where room_id = p_room_id');
    expect(changeSize).toContain('winner_player_id = null');
    expect(changeSize).not.toContain('delete from public.room_events');
    expect(changeSize).toContain('The host changed the board size to');
  });
});

describe('legacy B-I-N-G-O progression contract', () => {
  it('ends the game only after five distinct completed patterns', () => {
    expect(currentMakeMove).toContain('v_candidate_pattern_count := public.completed_pattern_count(v_candidate_patterns)');
    expect(currentMakeMove).toContain('v_candidate_pattern_count >= 5');
    expect(currentMakeMove).not.toMatch(/v_candidate_pattern_count\s*>?=\s*1/);
    expect(currentMakeMove).toContain("'bingo_progress', v_actor_progress");
  });

  it('derives unique stable pattern identifiers before counting progress', () => {
    expect(patternCount).toContain("'row:' || (pattern ->> 'index')");
    expect(patternCount).toContain("'column:' || (pattern ->> 'index')");
    expect(patternCount).toContain("'diagonal:main'");
    expect(patternCount).toContain("'diagonal:anti'");
    expect(patternCount).toContain('count(distinct pattern_key)');
  });

  it('advances the turn normally after partial B, BI, BIN, or BING progress', () => {
    const winnerBranch = currentMakeMove.indexOf('if v_winner is not null then');
    const nextTurnBranch = currentMakeMove.indexOf('else', winnerBranch);
    expect(winnerBranch).toBeGreaterThan(-1);
    expect(nextTurnBranch).toBeGreaterThan(winnerBranch);
    expect(currentMakeMove.slice(nextTurnBranch)).toContain('current_turn_player_id = v_next');
  });

  it('emits completion and game-ended activity only in the full-winner branch', () => {
    const winnerBranch = currentMakeMove.slice(currentMakeMove.indexOf('if v_winner is not null then'));
    expect(winnerBranch).toContain("v_winner_name || ' completed BINGO.'");
    expect(winnerBranch).toContain("v_winner_name || ' won the game.'");
    expect(winnerBranch).toContain("'Game ended.'");
    expect(currentMakeMove.slice(0, currentMakeMove.indexOf('if v_winner is not null then')))
      .not.toMatch(/completed BINGO|won the game|Game ended/);
  });
});

describe('server-authoritative random round starter contract', () => {
  it('uses server-generated randomness and selects only ready players with valid boards', () => {
    expect(randomStarter).toContain('default gen_random_uuid()');
    expect(randomStarter).toContain('rp.is_ready');
    expect(randomStarter).toContain('public.valid_board(rp.board, r.board_size)');
    expect(randomStarter).toContain('get_byte(uuid_send(p_random_seed), 0)');
  });

  it('does not expose the deterministic selection helper to clients', () => {
    expect(progressMigration).toContain(
      'revoke all on function public.select_starting_player(uuid, uuid) from public, anon, authenticated;',
    );
    expect(currentStartGame).not.toMatch(/p_(starting|first)_player_id/);
  });

  it('persists and broadcasts the one server-selected starting player', () => {
    expect(currentStartGame.match(/public\.select_starting_player\(p_room_id\)/g)).toHaveLength(1);
    expect(currentStartGame).toContain('current_turn_player_id = v_first');
    expect(currentStartGame).toContain("'current_turn_player_id', v_first");
  });

  it('serializes simultaneous starts by locking the room before status validation', () => {
    const lock = currentStartGame.indexOf('for update;');
    const statusCheck = currentStartGame.indexOf("v_room.status <> 'lobby'");
    expect(lock).toBeGreaterThan(-1);
    expect(statusCheck).toBeGreaterThan(lock);
  });
});
