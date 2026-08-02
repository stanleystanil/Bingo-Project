import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const migration = readFileSync(resolve(root, 'supabase/migrations/20260802000000_multiplayer_rooms.sql'), 'utf8');
const privacyMigration = readFileSync(resolve(root, 'supabase/migrations/20260802010000_private_player_boards_and_room_board_size.sql'), 'utf8');
const sharedCallsMigration = readFileSync(resolve(root, 'supabase/migrations/20260803000000_shared_called_numbers.sql'), 'utf8');
const edgeFunction = readFileSync(resolve(root, 'supabase/functions/room-access/index.ts'), 'utf8');
const vercel = JSON.parse(readFileSync(resolve(root, 'vercel.json'), 'utf8')) as {
  framework: string;
  buildCommand: string;
  outputDirectory: string;
  rewrites: Array<{ source: string; destination: string }>;
};
const exampleEnv = readFileSync(resolve(root, '.env.example'), 'utf8');
const readme = readFileSync(resolve(root, 'README.md'), 'utf8');
const client = readFileSync(resolve(root, 'src/supabase.ts'), 'utf8');
const appSource = readFileSync(resolve(root, 'src/main.ts'), 'utf8');

describe('Supabase security contract', () => {
  it('enables RLS for every room-owned table', () => {
    for (const table of ['rooms', 'room_players', 'game_moves', 'game_state', 'room_events']) {
      expect(migration).toContain(`alter table public.${table} enable row level security`);
    }
  });

  it('isolates table and Realtime access by authenticated room membership', () => {
    expect(migration).toContain('auth.uid()');
    expect(migration).toContain('public.is_room_member');
    expect(migration).toContain('room_members_receive_realtime');
    expect(migration).toContain('room_members_send_realtime');
    expect(migration).toContain("extension in ('broadcast', 'presence')");
  });

  it('hashes passwords server-side and never grants password-hash reads', () => {
    expect(migration).toContain("crypt(p_password, gen_salt('bf', 10))");
    expect(migration).toContain('crypt(p_password, v_room.password_hash)');
    const authenticatedRoomGrant = migration.match(/grant select \([\s\S]*?\)\s+on public\.rooms to authenticated;/)?.[0] ?? '';
    expect(authenticatedRoomGrant).not.toContain('password_hash');
  });

  it('prevents duplicate numbers and move ordering conflicts', () => {
    expect(privacyMigration).toContain('unique (room_id, player_id, selected_number)');
    expect(privacyMigration).toContain('drop constraint game_moves_room_id_selected_number_key');
    expect(migration).toContain('unique (room_id, move_order)');
    expect(sharedCallsMigration).toContain('p_selected_number = any(v_state.selected_numbers)');
    expect(sharedCallsMigration).toContain('for update');
  });

  it('checks host, capacity, membership, status, turn, range, and duplicates in server functions', () => {
    for (const phrase of [
      'Only the host can start the game.',
      'This room is full.',
      'You are not a member of this room.',
      'The game is not active.',
      'It is not your turn.',
      'That number is outside this board.',
      'That number has already been called.',
    ]) expect(`${migration}\n${privacyMigration}\n${sharedCallsMigration}`).toContain(phrase);
  });

  it('enforces the same safe display-name alphabet on the server', () => {
    expect(migration).toContain('public.valid_display_name(p_display_name)');
    expect(migration).toContain("display_name ~ '^[[:alnum:]][[:alnum:] ._''-]*$'");
  });

  it('demotes a departing host before promoting the successor', () => {
    const demote = migration.indexOf('set is_host = false where id = v_player.id');
    const promote = migration.indexOf('set is_host = true where id = v_successor.id');
    expect(demote).toBeGreaterThan(-1);
    expect(promote).toBeGreaterThan(demote);
  });

  it('broadcasts trusted committed room changes from the database', () => {
    const migrations = `${migration}\n${privacyMigration}\n${sharedCallsMigration}`;
    expect(migrations.match(/realtime\.send/g)?.length).toBeGreaterThanOrEqual(7);
    expect(migrations).toContain("'room_changed'");
    expect(migrations).toContain("'room:' || p_room_id");
    for (const event of ["'selected'", "'turn'", "'completed'", "'won'", "'ended'"]) {
      expect(migrations).toContain(event);
    }
  });

  it('keeps the service credential in the Edge Function environment only', () => {
    expect(edgeFunction).toContain("Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')");
    expect(edgeFunction).not.toMatch(/service_role_key\s*[:=]\s*['"][A-Za-z0-9]/i);
    expect(exampleEnv).not.toMatch(/SERVICE_ROLE|SECRET_KEY/);
    expect(edgeFunction).toContain('await caller.auth.getUser()');
    expect(edgeFunction).toContain('!url || !publishableKey || !serviceRoleKey');
  });

  it('uses one private room-scoped channel and removes it during cleanup', () => {
    expect(client).toContain('client.channel(`room:${roomId}`');
    expect(client).toContain('private: true');
    expect(client).toContain('await supabase.removeChannel(channel)');
    expect(appSource).toContain('await cleanupRoom(false)');
    expect(appSource).toContain('routeQueue = routeQueue.then(route, route)');
  });
});

describe('Vercel SPA contract', () => {
  it('builds with Vite and publishes dist', () => {
    expect(vercel.framework).toBe('vite');
    expect(vercel.buildCommand).toBe('npm run build');
    expect(vercel.outputDirectory).toBe('dist');
  });

  it('routes room refreshes through index.html', () => {
    expect(vercel.rewrites).toContainEqual({ source: '/(.*)', destination: '/index.html' });
  });

  it('removes obsolete Netlify configuration and documents every Vercel environment', () => {
    expect(existsSync(resolve(root, 'netlify.toml'))).toBe(false);
    expect(existsSync(resolve(root, 'public/_redirects'))).toBe(false);
    expect(readme).not.toMatch(/Netlify/i);
    for (const environment of ['Development', 'Preview', 'Production']) {
      expect(readme).toContain(environment);
    }
  });
});
