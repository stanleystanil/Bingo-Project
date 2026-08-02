export type WinRule = 'all' | 'rc' | 'rows';
export type RoomStatus = 'lobby' | 'active' | 'finished' | 'closed';
export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'offline';

export interface CompletedLine {
  type: 'row' | 'col' | 'diag';
  index: number;
}

export interface Room {
  id: string;
  room_code: string;
  host_player_id: string | null;
  max_players: number;
  status: RoomStatus;
  current_turn_player_id: string | null;
  winner_player_id: string | null;
  board_size: number;
  win_rule: WinRule;
  has_password: boolean;
  created_at: string;
  updated_at: string;
}

export interface RoomPlayer {
  id: string;
  room_id: string;
  user_id: string;
  display_name: string;
  is_host: boolean;
  is_ready: boolean;
  is_connected: boolean;
  board: number[];
  selected_numbers: number[];
  joined_at: string;
  last_seen_at: string;
}

export interface RoomPlayerSummary {
  id: string;
  room_id: string;
  user_id: string;
  display_name: string;
  is_host: boolean;
  is_ready: boolean;
  is_connected: boolean;
  joined_at: string;
  last_seen_at: string;
}

export interface GameState {
  room_id: string;
  called_numbers?: number[];
  current_turn_player_id: string | null;
  winner_player_id: string | null;
  status: RoomStatus;
  version: number;
  updated_at: string;
}

export interface RoomEvent {
  id: string;
  room_id: string;
  event_type: 'joined' | 'left' | 'selected' | 'started' | 'turn' | 'completed' | 'won' | 'ended' | 'host_changed' | 'board_size_changed';
  player_id: string | null;
  display_name: string | null;
  message: string;
  move_id: string | null;
  created_at: string;
}

export interface RoomSnapshot {
  room: Room;
  players: RoomPlayerSummary[];
  gameState: GameState;
  events: RoomEvent[];
  me: RoomPlayer;
}

export interface AccessResult {
  room_code: string;
  player_id: string;
}
