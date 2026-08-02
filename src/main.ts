import './styles.css';
import type { RealtimeChannel } from '@supabase/supabase-js';
import {
  checkBingo,
  bingoProgress,
  createSelectionGrid,
  flattenGrid,
  generateGrid,
  inflateGrid,
  normalizeRoomCode,
  selectionFromNumbers,
  toggleSelection,
  uniqueCompletedLines,
  validateBoard,
  validateDisplayName,
  validatePassword,
} from './bingo-core';
import {
  changeRoomBoardSize,
  createRoom,
  inspectRoom,
  isSupabaseConfigured,
  joinRoom,
  leaveRoom,
  loadRoom,
  makeMove,
  setMyBoard,
  startGame,
  subscribeToRoom,
  unsubscribeFromRoom,
} from './supabase';
import type { CompletedLine, ConnectionState, RoomSnapshot, WinRule } from './types';
import { WinningLineOverlay } from './winning-lines';

const app = document.querySelector<HTMLDivElement>('#app');
if (!app) throw new Error('App container is missing.');

let roomChannel: RealtimeChannel | null = null;
let roomSnapshot: RoomSnapshot | null = null;
let onlinePlayerIds = new Set<string>();
let connectionState: ConnectionState = navigator.onLine ? 'connecting' : 'offline';
let overlay: WinningLineOverlay | null = null;
let refreshTimer: number | undefined;
let lastRoomCode: string | undefined;
let refreshSequence = 0;
let routeQueue: Promise<void> = Promise.resolve();
let boardInitialization: { key: string; promise: Promise<void> } | null = null;

let localSize = 5;
let localRule: WinRule = 'all';
let localGrid = generateGrid(localSize);
let localSelected = createSelectionGrid(localSize);
let localCompleted: CompletedLine[] = [];

function escapeHtml(value: unknown): string {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function randomRoomCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('');
}

function getMessage(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/^.*?: /, '');
  return 'Something went wrong. Please try again.';
}

function shell(content: string): string {
  return `
    <div class="ambient ambient-one"></div>
    <div class="ambient ambient-two"></div>
    <header class="site-header">
      <button class="brand" data-nav="/" aria-label="Bingo Rooms home">
        <span class="brand-mark" aria-hidden="true">B</span>
        <span>Bingo Rooms</span>
      </button>
      <button class="text-button" data-nav="/local">Local practice</button>
    </header>
    <main>${content}</main>
    <div id="toast-region" class="toast-region" aria-live="polite"></div>
  `;
}

function bindNavigation(): void {
  app!.querySelectorAll<HTMLElement>('[data-nav]').forEach((element) => {
    element.addEventListener('click', () => void navigate(element.dataset.nav ?? '/'));
  });
}

async function navigate(path: string): Promise<void> {
  if (location.pathname !== path) history.pushState({}, '', path);
  await queueRoute();
}

function queueRoute(): Promise<void> {
  routeQueue = routeQueue.then(route, route);
  return routeQueue;
}

function toast(message: string, kind: 'success' | 'error' = 'success'): void {
  const region = document.querySelector<HTMLDivElement>('#toast-region');
  if (!region) return;
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.textContent = message;
  region.append(node);
  window.setTimeout(() => node.remove(), 3500);
}

function setFormState(form: HTMLFormElement, busy: boolean, error = ''): void {
  form.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>('input, button, select')
    .forEach((control) => { control.disabled = busy; });
  const alert = form.querySelector<HTMLElement>('[data-form-error]');
  if (alert) {
    alert.textContent = error;
    alert.hidden = !error;
  }
  form.setAttribute('aria-busy', String(busy));
}

async function renderHome(): Promise<void> {
  await cleanupRoom();
  app!.innerHTML = shell(`
    <section class="home-layout">
      <div class="hero-copy">
        <span class="eyebrow">Turn-based multiplayer bingo</span>
        <h1>Call the number.<br><em>Claim the line.</em></h1>
        <p>Create a private room, invite your people, and watch every turn land live. No account setup required.</p>
        <div class="hero-points" aria-label="Game features">
          <span><i></i> Live rooms</span><span><i></i> Guest friendly</span><span><i></i> Mobile ready</span>
        </div>
      </div>
      <div class="entry-card">
        ${!isSupabaseConfigured ? `
          <div class="setup-notice" role="status">
            <strong>Local mode is ready.</strong>
            Add Supabase values to <code>.env</code> to enable online rooms.
          </div>` : ''}
        <div class="entry-tabs" role="tablist" aria-label="Room actions">
          <button class="entry-tab active" role="tab" aria-selected="true" data-tab="create">Create room</button>
          <button class="entry-tab" role="tab" aria-selected="false" data-tab="join">Join room</button>
        </div>
        <div data-panel="create">${createForm()}</div>
        <div data-panel="join" hidden>${joinForm()}</div>
      </div>
    </section>
  `);
  bindNavigation();
  bindEntryTabs();
  bindCreateForm();
  bindJoinForm();
}

function createForm(): string {
  return `
    <form id="create-form" class="form-stack">
      <label>Host display name<input name="displayName" autocomplete="nickname" maxlength="24" placeholder="Your name" required></label>
      <div class="form-row">
        <label>Players<select name="maxPlayers">${Array.from({ length: 11 }, (_, index) => `<option value="${index + 2}"${index === 0 ? ' selected' : ''}>${index + 2}</option>`).join('')}</select></label>
        <label>Board size<input name="boardSize" type="number" min="5" max="50" value="5" required></label>
      </div>
      <label>Win rule<select name="winRule">
        <option value="all">Rows + columns + diagonals</option>
        <option value="rc">Rows + columns</option>
        <option value="rows">Rows only</option>
      </select></label>
      <label>Room password <span class="optional">Optional</span><input name="password" type="password" minlength="6" maxlength="72" autocomplete="new-password" placeholder="At least 6 characters"></label>
      <p class="form-error" data-form-error role="alert" hidden></p>
      <button class="primary-button" type="submit" ${!isSupabaseConfigured ? 'disabled' : ''}><span>Create room</span><span aria-hidden="true">→</span></button>
    </form>`;
}

function joinForm(roomCode = '', needsPassword = true): string {
  return `
    <form id="join-form" class="form-stack">
      <label>Room ID<input name="roomCode" value="${escapeHtml(roomCode)}" minlength="6" maxlength="8" autocomplete="off" placeholder="ABC123" required></label>
      <label>Display name<input name="displayName" autocomplete="nickname" maxlength="24" placeholder="Your name" required></label>
      <label data-password-field ${needsPassword ? '' : 'hidden'}>Room password<input name="password" type="password" maxlength="72" autocomplete="current-password" placeholder="Enter the room password"></label>
      <p class="form-error" data-form-error role="alert" hidden></p>
      <button class="primary-button" type="submit" ${!isSupabaseConfigured ? 'disabled' : ''}><span>Join room</span><span aria-hidden="true">→</span></button>
    </form>`;
}

function bindEntryTabs(): void {
  app!.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const name = tab.dataset.tab;
      app!.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((candidate) => {
        const selected = candidate === tab;
        candidate.classList.toggle('active', selected);
        candidate.setAttribute('aria-selected', String(selected));
      });
      app!.querySelectorAll<HTMLElement>('[data-panel]').forEach((panel) => { panel.hidden = panel.dataset.panel !== name; });
    });
  });
}

function bindCreateForm(): void {
  const form = document.querySelector<HTMLFormElement>('#create-form');
  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = new FormData(form);
    try {
      setFormState(form, true);
      const displayName = validateDisplayName(String(values.get('displayName') ?? ''));
      const password = validatePassword(String(values.get('password') ?? ''));
      const maxPlayers = Number(values.get('maxPlayers'));
      const boardSize = Number(values.get('boardSize'));
      const winRule = String(values.get('winRule')) as WinRule;
      if (!Number.isInteger(boardSize) || boardSize < 5 || boardSize > 50) throw new Error('Board size must be between 5 and 50.');
      const roomCode = randomRoomCode();
      await createRoom({ roomCode, displayName, password, maxPlayers, boardSize, winRule, board: flattenGrid(generateGrid(boardSize)) });
      await navigate(`/room/${roomCode}`);
    } catch (error) {
      setFormState(form, false, getMessage(error));
    }
  });
}

function bindJoinForm(): void {
  const form = document.querySelector<HTMLFormElement>('#join-form');
  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = new FormData(form);
    try {
      setFormState(form, true);
      const roomCode = normalizeRoomCode(String(values.get('roomCode') ?? ''));
      if (roomCode.length < 6) throw new Error('Enter a valid 6 to 8 character room ID.');
      const displayName = validateDisplayName(String(values.get('displayName') ?? ''));
      const preview = await inspectRoom(roomCode);
      if (!preview) throw new Error('Room not found.');
      if (preview.status === 'closed') throw new Error('This room is closed.');
      if (preview.status !== 'lobby') throw new Error('This game has already started.');
      if (preview.player_count >= preview.max_players) throw new Error('This room is full.');
      const rawPassword = String(values.get('password') ?? '');
      const password = preview.has_password ? validatePassword(rawPassword) : null;
      if (preview.has_password && !password) throw new Error('This room requires a password.');
      await joinRoom({ roomCode, displayName, password, board: flattenGrid(generateGrid(preview.board_size)) });
      await navigate(`/room/${roomCode}`);
    } catch (error) {
      setFormState(form, false, getMessage(error));
    }
  });
}

async function renderRoomEntry(roomCode: string, initialError = ''): Promise<void> {
  let needsPassword = true;
  let roomStatus = '';
  if (isSupabaseConfigured) {
    try {
      const preview = await inspectRoom(roomCode);
      if (!preview) throw new Error('Room not found.');
      needsPassword = preview.has_password;
      roomStatus = `${preview.player_count}/${preview.max_players} players · ${preview.status}`;
    } catch (error) {
      initialError ||= getMessage(error);
    }
  }
  app!.innerHTML = shell(`
    <section class="single-entry">
      <div class="entry-card compact">
        <span class="eyebrow">Room ${escapeHtml(roomCode)}</span>
        <h1>Join the room</h1>
        ${roomStatus ? `<p class="room-preview">${escapeHtml(roomStatus)}</p>` : ''}
        ${joinForm(roomCode, needsPassword)}
      </div>
    </section>
  `);
  bindNavigation();
  bindJoinForm();
  const form = document.querySelector<HTMLFormElement>('#join-form');
  if (form && initialError) setFormState(form, false, initialError);
}

async function openRoom(roomCode: string): Promise<void> {
  await cleanupRoom(false);
  app!.innerHTML = shell(`<section class="loading-screen"><span class="spinner"></span><h1>Opening room ${escapeHtml(roomCode)}</h1><p>Restoring your seat and the latest game state…</p></section>`);
  bindNavigation();
  if (!isSupabaseConfigured) {
    await renderRoomEntry(roomCode, 'Supabase is not configured yet.');
    return;
  }
  try {
    roomSnapshot = await ensurePrivateBoard(await loadRoom(roomCode));
    lastRoomCode = roomCode;
    onlinePlayerIds = new Set(roomSnapshot.players.filter((player) => player.is_connected).map((player) => player.id));
    renderRoom(roomSnapshot);
    roomChannel = await subscribeToRoom(roomSnapshot.room.id, roomSnapshot.me, {
      onChanged: () => scheduleRefresh(),
      onPresence: (players) => {
        onlinePlayerIds = new Set(players.map((player) => player.player_id));
        updatePresenceUI();
      },
      onConnection: (state) => {
        connectionState = state;
        updateConnectionUI();
      },
    });
  } catch (error) {
    await cleanupRoom(false);
    await renderRoomEntry(roomCode, getMessage(error).includes('Join this room') ? '' : getMessage(error));
  }
}

function scheduleRefresh(): void {
  window.clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => void refreshRoom(), 80);
}

async function ensurePrivateBoard(snapshot: RoomSnapshot): Promise<RoomSnapshot> {
  const size = snapshot.room.board_size;
  if (validateBoard(snapshot.me.board, size)) return snapshot;
  if (snapshot.room.status !== 'lobby') {
    throw new Error('Your private board is unavailable. Ask the host to prepare a new round.');
  }

  const key = `${snapshot.room.id}:${size}`;
  if (!boardInitialization || boardInitialization.key !== key) {
    const promise = setMyBoard(
      snapshot.room.id,
      size,
      flattenGrid(generateGrid(size)),
    );
    boardInitialization = { key, promise };
  }

  const pending = boardInitialization;
  try {
    await pending.promise;
  } finally {
    if (boardInitialization === pending) boardInitialization = null;
  }

  const refreshed = await loadRoom(snapshot.room.room_code);
  if (!validateBoard(refreshed.me.board, refreshed.room.board_size)) {
    throw new Error('Supabase did not finish preparing your private board. Please refresh.');
  }
  return refreshed;
}

async function refreshRoom(): Promise<void> {
  const roomCode = lastRoomCode;
  if (!roomCode) return;
  const requestSequence = ++refreshSequence;
  try {
    const nextSnapshot = await ensurePrivateBoard(await loadRoom(roomCode));
    if (requestSequence !== refreshSequence || lastRoomCode !== roomCode) return;
    roomSnapshot = nextSnapshot;
    renderRoom(nextSnapshot, false);
  } catch (error) {
    if (requestSequence !== refreshSequence || lastRoomCode !== roomCode) return;
    toast(getMessage(error), 'error');
  }
}

function roomStatusText(snapshot: RoomSnapshot): string {
  const current = snapshot.players.find((player) => player.id === snapshot.gameState.current_turn_player_id);
  const winner = snapshot.players.find((player) => player.id === snapshot.gameState.winner_player_id);
  if (snapshot.room.status === 'lobby') return `Waiting for ${snapshot.room.max_players - snapshot.players.length} more player${snapshot.room.max_players - snapshot.players.length === 1 ? '' : 's'}`;
  if (snapshot.room.status === 'finished') return winner ? `${winner.display_name} won the game` : 'Game finished';
  if (snapshot.room.status === 'closed') return 'Room closed';
  return current?.id === snapshot.me.id ? 'Your turn — choose a number' : `${current?.display_name ?? 'Next player'} is choosing`;
}

function renderRoom(snapshot: RoomSnapshot, bindSubscription = true): void {
  overlay?.disconnect();
  const grid = inflateGrid(snapshot.me.board, snapshot.room.board_size);
  const calledNumbers = snapshot.gameState.called_numbers ?? snapshot.me.selected_numbers;
  const selected = selectionFromNumbers(grid, calledNumbers);
  const completed = uniqueCompletedLines(checkBingo(selected, snapshot.room.board_size, snapshot.room.win_rule));
  const progress = bingoProgress(completed);
  const currentTurn = snapshot.gameState.current_turn_player_id === snapshot.me.id;
  const active = snapshot.room.status === 'active';
  const canMove = active && currentTurn;
  const canEditBoardSize = snapshot.me.is_host && snapshot.room.status !== 'active' && snapshot.room.status !== 'closed';
  const allBoardsReady = snapshot.players.every((player) => player.is_ready);
  const shareUrl = `${location.origin}/room/${snapshot.room.room_code}`;

  app!.innerHTML = shell(`
    <section class="room-page">
      <div class="room-topbar">
        <div>
          <span class="eyebrow">Room</span>
          <div class="room-code-row"><h1>${escapeHtml(snapshot.room.room_code)}</h1><button class="icon-button" data-copy-code aria-label="Copy room ID">Copy</button></div>
        </div>
        <div class="room-actions">
          ${snapshot.room.has_password ? '<span class="status-pill">Locked</span>' : '<span class="status-pill">Open</span>'}
          <button class="secondary-button" data-share-room>Share room</button>
          <button class="danger-button" data-leave-room>Leave</button>
        </div>
      </div>

      <div class="turn-banner ${currentTurn && active ? 'is-yours' : ''} ${snapshot.room.status === 'finished' ? 'is-finished' : ''}">
        <span class="turn-dot"></span>
        <strong>${escapeHtml(roomStatusText(snapshot))}</strong>
        <span class="connection" data-connection><i></i>${escapeHtml(connectionState)}</span>
      </div>

      <div class="game-layout">
        <aside class="panel players-panel">
          <div class="panel-heading"><div><span class="eyebrow">Lobby</span><h2>Players</h2></div><span class="count-badge" data-player-count>${onlinePlayerIds.size}/${snapshot.room.max_players} online</span></div>
          <div class="player-list">
            ${snapshot.players.map((player, index) => `
              <div class="player-card ${player.id === snapshot.gameState.current_turn_player_id ? 'current' : ''}" data-player-id="${player.id}">
                <span class="avatar" style="--hue:${(index * 73 + 25) % 360}">${escapeHtml(player.display_name.charAt(0).toUpperCase())}</span>
                <span class="player-name"><strong>${escapeHtml(player.display_name)}${player.id === snapshot.me.id ? ' (you)' : ''}</strong><small>${player.is_host ? 'Host' : player.id === snapshot.gameState.current_turn_player_id ? 'Choosing now' : 'Player'}</small></span>
                <span class="presence-dot ${onlinePlayerIds.has(player.id) ? 'online' : ''}" aria-label="${onlinePlayerIds.has(player.id) ? 'Online' : 'Offline'}"></span>
              </div>`).join('')}
          </div>
          <form class="room-setting" data-board-size-form>
            <div class="setting-heading">
              <label for="room-board-size">Board size</label>
              <strong>${snapshot.room.board_size}×${snapshot.room.board_size}</strong>
            </div>
            <div class="setting-controls">
              <input id="room-board-size" name="boardSize" type="number" min="5" max="50" value="${snapshot.room.board_size}" ${canEditBoardSize ? '' : 'disabled'} aria-describedby="board-size-note">
              ${snapshot.me.is_host ? `<button class="secondary-button" type="submit" ${canEditBoardSize ? '' : 'disabled'}>${snapshot.room.status === 'finished' ? 'Prepare round' : 'Apply'}</button>` : ''}
            </div>
            <small id="board-size-note">${snapshot.me.is_host
              ? snapshot.room.status === 'active'
                ? 'Locked while the round is active.'
                : 'Changing size keeps this room and prepares private boards.'
              : 'Only the host can change this room setting.'}</small>
          </form>
          ${snapshot.room.status === 'lobby' && snapshot.me.is_host ? `
            <button class="primary-button start-button" data-start-game ${snapshot.players.length !== snapshot.room.max_players || !allBoardsReady ? 'disabled' : ''}>
              Start game <span>${snapshot.players.length}/${snapshot.room.max_players}</span>
            </button>
            <p class="panel-note">${!allBoardsReady ? 'Waiting for every player to prepare their private board.' : `All ${snapshot.room.max_players} seats must be filled to start.`}</p>` : ''}
          ${snapshot.room.status === 'lobby' && !snapshot.me.is_host ? '<p class="waiting-note"><span class="pulse"></span> Waiting for the host to start</p>' : ''}
        </aside>

        <section class="board-section" aria-label="Bingo board">
          <div class="board-meta"><span>Your private ${snapshot.room.board_size} × ${snapshot.room.board_size} board</span><span>${ruleLabel(snapshot.room.win_rule)}</span></div>
          <div class="board-shell">
            <div id="board" class="board ${canMove ? 'can-move' : ''}" style="--size:${snapshot.room.board_size}" aria-label="Your Bingo board">
              ${grid.map((row, rowIndex) => row.map((number, columnIndex) => {
                const isSelected = selected[rowIndex]?.[columnIndex] ?? false;
                return `<button class="cell ${isSelected ? 'selected' : ''}" data-number="${number}" data-r="${rowIndex}" data-c="${columnIndex}" ${!canMove || isSelected ? 'disabled' : ''} aria-pressed="${isSelected}" aria-label="Number ${number}${isSelected ? ', selected' : ''}">${number}</button>`;
              }).join('')).join('')}
              <svg id="winning-lines" class="winning-lines" aria-hidden="true" preserveAspectRatio="none"></svg>
            </div>
          </div>
          <div class="progress" aria-label="Completed Bingo lines">
            ${['B', 'I', 'N', 'G', 'O'].map((letter, index) => `<span class="letter ${progress > index ? 'active' : ''}">${letter}</span>`).join('')}
          </div>
          <div class="number-history"><span>Called numbers</span><div>${calledNumbers.length ? calledNumbers.slice().reverse().map((number, index) => `<b class="${index === 0 ? 'latest' : ''}">${number}</b>`).join('') : '<em>No calls yet</em>'}</div></div>
        </section>

        <aside class="panel activity-panel">
          <div class="panel-heading"><div><span class="eyebrow">Live</span><h2>Activity</h2></div><span class="live-label"><i></i> Syncing</span></div>
          <ol class="activity-list">
            ${snapshot.events.length ? snapshot.events.map((event) => `
              <li data-event-id="${event.id}"><span class="event-icon ${event.event_type}">${eventIcon(event.event_type)}</span><div><p>${escapeHtml(event.message)}</p><time datetime="${event.created_at}">${formatTime(event.created_at)}</time></div></li>`).join('') : '<li class="empty-activity">Room activity will appear here.</li>'}
          </ol>
        </aside>
      </div>
      <input type="hidden" value="${escapeHtml(shareUrl)}" data-share-url>
    </section>
  `);
  bindNavigation();
  bindRoomActions(snapshot);
  const board = document.querySelector<HTMLElement>('#board');
  const svg = document.querySelector<SVGSVGElement>('#winning-lines');
  if (board && svg) {
    overlay = new WinningLineOverlay(board, svg);
    requestAnimationFrame(() => overlay?.set(completed, snapshot.room.board_size));
  }
  updateConnectionUI();
  updatePresenceUI();
  if (!bindSubscription) return;
}

function bindRoomActions(snapshot: RoomSnapshot): void {
  document.querySelector('[data-copy-code]')?.addEventListener('click', async () => {
    await navigator.clipboard.writeText(snapshot.room.room_code);
    toast('Room ID copied.');
  });
  document.querySelector('[data-share-room]')?.addEventListener('click', async () => {
    const url = `${location.origin}/room/${snapshot.room.room_code}`;
    if (navigator.share) await navigator.share({ title: 'Join my Bingo room', text: `Join room ${snapshot.room.room_code}`, url }).catch(() => undefined);
    else { await navigator.clipboard.writeText(url); toast('Share link copied.'); }
  });
  document.querySelector('[data-leave-room]')?.addEventListener('click', async () => {
    if (!confirm('Leave this room? Your seat will be released.')) return;
    try {
      await leaveRoom(snapshot.room.id);
      await cleanupRoom();
      await navigate('/');
    } catch (error) { toast(getMessage(error), 'error'); }
  });
  document.querySelector<HTMLButtonElement>('[data-start-game]')?.addEventListener('click', async (event) => {
    const button = event.currentTarget as HTMLButtonElement;
    button.disabled = true;
    try { await startGame(snapshot.room.id); await refreshRoom(); }
    catch (error) { button.disabled = false; toast(getMessage(error), 'error'); }
  });
  document.querySelector<HTMLFormElement>('[data-board-size-form]')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!snapshot.me.is_host) return;
    const form = event.currentTarget as HTMLFormElement;
    const input = form.elements.namedItem('boardSize') as HTMLInputElement | null;
    const boardSize = Number(input?.value);
    if (!Number.isInteger(boardSize) || boardSize < 5 || boardSize > 50) {
      toast('Board size must be between 5 and 50.', 'error');
      return;
    }
    if (snapshot.room.status === 'active') {
      toast('The board size cannot change during an active round.', 'error');
      return;
    }
    if (snapshot.room.status === 'lobby' && boardSize === snapshot.room.board_size) {
      toast('The room already uses that board size.', 'error');
      return;
    }
    if (snapshot.room.status === 'finished' && !confirm(
      `Prepare a new ${boardSize}×${boardSize} round? The completed round's selections and winner will be reset.`,
    )) return;

    setFormState(form, true);
    try {
      await changeRoomBoardSize(
        snapshot.room.id,
        boardSize,
        flattenGrid(generateGrid(boardSize)),
      );
      await refreshRoom();
      toast(`Board size changed to ${boardSize}×${boardSize}.`);
    } catch (error) {
      setFormState(form, false);
      toast(getMessage(error), 'error');
      scheduleRefresh();
    }
  });
  document.querySelectorAll<HTMLButtonElement>('.cell[data-number]:not(:disabled)').forEach((cell) => {
    cell.addEventListener('click', async () => {
      const number = Number(cell.dataset.number);
      cell.disabled = true;
      try { await makeMove(snapshot.room.id, number); await refreshRoom(); }
      catch (error) { cell.disabled = false; toast(getMessage(error), 'error'); scheduleRefresh(); }
    });
  });
}

function updatePresenceUI(): void {
  if (!roomSnapshot) return;
  document.querySelectorAll<HTMLElement>('[data-player-id]').forEach((card) => {
    const dot = card.querySelector<HTMLElement>('.presence-dot');
    const online = onlinePlayerIds.has(card.dataset.playerId ?? '');
    dot?.classList.toggle('online', online);
    dot?.setAttribute('aria-label', online ? 'Online' : 'Offline');
  });
  const count = document.querySelector<HTMLElement>('[data-player-count]');
  if (count) count.textContent = `${onlinePlayerIds.size}/${roomSnapshot.room.max_players} online`;
}

function updateConnectionUI(): void {
  const node = document.querySelector<HTMLElement>('[data-connection]');
  if (!node) return;
  node.className = `connection ${connectionState}`;
  node.innerHTML = `<i></i>${escapeHtml(connectionState)}`;
}

function ruleLabel(rule: WinRule): string {
  if (rule === 'all') return 'Rows, columns & diagonals';
  if (rule === 'rc') return 'Rows & columns';
  return 'Rows only';
}

function eventIcon(type: string): string {
  if (type === 'selected') return '#';
  if (type === 'won') return '★';
  if (type === 'left') return '−';
  if (type === 'started') return '▶';
  if (type === 'board_size_changed') return '↔';
  return '+';
}

function formatTime(value: string): string {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(value));
}

async function renderLocal(): Promise<void> {
  await cleanupRoom();
  app!.innerHTML = shell(`
    <section class="local-page">
      <div class="local-heading"><div><span class="eyebrow">Original game</span><h1>Local practice</h1><p>The original shuffle, cell toggle, and win rules—now in the refreshed board.</p></div>
        <div class="local-controls">
          <label>Size<input id="local-size" type="number" min="5" max="50" value="${localSize}"></label>
          <label>Win rule<select id="local-rule"><option value="all" ${localRule === 'all' ? 'selected' : ''}>Rows + columns + diagonals</option><option value="rc" ${localRule === 'rc' ? 'selected' : ''}>Rows + columns</option><option value="rows" ${localRule === 'rows' ? 'selected' : ''}>Rows only</option></select></label>
          <button class="primary-button" data-generate-local>Generate</button>
        </div>
      </div>
      <section class="board-section local-board-section">
        <div class="board-shell"><div id="board" class="board can-move" style="--size:${localSize}">
          ${localGrid.map((row, r) => row.map((number, c) => `<button class="cell ${localSelected[r]?.[c] ? 'selected' : ''}" data-r="${r}" data-c="${c}" aria-pressed="${localSelected[r]?.[c]}">${number}</button>`).join('')).join('')}
          <svg id="winning-lines" class="winning-lines" aria-hidden="true" preserveAspectRatio="none"></svg>
        </div></div>
        <div class="progress">${['B', 'I', 'N', 'G', 'O'].map((letter, index) => `<span class="letter ${localCompleted.length > index ? 'active' : ''}">${letter}</span>`).join('')}</div>
      </section>
    </section>
  `);
  bindNavigation();
  bindLocalActions();
  drawLocalLines();
}

function bindLocalActions(): void {
  document.querySelector('[data-generate-local]')?.addEventListener('click', () => {
    localSize = Number((document.querySelector<HTMLInputElement>('#local-size'))?.value ?? 5);
    localRule = (document.querySelector<HTMLSelectElement>('#local-rule')?.value ?? 'all') as WinRule;
    localGrid = generateGrid(localSize);
    localSelected = createSelectionGrid(localSize);
    localCompleted = [];
    void renderLocal();
  });
  document.querySelectorAll<HTMLButtonElement>('.cell').forEach((cell) => {
    cell.addEventListener('click', () => {
      const row = Number(cell.dataset.r);
      const column = Number(cell.dataset.c);
      toggleSelection(localSelected, row, column);
      localCompleted = checkBingo(localSelected, localSize, localRule);
      cell.classList.toggle('selected', localSelected[row]?.[column]);
      cell.setAttribute('aria-pressed', String(localSelected[row]?.[column]));
      document.querySelectorAll('.letter').forEach((letter, index) => letter.classList.toggle('active', localCompleted.length > index));
      overlay?.set(localCompleted, localSize);
    });
  });
}

function drawLocalLines(): void {
  overlay?.disconnect();
  const board = document.querySelector<HTMLElement>('#board');
  const svg = document.querySelector<SVGSVGElement>('#winning-lines');
  if (!board || !svg) return;
  overlay = new WinningLineOverlay(board, svg);
  requestAnimationFrame(() => overlay?.set(localCompleted, localSize));
}

async function cleanupRoom(clearCode = true): Promise<void> {
  window.clearTimeout(refreshTimer);
  refreshSequence += 1;
  overlay?.disconnect();
  overlay = null;
  const oldRoomId = roomSnapshot?.room.id;
  const channel = roomChannel;
  roomChannel = null;
  roomSnapshot = null;
  boardInitialization = null;
  if (clearCode) lastRoomCode = undefined;
  await unsubscribeFromRoom(channel, oldRoomId).catch(() => undefined);
}

async function route(): Promise<void> {
  const roomMatch = location.pathname.match(/^\/room\/([A-Za-z0-9]{1,8})\/?$/);
  if (roomMatch?.[1]) {
    await openRoom(normalizeRoomCode(roomMatch[1]));
  } else if (location.pathname === '/local') {
    await renderLocal();
  } else {
    await renderHome();
  }
}

window.addEventListener('popstate', () => void queueRoute());
window.addEventListener('online', () => { connectionState = 'reconnecting'; updateConnectionUI(); scheduleRefresh(); });
window.addEventListener('offline', () => { connectionState = 'offline'; updateConnectionUI(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && lastRoomCode) scheduleRefresh();
});

void queueRoute();
