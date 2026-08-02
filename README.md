# Bingo Rooms

A static Vite frontend for local Bingo practice and turn-based online rooms backed by Supabase. Vercel serves the frontend; Supabase provides anonymous/registered sessions, PostgreSQL persistence, private Realtime Broadcast channels, and Presence.

## Architecture audit

The starting project was one standalone file, `bingo lama.html`, with embedded CSS and JavaScript. It had no framework, router, package manager, backend, authentication, environment variables, or tests.

- **Game flow:** `generate()` shuffles `1..size²`, renders a square board, and resets selection. `toggleCell()` toggles one Boolean cell. `checkBingo()` detects rows, optional columns, and optional diagonals. `drawLines()` renders the green result, and `updateProgress()` lights B-I-N-G-O letters.
- **Protected core:** shuffle expression, selection toggle, win-rule values (`all`, `rc`, `rows`), completed-pattern order, and B-I-N-G-O progress behavior.
- **Safe UI surface:** page layout, forms, responsive styles, player cards, activity feed, room information, board presentation, and winning-line drawing.
- **Multiplayer integration surface:** authentication, URL routing, room membership, server-authoritative turns and moves, state restoration, private Broadcast signals, and Presence.

The original file is preserved unchanged as a reference. Its core behavior is extracted into `src/bingo-core.ts`, which is used by both local practice and multiplayer board rendering. Local practice keeps the original click-to-toggle behavior. Online rooms add authoritative turns and shared called numbers while keeping each generated board private.

## Included features

- Anonymous Supabase sessions that persist in browser storage; existing registered Supabase sessions are reused.
- Create rooms for 2–12 players, board sizes 5–50, all three original win rules, and optional passwords.
- Join by room ID or `/room/:roomCode`, with useful missing/full/locked/started/error states.
- Lobby player list, host badge, private share link, live Presence count, reconnection state, host-only start, and a host-only room board-size control.
- PostgreSQL-authoritative shared called-number history, public turns/winner/pattern label, game status, and version.
- Atomic `make_move` transaction with membership, active-game, turn, range, room-wide duplicate, and private-board winner validation.
- The original B-I-N-G-O progression: one through four distinct completed lines award B, BI, BIN, and BING while play continues; five distinct lines award BINGO and end the round.
- Atomic server-side first-player selection from the ready room membership for every new round, with no host preference and no client-supplied candidate.
- Same-room next rounds: the host can change (or, after a finish, re-prepare) the 5–50 board size without changing the room ID, password hash, membership, or host.
- Private room-scoped database Broadcast events. Broadcasts only prompt clients to fetch the authoritative snapshot; untrusted payloads never become game state.
- Durable, newest-first room activity for joins, leaves, accepted calls, turn changes, completed patterns, wins, and game end without duplicate replay.
- Refresh recovery for session, membership, the caller's private board, shared calls, persisted room board size, turn, winner, activity, Presence, and Broadcast subscription.
- Responsive SVG winning-line overlay measured from the actual first/last cell centers and redrawn by `ResizeObserver`.
- Vercel SPA rewrite for direct room-route navigation and refreshes.

## Supabase setup

1. Create a Supabase project.
2. In **Authentication → Providers → Anonymous**, enable anonymous sign-ins. Registered users already signed into the same Supabase project also work because both session types use the authenticated database role.
3. Apply all migrations in timestamp order with `npx supabase db push`:

   - `supabase/migrations/20260802000000_multiplayer_rooms.sql` creates the original room schema, constraints, indexes, RLS, RPCs, private Realtime policies, and password helpers.
   - `supabase/migrations/20260802010000_private_player_boards_and_room_board_size.sql` adds owner-scoped selections, safe snapshot/RPC responses, per-player move uniqueness, private-board initialization, and host-only same-room board-size resets.
   - `supabase/migrations/20260802020000_restore_bingo_progress_and_random_starts.sql` restores the five-distinct-line B-I-N-G-O threshold and makes each round's first-player selection random, server-side, persisted, and atomic.
   - `supabase/migrations/20260803000000_shared_called_numbers.sql` restores one room-wide called-number history, synchronizes every board through the existing private Realtime channel, and evaluates every private board after each call.

   The later migrations are deliberately additive because earlier migrations may already exist in production. Do not edit an applied migration in place.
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

- `rooms`: public room metadata plus a private bcrypt password hash, host, capacity, persisted board size/rules, current turn, winner, and status. Winning coordinates remain server-only.
- `room_players`: one row per `(room_id, user_id)`, safe public identity/readiness fields, and owner-private board and selected-number arrays.
- `game_moves`: immutable public activity facts with unique `(room_id, player_id, selected_number)` and `(room_id, move_order)` constraints.
- `game_state`: public turn/winner/status/version plus legacy server-only selection/pattern columns retained for migration compatibility.
- `room_events`: durable, room-scoped activity entries.

Player boards and selected-number arrays are not granted for direct table reads. `get_my_private_board(room_id)` has no target-player parameter and always filters with `auth.uid()`. The authenticated snapshot RPC explicitly builds `me` from the caller's membership while the shared player list contains only safe identity, host, readiness, connection, and timestamp fields. The client never receives opponent boards, board ordering, selections, or winning coordinates.

### Shared-call and board-size flow

`make_move` locks the room and shared game state, appends one accepted number to the room-wide called-number history, and rejects that number on every later turn. It evaluates the same calls against every private board, derives stable pattern identities (`row:n`, `column:n`, `diagonal:main`, and `diagonal:anti`), and counts each identity once. One through four distinct lines advance normal turn play; only five distinct lines set the winner and finish the round. The transaction writes the public `Player A selected 5.` activity event and emits a board-free private Broadcast hint. Every client refetches the authoritative shared calls and automatically marks that number on its own private board without receiving any opponent board data.

The existing game core safely supports every integer size from 5×5 through 50×50. Each uses the unchanged `1..size²` board range and the unchanged `all`, `rc`, or `rows` winning-pattern rules; the row/column/diagonal detector is dimension-driven.

The host may call `change_room_board_size` only in `lobby` or `finished`. The transaction keeps the room row, code, password hash, host, and memberships; persists the new size; clears prior moves and winner/turn state; marks player boards pending; initializes the host's newly generated private board; and broadcasts the safe new size. Each other connected client generates its own board with the existing `generateGrid` function and submits it through owner-only `set_my_board`. An offline member does the same after refresh. Start is blocked until every private board is valid and ready. Activity history is retained, including `The host changed the board size to 5×5.`

`start_game` locks the room before validating lobby state, then PostgreSQL generates a UUID seed and selects one eligible ready player by a server-only helper. The chosen player is written to both authoritative room state records before the safe Broadcast is sent. Concurrent start requests serialize on the room lock, refresh only reads the persisted result, and each genuinely new lobby round performs a fresh selection. The deterministic seed parameter is executable only by `service_role` for integration testing; browser clients cannot choose or forge the starter.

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
npm run test:integration
npm run build
```

Unit and contract-integration tests cover original board/rule behavior across all 46 supported sizes, five-line progression and stable deduplication, every winning-line direction and size, measured endpoints, shared-call synchronization, private snapshot/grant/RPC boundaries, safe Broadcast/Presence payloads, server-only random-start and concurrency contracts, host-only board-size changes, round reset persistence, password/transaction contracts, and Vercel SPA configuration. A connected Supabase project is still required for cloud end-to-end multi-client validation.

`tests/supabase-live.integration.test.ts` also exercises two anonymous users against a real migrated Supabase stack when `SUPABASE_TEST_URL`, `SUPABASE_TEST_ANON_KEY`, and `SUPABASE_TEST_SERVICE_ROLE_KEY` are present in the test process. The service-role value is test/server input only; never put it in `.env`, Vercel, or a `VITE_` variable. It verifies cross-player read denial, safe summaries, shared-call synchronization, B through BING continuation, BINGO-only completion, deterministic coverage of all random-start candidates, simultaneous-start serialization, refresh stability, host/status authorization, persisted same-room size changes, private board regeneration, restart, and an actual private Broadcast payload.

## Operational limitations

- Database and Edge Function integration cannot be exercised until a Supabase project is connected and migrated.
- Room cleanup, rate limiting/CAPTCHA, monitoring, and backups are Supabase operational settings and remain manual.
- Private boards are not intentionally revealed after a win; only the winner and a public row/column/diagonal label are announced.
- A disconnected member retains a seat and must refresh once after a board-size change to prepare their new private board before the host can start.
