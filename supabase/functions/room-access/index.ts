import { createClient } from '@supabase/supabase-js';

const url = Deno.env.get('SUPABASE_URL') ?? '';
const publishableKey = Deno.env.get('SUPABASE_PUBLISHABLE_KEY') ??
  Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const serviceRoleKey = Deno.env.get('SUPABASE_SECRET_KEY') ??
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const configuredOrigins =
  (Deno.env.get('ALLOWED_ORIGINS') ?? 'http://localhost:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

function corsHeaders(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers':
      'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  };
}

function json(origin: string, body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: corsHeaders(origin) });
}

Deno.serve(async (request) => {
  const origin = request.headers.get('origin') ?? '';
  const allowedOrigin = configuredOrigins.includes(origin) ? origin : '';
  if (!allowedOrigin) {
    return json('null', { error: 'Origin is not allowed.' }, 403);
  }
  if (request.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders(allowedOrigin) });
  }
  if (request.method !== 'POST') {
    return json(allowedOrigin, { error: 'Method not allowed.' }, 405);
  }
  if (!url || !publishableKey || !serviceRoleKey) {
    return json(
      allowedOrigin,
      { error: 'Room service is not configured.' },
      500,
    );
  }

  const authorization = request.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) {
    return json(allowedOrigin, {
      error: 'A signed-in Supabase session is required.',
    }, 401);
  }

  const caller = createClient(url, publishableKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: userData, error: userError } = await caller.auth.getUser();
  if (userError || !userData.user) {
    return json(
      allowedOrigin,
      { error: 'Session is invalid or expired.' },
      401,
    );
  }

  let input: Record<string, unknown>;
  try {
    input = (await request.json()) as Record<string, unknown>;
  } catch {
    return json(allowedOrigin, { error: 'Invalid JSON request.' }, 400);
  }

  const admin = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const action = input.action;
  const functionName = action === 'create'
    ? 'create_room_secure'
    : action === 'join'
    ? 'join_room_secure'
    : action === 'inspect'
    ? 'inspect_room_secure'
    : null;
  if (!functionName) {
    return json(allowedOrigin, { error: 'Unknown room action.' }, 400);
  }

  const params = action === 'create'
    ? {
      p_user_id: userData.user.id,
      p_room_code: input.roomCode,
      p_password: input.password || null,
      p_display_name: input.displayName,
      p_max_players: input.maxPlayers,
      p_board_size: input.boardSize,
      p_win_rule: input.winRule,
      p_board: input.board,
    }
    : action === 'join'
    ? {
      p_user_id: userData.user.id,
      p_room_code: input.roomCode,
      p_password: input.password || null,
      p_display_name: input.displayName,
      p_board: input.board,
    }
    : { p_room_code: input.roomCode };

  const { data, error } = await admin.rpc(functionName, params);
  if (error) {
    const safeMessage = error.message
      .replace(/password/gi, 'credentials')
      .replace(/DETAIL:.*$/s, '')
      .trim();
    return json(
      allowedOrigin,
      { error: safeMessage || 'Room request failed.' },
      400,
    );
  }
  return json(allowedOrigin, data);
});
