import { describe, expect, it } from 'vitest';
import { extractRoomAccessErrorMessage } from '../src/supabase';

describe('room access error handling', () => {
  it('extracts an error message from an HTTP response context', async () => {
    const context = new Response(JSON.stringify({ error: 'Room already exists.' }), {
      headers: { 'Content-Type': 'application/json' },
      status: 409,
    });

    await expect(extractRoomAccessErrorMessage({ context })).resolves.toBe('Room already exists.');
  });

  it('does not call json on a fetch error context', async () => {
    const context = new TypeError('Failed to fetch');

    await expect(extractRoomAccessErrorMessage({ context })).resolves.toBeNull();
  });

  it('supports an already-parsed error context', async () => {
    await expect(
      extractRoomAccessErrorMessage({ context: { error: 'Origin is not allowed.' } }),
    ).resolves.toBe('Origin is not allowed.');
  });
});
