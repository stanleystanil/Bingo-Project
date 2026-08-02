import type { CompletedLine, WinRule } from './types';

export const BINGO_REQUIRED_LINES = 5;

/**
 * The following board and rule functions are the extracted source of truth from
 * the original single-file game. Their shuffle, toggle, and rule behavior are
 * intentionally unchanged.
 */
export function generateGrid(size: number, random: () => number = Math.random): number[][] {
  const numbers = Array.from({ length: size * size }, (_, i) => i + 1);
  numbers.sort(() => random() - 0.5);

  const grid: number[][] = [];
  let index = 0;

  for (let r = 0; r < size; r++) {
    grid[r] = [];
    for (let c = 0; c < size; c++) {
      grid[r]![c] = numbers[index++]!;
    }
  }

  return grid;
}

export function createSelectionGrid(size: number): boolean[][] {
  return Array(size)
    .fill(null)
    .map(() => Array(size).fill(false) as boolean[]);
}

export function toggleSelection(selected: boolean[][], row: number, column: number): boolean[][] {
  selected[row]![column] = !selected[row]![column];
  return selected;
}

export function checkBingo(selected: boolean[][], size: number, rule: WinRule): CompletedLine[] {
  const newCompleted: CompletedLine[] = [];

  // rows
  for (let r = 0; r < size; r++) {
    if (selected[r]!.every((value) => value)) {
      newCompleted.push({ type: 'row', index: r });
    }
  }

  // columns
  if (rule !== 'rows') {
    for (let c = 0; c < size; c++) {
      if (selected.every((row) => row[c])) {
        newCompleted.push({ type: 'col', index: c });
      }
    }
  }

  // diagonals
  if (rule === 'all') {
    if (selected.every((row, i) => row[i])) {
      newCompleted.push({ type: 'diag', index: 0 });
    }
    if (selected.every((row, i) => row[size - i - 1])) {
      newCompleted.push({ type: 'diag', index: 1 });
    }
  }

  return newCompleted;
}

export function completedLineId(line: CompletedLine): string {
  if (line.type === 'row') return `row:${line.index}`;
  if (line.type === 'col') return `column:${line.index}`;
  return line.index === 0 ? 'diagonal:main' : 'diagonal:anti';
}

export function uniqueCompletedLines(lines: CompletedLine[]): CompletedLine[] {
  const unique = new Map<string, CompletedLine>();
  lines.forEach((line) => unique.set(completedLineId(line), line));
  return [...unique.values()];
}

export function bingoProgress(lines: CompletedLine[]): number {
  return Math.min(uniqueCompletedLines(lines).length, BINGO_REQUIRED_LINES);
}

export function hasCompletedBingo(lines: CompletedLine[]): boolean {
  return uniqueCompletedLines(lines).length >= BINGO_REQUIRED_LINES;
}

export function selectionFromNumbers(grid: number[][], selectedNumbers: number[]): boolean[][] {
  const selectedSet = new Set(selectedNumbers);
  return grid.map((row) => row.map((number) => selectedSet.has(number)));
}

export function flattenGrid(grid: number[][]): number[] {
  return grid.flat();
}

export function inflateGrid(board: number[], size: number): number[][] {
  return Array.from({ length: size }, (_, row) => board.slice(row * size, (row + 1) * size));
}

export function lineCells(line: CompletedLine, size: number): [[number, number], [number, number]] {
  if (line.type === 'row') return [[line.index, 0], [line.index, size - 1]];
  if (line.type === 'col') return [[0, line.index], [size - 1, line.index]];
  return line.index === 0
    ? [[0, 0], [size - 1, size - 1]]
    : [[0, size - 1], [size - 1, 0]];
}

export function normalizeRoomCode(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

export function validateDisplayName(value: string): string {
  const name = value.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 24) {
    throw new Error('Display name must be between 2 and 24 characters.');
  }
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._'-]*$/u.test(name)) {
    throw new Error('Display name contains unsupported characters.');
  }
  return name;
}

export function validatePassword(value: string): string | null {
  if (!value) return null;
  if (value.length < 6 || value.length > 72) {
    throw new Error('Room passwords must be 6 to 72 characters.');
  }
  return value;
}

export function validateBoard(board: number[], size: number): boolean {
  if (board.length !== size * size) return false;
  const sorted = [...board].sort((a, b) => a - b);
  return sorted.every((value, index) => value === index + 1);
}
