import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.SUPABASE_TEST_URL;
const anonKey = process.env.SUPABASE_TEST_ANON_KEY;
const serviceRoleKey = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY;
const enabled = Boolean(url && anonKey && serviceRoleKey);
const liveDescribe = enabled ? describe : describe.skip;

const board = (size: number): number[] => Array.from({ length: size * size }, (_, index) => index + 1);
const reversedBoard = (size: number): number[] => board(size).reverse();

liveDescribe('live Supabase private-room integration', () => {
  let admin: SupabaseClient;
  let playerA: SupabaseClient;
  let playerB: SupabaseClient;
  let userA = '';
  let userB = '';
  let roomId = '';
  let playerAId = '';
  let playerBId = '';
  const roomCode = `T${Date.now().toString(36).slice(-7)}`.toUpperCase();

  beforeAll(async () => {
    admin = createClient(url!, serviceRoleKey!, { auth: { persistSession: false } });
    playerA = createClient(url!, anonKey!, { auth: { persistSession: false } });
    playerB = createClient(url!, anonKey!, { auth: { persistSession: false } });

    const [{ data: authA, error: authAError }, { data: authB, error: authBError }] = await Promise.all([
      playerA.auth.signInAnonymously(),
      playerB.auth.signInAnonymously(),
    ]);
    if (authAError) throw authAError;
    if (authBError) throw authBError;
    userA = authA.user!.id;
    userB = authB.user!.id;

    const { data: created, error: createError } = await admin.rpc('create_room_secure', {
      p_user_id: userA,
      p_room_code: roomCode,
      p_password: 'secret-room',
      p_display_name: 'Player A',
      p_max_players: 2,
      p_board_size: 5,
      p_win_rule: 'all',
      p_board: board(5),
    });
    if (createError) throw createError;
    playerAId = (created as { player_id: string }).player_id;

    const { data: joined, error: joinError } = await admin.rpc('join_room_secure', {
      p_user_id: userB,
      p_room_code: roomCode,
      p_password: 'secret-room',
      p_display_name: 'Player B',
      p_board: reversedBoard(5),
    });
    if (joinError) throw joinError;
    playerBId = (joined as { player_id: string }).player_id;

    const { data: snapshot, error: snapshotError } = await playerA.rpc('get_room_snapshot', {
      p_room_code: roomCode,
    });
    if (snapshotError) throw snapshotError;
    roomId = (snapshot as { room: { id: string } }).room.id;
  }, 30_000);

  afterAll(async () => {
    if (roomId) await admin.from('rooms').delete().eq('id', roomId);
    if (userA) await admin.auth.admin.deleteUser(userA);
    if (userB) await admin.auth.admin.deleteUser(userB);
  });

  it('returns only each caller private board and blocks cross-player board queries', async () => {
    const [{ data: privateA, error: errorA }, { data: privateB, error: errorB }] = await Promise.all([
      playerA.rpc('get_my_private_board', { p_room_id: roomId }),
      playerB.rpc('get_my_private_board', { p_room_id: roomId }),
    ]);
    expect(errorA).toBeNull();
    expect(errorB).toBeNull();
    expect(privateA).toMatchObject({ player_id: playerAId, board: board(5), selected_numbers: [] });
    expect(privateB).toMatchObject({ player_id: playerBId, board: reversedBoard(5), selected_numbers: [] });

    const [{ error: crossA }, { error: crossB }] = await Promise.all([
      playerA.from('room_players').select('board').eq('id', playerBId),
      playerB.from('room_players').select('board,selected_numbers').eq('id', playerAId),
    ]);
    expect(crossA).not.toBeNull();
    expect(crossB).not.toBeNull();
  });

  it('returns only safe public player summaries', async () => {
    const { data, error } = await playerA.rpc('get_room_snapshot', { p_room_code: roomCode });
    expect(error).toBeNull();
    const snapshot = data as {
      players: Array<Record<string, unknown>>;
      me: Record<string, unknown>;
    };
    expect(snapshot.players).toHaveLength(2);
    for (const summary of snapshot.players) {
      expect(summary).not.toHaveProperty('board');
      expect(summary).not.toHaveProperty('selected_numbers');
      expect(summary).not.toHaveProperty('winning_pattern');
    }
    expect(snapshot.me).toHaveProperty('board');
    expect(snapshot.me).toHaveProperty('selected_numbers');
  });

  it('updates only the acting player while retaining public activity', async () => {
    const { error: startError } = await playerA.rpc('start_game', { p_room_id: roomId });
    expect(startError).toBeNull();
    const beforeB = await playerB.rpc('get_my_private_board', { p_room_id: roomId });

    const { error: moveError } = await playerA.rpc('make_move', {
      p_room_id: roomId,
      p_selected_number: 5,
    });
    expect(moveError).toBeNull();

    const [{ data: afterA }, { data: afterB }, { data: snapshotB }] = await Promise.all([
      playerA.rpc('get_my_private_board', { p_room_id: roomId }),
      playerB.rpc('get_my_private_board', { p_room_id: roomId }),
      playerB.rpc('get_room_snapshot', { p_room_code: roomCode }),
    ]);
    expect(afterA).toMatchObject({ board: board(5), selected_numbers: [5] });
    expect(afterB).toEqual(beforeB.data);
    expect((snapshotB as { events: Array<{ message: string }> }).events)
      .toContainEqual(expect.objectContaining({ message: 'Player A selected 5.' }));
  });

  it('enforces host/status rules, synchronizes size, and starts a new round in the same room', async () => {
    const activeChange = await playerA.rpc('change_room_board_size', {
      p_room_id: roomId,
      p_board_size: 6,
      p_host_board: board(6),
    });
    expect(activeChange.error?.message).toContain('cannot change during an active round');

    for (const [client, number] of [
      [playerB, 25], [playerA, 1], [playerB, 24], [playerA, 2],
      [playerB, 23], [playerA, 3], [playerB, 22], [playerA, 4],
    ] as Array<[SupabaseClient, number]>) {
      const { error } = await client.rpc('make_move', {
        p_room_id: roomId,
        p_selected_number: number,
      });
      expect(error).toBeNull();
    }

    const nonHostChange = await playerB.rpc('change_room_board_size', {
      p_room_id: roomId,
      p_board_size: 6,
      p_host_board: reversedBoard(6),
    });
    expect(nonHostChange.error?.message).toContain('Only the host');

    await playerB.realtime.setAuth();
    const channel = playerB.channel(`room:${roomId}`, { config: { private: true } });
    let resolveBroadcast: (payload: Record<string, unknown>) => void = () => undefined;
    let broadcastTimer: ReturnType<typeof setTimeout>;
    const broadcast = new Promise<Record<string, unknown>>((resolve, reject) => {
      resolveBroadcast = resolve;
      broadcastTimer = setTimeout(() => reject(new Error('Timed out waiting for board-size Broadcast.')), 45_000);
    });
    channel.on('broadcast', { event: 'room_changed' }, ({ payload }) => {
      const message = payload as Record<string, unknown>;
      if (message.type === 'board_size_changed') {
        clearTimeout(broadcastTimer);
        resolveBroadcast(message);
      }
    });
    await new Promise<void>((resolve, reject) => {
      channel.subscribe((status) => {
        if (status === 'SUBSCRIBED') resolve();
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          reject(new Error(`Realtime subscription failed: ${status}`));
        }
      }, 30_000);
    });
    await new Promise((resolve) => setTimeout(resolve, 500));

    const { error: changeError } = await playerA.rpc('change_room_board_size', {
      p_room_id: roomId,
      p_board_size: 6,
      p_host_board: board(6),
    });
    expect(changeError).toBeNull();
    const syncedPayload = await broadcast;
    expect(syncedPayload).toMatchObject({ type: 'board_size_changed', board_size: 6 });
    expect(syncedPayload).not.toHaveProperty('board');
    expect(syncedPayload).not.toHaveProperty('selected_numbers');
    expect(syncedPayload).not.toHaveProperty('winning_pattern');
    await playerB.removeChannel(channel);

    const { data: pendingB } = await playerB.rpc('get_room_snapshot', { p_room_code: roomCode });
    expect(pendingB).toMatchObject({
      room: { id: roomId, room_code: roomCode, board_size: 6, has_password: true, host_player_id: playerAId },
      me: { id: playerBId, board: [], selected_numbers: [], is_ready: false },
    });
    expect((pendingB as { players: unknown[] }).players).toHaveLength(2);

    const { error: boardError } = await playerB.rpc('set_my_board', {
      p_room_id: roomId,
      p_board_size: 6,
      p_board: reversedBoard(6),
    });
    expect(boardError).toBeNull();
    const { data: refreshedB } = await playerB.rpc('get_room_snapshot', { p_room_code: roomCode });
    expect(refreshedB).toMatchObject({
      room: { id: roomId, room_code: roomCode, board_size: 6, has_password: true, host_player_id: playerAId },
      me: { board: reversedBoard(6), selected_numbers: [], is_ready: true },
    });

    const { error: restartError } = await playerA.rpc('start_game', { p_room_id: roomId });
    expect(restartError).toBeNull();
    const { data: restarted } = await playerA.rpc('get_room_snapshot', { p_room_code: roomCode });
    expect(restarted).toMatchObject({
      room: { id: roomId, room_code: roomCode, board_size: 6, status: 'active' },
      me: { board: board(6), selected_numbers: [] },
    });
    expect((restarted as { players: unknown[] }).players).toHaveLength(2);
  }, 60_000);
});
