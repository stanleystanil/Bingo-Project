import { describe, expect, it } from 'vitest';
import {
  BINGO_REQUIRED_LINES,
  bingoProgress,
  checkBingo,
  completedLineId,
  createSelectionGrid,
  flattenGrid,
  generateGrid,
  hasCompletedBingo,
  inflateGrid,
  lineCells,
  normalizeRoomCode,
  selectionFromNumbers,
  toggleSelection,
  uniqueCompletedLines,
  validateBoard,
  validateDisplayName,
  validatePassword,
} from '../src/bingo-core';

describe('preserved Bingo behavior', () => {
  it('generates each number exactly once using the configured board size', () => {
    const grid = generateGrid(5, () => 0.25);
    expect(grid).toHaveLength(5);
    expect(grid.every((row) => row.length === 5)).toBe(true);
    expect(flattenGrid(grid).sort((a, b) => a - b)).toEqual(Array.from({ length: 25 }, (_, index) => index + 1));
  });

  it('toggles a cell on and back off exactly like the legacy game', () => {
    const selected = createSelectionGrid(5);
    toggleSelection(selected, 2, 3);
    expect(selected[2]?.[3]).toBe(true);
    toggleSelection(selected, 2, 3);
    expect(selected[2]?.[3]).toBe(false);
  });

  it('detects all horizontal rows', () => {
    const selected = createSelectionGrid(5);
    selected[3] = Array(5).fill(true) as boolean[];
    expect(checkBingo(selected, 5, 'all')).toEqual([{ type: 'row', index: 3 }]);
  });

  it('detects all vertical columns when allowed', () => {
    const selected = createSelectionGrid(5);
    selected.forEach((row) => { row[1] = true; });
    expect(checkBingo(selected, 5, 'rc')).toEqual([{ type: 'col', index: 1 }]);
    expect(checkBingo(selected, 5, 'rows')).toEqual([]);
  });

  it('detects both diagonals only for the all rule', () => {
    const selected = createSelectionGrid(5);
    selected.forEach((row, index) => {
      row[index] = true;
      row[4 - index] = true;
    });
    expect(checkBingo(selected, 5, 'all')).toEqual([
      { type: 'diag', index: 0 },
      { type: 'diag', index: 1 },
    ]);
    expect(checkBingo(selected, 5, 'rc')).toEqual([]);
  });

  it('returns every simultaneously completed pattern in legacy order', () => {
    const selected = Array.from({ length: 5 }, () => Array(5).fill(true) as boolean[]);
    const lines = checkBingo(selected, 5, 'all');
    expect(lines).toHaveLength(12);
    expect(lines.slice(0, 5)).toEqual(Array.from({ length: 5 }, (_, index) => ({ type: 'row', index })));
    expect(lines.slice(5, 10)).toEqual(Array.from({ length: 5 }, (_, index) => ({ type: 'col', index })));
  });

  it('maps authoritative called numbers onto the existing board rules', () => {
    const grid = inflateGrid(Array.from({ length: 25 }, (_, index) => index + 1), 5);
    const selected = selectionFromNumbers(grid, [1, 2, 3, 4, 5]);
    expect(checkBingo(selected, 5, 'all')).toContainEqual({ type: 'row', index: 0 });
  });

  it.each(Array.from({ length: 46 }, (_, index) => index + 5))(
    'keeps dynamic win detection valid for supported %i×%i boards',
    (size) => {
      const row = createSelectionGrid(size);
      row[size - 1] = Array(size).fill(true) as boolean[];
      expect(checkBingo(row, size, 'all')).toContainEqual({ type: 'row', index: size - 1 });

      const column = createSelectionGrid(size);
      column.forEach((cells) => { cells[size - 1] = true; });
      expect(checkBingo(column, size, 'rc')).toContainEqual({ type: 'col', index: size - 1 });

      const diagonals = createSelectionGrid(size);
      diagonals.forEach((cells, index) => {
        cells[index] = true;
        cells[size - index - 1] = true;
      });
      expect(checkBingo(diagonals, size, 'all')).toEqual(expect.arrayContaining([
        { type: 'diag', index: 0 },
        { type: 'diag', index: 1 },
      ]));
    },
  );

  it('keeps each player selection array independent', () => {
    const boardA = inflateGrid(Array.from({ length: 25 }, (_, index) => index + 1), 5);
    const boardB = inflateGrid(Array.from({ length: 25 }, (_, index) => 25 - index), 5);
    const selectedA = selectionFromNumbers(boardA, [5]);
    const selectedB = selectionFromNumbers(boardB, []);

    expect(selectedA.flat().filter(Boolean)).toHaveLength(1);
    expect(selectedB.flat().some(Boolean)).toBe(false);
  });

  it.each([
    [1, 'B'],
    [2, 'BI'],
    [3, 'BIN'],
    [4, 'BING'],
    [5, 'BINGO'],
  ])('maps %i distinct completed lines to %s progress', (lineCount, letters) => {
    const lines = Array.from({ length: lineCount }, (_, index) => ({ type: 'row' as const, index }));
    expect(bingoProgress(lines)).toBe(lineCount);
    expect('BINGO'.slice(0, bingoProgress(lines))).toBe(letters);
    expect(hasCompletedBingo(lines)).toBe(lineCount === BINGO_REQUIRED_LINES);
  });

  it('does not count a completed pattern again after refresh, reconnect, or recalculation', () => {
    const repeated = [
      { type: 'row' as const, index: 0 },
      { type: 'row' as const, index: 0 },
      { type: 'col' as const, index: 2 },
      { type: 'col' as const, index: 2 },
    ];
    expect(uniqueCompletedLines(repeated)).toEqual([
      { type: 'row', index: 0 },
      { type: 'col', index: 2 },
    ]);
    expect(bingoProgress(repeated)).toBe(2);

    const restored = JSON.parse(JSON.stringify(repeated)) as typeof repeated;
    expect(bingoProgress(restored)).toBe(2);
  });

  it('counts every distinct pattern completed by one move exactly once', () => {
    const selected = createSelectionGrid(5);
    for (let index = 0; index < 5; index += 1) {
      if (index !== 2) {
        selected[2]![index] = true;
        selected[index]![2] = true;
      }
    }
    expect(checkBingo(selected, 5, 'all')).toEqual([]);
    selected[2]![2] = true;
    expect(uniqueCompletedLines(checkBingo(selected, 5, 'all'))).toEqual([
      { type: 'row', index: 2 },
      { type: 'col', index: 2 },
    ]);
  });

  it('uses stable identifiers for rows, columns, and both diagonals', () => {
    expect(completedLineId({ type: 'row', index: 4 })).toBe('row:4');
    expect(completedLineId({ type: 'col', index: 3 })).toBe('column:3');
    expect(completedLineId({ type: 'diag', index: 0 })).toBe('diagonal:main');
    expect(completedLineId({ type: 'diag', index: 1 })).toBe('diagonal:anti');
  });

  it.each(Array.from({ length: 46 }, (_, index) => index + 5))(
    'requires five distinct lines before winning on supported board size %i',
    (size) => {
      const selected = createSelectionGrid(size);
      for (let row = 0; row < 4; row += 1) selected[row] = Array(size).fill(true) as boolean[];
      expect(bingoProgress(checkBingo(selected, size, 'all'))).toBe(4);
      expect(hasCompletedBingo(checkBingo(selected, size, 'all'))).toBe(false);

      selected[4] = Array(size).fill(true) as boolean[];
      expect(bingoProgress(checkBingo(selected, size, 'all'))).toBe(BINGO_REQUIRED_LINES);
      expect(hasCompletedBingo(checkBingo(selected, size, 'all'))).toBe(true);
    },
  );
});

describe('room input boundaries', () => {
  it('normalizes room codes without allowing password-like URL content', () => {
    expect(normalizeRoomCode(' ab-c 12! ')).toBe('ABC12');
    expect(normalizeRoomCode('abcdefghijk')).toBe('ABCDEFGH');
  });

  it('accepts safe display names and rejects invalid lengths or controls', () => {
    expect(validateDisplayName('  Stanley   K. ')).toBe('Stanley K.');
    expect(() => validateDisplayName('x')).toThrow(/2 and 24/);
    expect(() => validateDisplayName('<script>')).toThrow(/unsupported/);
  });

  it('keeps optional passwords optional and enforces secure bounds when present', () => {
    expect(validatePassword('')).toBeNull();
    expect(validatePassword('secret-room')).toBe('secret-room');
    expect(() => validatePassword('12345')).toThrow(/6 to 72/);
  });

  it('validates server-bound boards as complete permutations', () => {
    expect(validateBoard(Array.from({ length: 25 }, (_, index) => index + 1), 5)).toBe(true);
    expect(validateBoard(Array(25).fill(1) as number[], 5)).toBe(false);
  });

  it('maps every pattern to its first and final cell', () => {
    expect(lineCells({ type: 'row', index: 2 }, 5)).toEqual([[2, 0], [2, 4]]);
    expect(lineCells({ type: 'col', index: 3 }, 5)).toEqual([[0, 3], [4, 3]]);
    expect(lineCells({ type: 'diag', index: 0 }, 5)).toEqual([[0, 0], [4, 4]]);
    expect(lineCells({ type: 'diag', index: 1 }, 5)).toEqual([[0, 4], [4, 0]]);
  });
});
