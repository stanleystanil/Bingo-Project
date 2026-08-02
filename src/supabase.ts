import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js';
import type {
  AccessResult,
  ConnectionState,
  RoomPlayer,
  RoomSnapshot,
  WinRule,
} from './types';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();

export const isSupabaseConfigured = Boolean(
  supabaseUrl &&
    supabaseKey &&
    !supabaseUrl.includes('your-project-ref') &&
    !supabaseKey.includes('your-publishable'),
);

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
      realtime: { params: { eventsPerSecond: 10 } },
    })
  : null;

function configuredClient(): SupabaseClient {
  if (!supabase) {
    throw new Error('Supabase is not configured yet. Add the two VITE_SUPABASE values to .env.');
  }
  return supabase;
}

export async function ensureGuestSession(): Promise<string> {
  const client = configuredClient();
  const { data: existing, error: sessionError } = await client.auth.getSession();
  if (sessionError) throw sessionError;
  if (existing.session?.user.id) return existing.session.user.id;

  const { data, error } = await client.auth.signInAnonymously();
  if (error) throw error;
  if (!data.user) throw new Error('Supabase did not create a guest session.');
  return data.user.id;
}

interface CreateRoomInput {
  roomCode: string;
  displayName: string;
  password: string | null;
  maxPlayers: number;
  boardSize: number;
  winRule: WinRule;
  board: number[];
}

interface JoinRoomInput {
  roomCode: string;
  displayName: string;
  password: string | null;
  board: number[];
}

export interface RoomPreview {
  room_code: string;
  board_size: number;
  has_password: boolean;
  status: string;
  max_players: number;
  player_count: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export async function extractRoomAccessErrorMessage(error: unknown): Promise<string | null> {
  if (!isRecord(error) || !('context' in error)) return null;

  const context = error.context;
  let payload: unknown = context;
  if (isRecord(context) && typeof context.json === 'function') {
    try {
      payload = await context.json();
    } catch {
      return null;
    }
  }

  if (!isRecord(payload) || typeof payload.error !== 'string') return null;
  const message = payload.error.trim();
  return message || null;
}

async function invokeRoomAccess<T>(body: Record<string, unknown>): Promise<T> {
  const client = configuredClient();
  const { data, error } = await client.functions.invoke<T>('room-access', { body });
  if (error) {
    const message = await extractRoomAccessErrorMessage(error);
    if (message) throw new Error(message);
    throw error;
  }
  if (!data) throw new Error('The room service returned an empty response.');
  return data;
}

export async function createRoom(input: CreateRoomInput): Promise<AccessResult> {
  await ensureGuestSession();
  return invokeRoomAccess<AccessResult>({ action: 'create', ...input });
}

export async function joinRoom(input: JoinRoomInput): Promise<AccessResult> {
  await ensureGuestSession();
  return invokeRoomAccess<AccessResult>({ action: 'join', ...input });
}

export async function inspectRoom(roomCode: string): Promise<RoomPreview> {
  await ensureGuestSession();
  return invokeRoomAccess<RoomPreview>({ action: 'inspect', roomCode });
}

export async function loadRoom(roomCode: string): Promise<RoomSnapshot> {
  const client = configuredClient();
  const { data, error } = await client.rpc('get_room_snapshot', { p_room_code: roomCode });
  if (error) throw error;
  if (!data) throw new Error('Room not found or this session is not a member.');
  return data as RoomSnapshot;
}

export async function startGame(roomId: string): Promise<void> {
  const { error } = await configuredClient().rpc('start_game', { p_room_id: roomId });
  if (error) throw error;
}

export async function makeMove(roomId: string, selectedNumber: number): Promise<void> {
  const { error } = await configuredClient().rpc('make_move', {
    p_room_id: roomId,
    p_selected_number: selectedNumber,
  });
  if (error) throw error;
}

export async function setMyBoard(roomId: string, boardSize: number, board: number[]): Promise<void> {
  const { error } = await configuredClient().rpc('set_my_board', {
    p_room_id: roomId,
    p_board_size: boardSize,
    p_board: board,
  });
  if (error) throw error;
}

export async function changeRoomBoardSize(
  roomId: string,
  boardSize: number,
  hostBoard: number[],
): Promise<void> {
  const { error } = await configuredClient().rpc('change_room_board_size', {
    p_room_id: roomId,
    p_board_size: boardSize,
    p_host_board: hostBoard,
  });
  if (error) throw error;
}

export async function leaveRoom(roomId: string): Promise<void> {
  const { error } = await configuredClient().rpc('leave_room', { p_room_id: roomId });
  if (error) throw error;
}

export async function setConnection(roomId: string, connected: boolean): Promise<void> {
  const { error } = await configuredClient().rpc('set_player_connection', {
    p_room_id: roomId,
    p_connected: connected,
  });
  if (error) throw error;
}

export interface RoomRealtimeHandlers {
  onChanged: (payload: {
    event_id?: string;
    type?: string;
    version?: number;
    board_size?: number;
    player_id?: string;
  }) => void;
  onPresence: (players: Array<{ player_id: string; display_name: string }>) => void;
  onConnection: (state: ConnectionState) => void;
}

export async function subscribeToRoom(
  roomId: string,
  player: RoomPlayer,
  handlers: RoomRealtimeHandlers,
): Promise<RealtimeChannel> {
  const client = configuredClient();
  await client.realtime.setAuth();

  const channel = client.channel(`room:${roomId}`, {
    config: {
      private: true,
      broadcast: { ack: true, self: false },
      presence: { key: player.id },
    },
  });

  channel
    .on('broadcast', { event: 'room_changed' }, ({ payload }) => {
      handlers.onChanged(payload as {
        event_id?: string;
        type?: string;
        version?: number;
        board_size?: number;
        player_id?: string;
      });
    })
    .on('presence', { event: 'sync' }, () => {
      const state = channel.presenceState<{ player_id: string; display_name: string }>();
      const online = Object.values(state)
        .flat()
        .filter((presence, index, all) =>
          all.findIndex((candidate) => candidate.player_id === presence.player_id) === index,
        );
      handlers.onPresence(online);
    })
    .subscribe(async (status) => {
      if (status === 'SUBSCRIBED') {
        try {
          await channel.track({ player_id: player.id, display_name: player.display_name });
          await setConnection(roomId, true);
          handlers.onConnection('connected');
          handlers.onChanged({ type: 'subscribed' });
        } catch {
          handlers.onConnection('reconnecting');
        }
      } else if (status === 'TIMED_OUT' || status === 'CHANNEL_ERROR') {
        handlers.onConnection('reconnecting');
      } else if (status === 'CLOSED') {
        handlers.onConnection('offline');
      } else {
        handlers.onConnection('connecting');
      }
    }, 30_000);

  return channel;
}

export async function unsubscribeFromRoom(channel: RealtimeChannel | null, roomId?: string): Promise<void> {
  if (!channel || !supabase) return;
  await channel.untrack().catch(() => undefined);
  if (roomId) await setConnection(roomId, false).catch(() => undefined);
  await supabase.removeChannel(channel);
}
