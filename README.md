# Bingo Rooms

A static Vite frontend for local Bingo practice and turn-based online rooms backed by Supabase. Vercel serves the frontend; Supabase provides anonymous/registered sessions, PostgreSQL persistence, private Realtime Broadcast channels, and Presence.

## Architecture audit

The starting project was one standalone file, `bingo lama.html`, with embedded CSS and JavaScript. It had no framework, router, package manager, backend, authentication, environment variables, or tests.

- **Game flow:** `generate()` shuffles `1..size²`, renders a square board, and resets selection. `toggleCell()` toggles one Boolean cell. `checkBingo()` detects rows, optional columns, and optional diagonals. `drawLines()` renders the green result, and `updateProgress()` lights B-I-N-G-O letters.
- **Protected core:** shuffle expression, selection toggle, win-rule values (`all`, `rc`, `rows`), completed-pattern order, and B-I-N-G-O progress behavior.
- **Safe UI surface:** page layout, forms, responsive styles, player cards, activity feed, room information, board presentation, and winning-line drawing.
- **Multiplayer integration surface:** authentication, URL routing, room membership, server-authoritative turns and moves, state restoration, private Broadcast signals, and Presence.

The original file is preserved unchanged as a reference. Its core behavior is extracted into `src/bingo-core.ts`, which is used by both local practice and multiplayer board rendering. Local practice keeps the original click-to-toggle behavior. Online rooms add an authoritative, turn-based number call without altering the local rules.

## Included features

- Anonymous Supabase sessions that persist in browser storage; existing registered Supabase sessions are reused.
- Create rooms for 2–12 players, board sizes 5–50, all three original win rules, and optional passwords.
- Join by room ID or `/room/:roomCode`, with useful missing/full/locked/started/error states.
- Lobby player list, host badge, private share link, live Presence count, reconnection state, and host-only start.
- PostgreSQL-authoritative selected-number history, turns, winner, winning patterns, game status, and version.
- Atomic `make_move` transaction with membership, active-game, turn, range, duplicate, and winner validation.
- Private room-scoped database Broadcast events. Broadcasts only prompt clients to fetch the authoritative snapshot; untrusted payloads never become game state.
- Durable, newest-first room activity for joins, leaves, accepted calls, turn changes, completed patterns, wins, and game end without duplicate replay.
- Refresh recovery for session, membership, board, selected numbers, turn, winner, activity, Presence, and Broadcast subscription.
- Responsive SVG winning-line overlay measured from the actual first/last cell centers and redrawn by `ResizeObserver`.
- Vercel SPA rewrite for direct room-route navigation and refreshes.

## Supabase setup

1. Create a Supabase project.
2. In **Authentication → Providers → Anonymous**, enable anonymous sign-ins. Registered users already signed into the same Supabase project also work because both session types use the authenticated database role.
3. Run `supabase/migrations/20260802000000_multiplayer_rooms.sql` with the Supabase CLI or paste it into the SQL editor. It creates the tables, constraints, indexes, RLS policies, room RPCs, private Realtime policies, and password helpers.
4. Deploy the password gateway:

   ```powershell
   npx supabase functions deploy room-access --no-verify-jwt
   npx supabase secrets set ALLOWED_ORIGINS="http://localhost:5173,https://YOUR-PROJECT.vercel.app,https://YOUR-BRANCH-PREVIEW.vercel.app"
   ```

   Supabase supplies the project URL and server credential to hosted Edge Functions. Keep `ALLOWED_ORIGINS` as an exact comma-separated allowlist. Do not copy a secret/service-role credential into Vercel or any `VITE_` variable.

5. In **Realtime settings**, keep Realtime enabled and turn off public channel access (private-only). The migration authorizes Broadcast and Presence only when the authenticated user belongs to the UUID in the `room:<uuid>` topic.
6. In **Authentication → URL Configuration**, set the Site URL to the final Production Vercel origin. Add `http://localhost:5173/**` and either exact branch Preview URLs or Supabase's documented Vercel pattern `https://*-YOUR-TEAM-SLUG.vercel.app/**` to the additional redirect URLs. Anonymous sign-in does not redirect, but this keeps later registered-user flows on approved origins.
7. For production abuse protection, enable CAPTCHA/Turnstile for anonymous sign-ins and schedule periodic cleanup of abandoned anonymous Auth users and old closed rooms.

### Database model

- `rooms`: public room metadata plus a private bcrypt password hash, host, capacity, rules, current turn, winner, and status.
- `room_players`: one row per `(room_id, user_id)`, display name, host/connection state, and that player's validated board permutation.
- `game_moves`: immutable accepted calls with unique `(room_id, selected_number)` and `(room_id, move_order)` constraints.
- `game_state`: selected-number array, current turn, winner, winning pattern, status, and optimistic version.
- `room_events`: durable, room-scoped activity entries.

Player boards are not granted for direct table reads. The authenticated snapshot RPC returns the caller's full row as `me` and excludes boards from the shared player list.

### Room password security

Passwords are posted only in the JSON body of an authenticated HTTPS call to the `room-access` Edge Function. They never appear in URLs, history, logs, Broadcast payloads, table responses, or browser storage. The Edge Function verifies the caller's JWT with `auth.getUser()` before it uses its server credential to invoke service-only SQL functions. Those functions hash with PostgreSQL `pgcrypto` bcrypt (`crypt` + `gen_salt`) and compare hashes server-side. This explicit verification is why `supabase/config.toml` sets `verify_jwt = false` for the gateway. Frontend code and the built bundle contain only the public Supabase URL/key.

### Host and disconnect behavior

A temporary disconnect keeps the durable membership and host seat so refresh/reconnection restores the game. Presence immediately marks that connection offline. The explicit **Leave** action releases the seat; if the host leaves, ownership transfers to the earliest remaining player. If the final player explicitly leaves, the room becomes `closed`. Abandoned empty rooms remain recoverable until cleaned by a scheduled maintenance job.

## Local environment

Copy `.env.example` to `.env.local` and fill only these browser-safe values:

```env
VITE_SUPABASE_URL=https://YOUR-PROJECT.supabase.co
VITE_SUPABASE_ANON_KEY=YOUR_PUBLISHABLE_OR_LEGACY_ANON_KEY
```

Then run:

```powershell
npm install
npm run dev
```

Without those values, the online buttons stay disabled and local practice remains usable.

## Vercel deployment

The repository includes `vercel.json` because this is a client-routed Vite SPA. It selects the Vite framework, runs `npm run build`, serves `dist`, and rewrites direct routes such as `/room/ABC123` to `index.html` while Vercel continues to serve existing static assets normally.

1. Import the repository in Vercel. Set **Root Directory** to this project folder (`.` when this folder is the repository root), **Framework Preset** to **Vite**, **Build Command** to `npm run build`, and **Output Directory** to `dist`. The checked-in configuration supplies the same values.
2. Under **Project Settings → Environment Variables**, add `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` to all three Vercel environments:
   - **Development:** the Supabase project used by `vercel dev` or `vercel env pull`.
   - **Preview:** preferably a non-production Supabase project; otherwise use the production public values and restrict preview access.
   - **Production:** the production Supabase URL and publishable/legacy anon key.
3. Deploy a Preview with `vercel` or a non-production branch. Deploy Production with the production branch or `vercel --prod`.
4. Add the stable Production origin and the Preview origin(s) to the Edge Function `ALLOWED_ORIGINS` secret. Add corresponding URLs to Supabase Auth as described above, then redeploy the Edge Function if its secrets changed.
5. Verify both `https://YOUR-PROJECT.vercel.app/room/ABC123` and a Preview room URL by navigating directly and refreshing.

All `VITE_` values are compiled into the public browser bundle. Only the Supabase project URL and publishable/legacy anon key belong in Vercel; never add a Supabase secret/service-role key.

## Validation

```powershell
npm run lint
npm run typecheck
npm test
npm run build
```

Unit tests cover original board/rule behavior, every winning-line direction, simultaneous patterns, measured endpoints, resizing, board/input validation, RLS/password/transaction contracts, trusted Broadcast use, and Vercel SPA configuration. A live Supabase project is still required for end-to-end multi-client validation.

## Operational limitations

- Database and Edge Function integration cannot be exercised until a Supabase project is connected and migrated.
- Room cleanup, rate limiting/CAPTCHA, monitoring, and backups are Supabase operational settings and remain manual.
- The first player to win in stable join order is authoritative if one call completes lines for multiple boards simultaneously.
- A game is intentionally single-round. Creating a new room starts a new round.
