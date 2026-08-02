import { describe, expect, it } from 'vitest';
import { calculateSegment, centerInBoard, type CellBox } from '../src/winning-lines';
import { lineCells } from '../src/bingo-core';

const board: CellBox = { left: 100, top: 50, width: 500, height: 500 };

describe('responsive winning-line geometry', () => {
  it('starts and ends at exact cell centers, including board offset', () => {
    const start = { left: 112, top: 62, width: 88, height: 88 };
    const end = { left: 500, top: 450, width: 88, height: 88 };
    expect(calculateSegment(start, end, board)).toEqual({
      start: { x: 56, y: 56 },
      end: { x: 444, y: 444 },
    });
  });

  it.each([
    ['horizontal', { left: 112, top: 256, width: 88, height: 88 }, { left: 500, top: 256, width: 88, height: 88 }],
    ['vertical', { left: 306, top: 62, width: 88, height: 88 }, { left: 306, top: 450, width: 88, height: 88 }],
    ['falling diagonal', { left: 112, top: 62, width: 88, height: 88 }, { left: 500, top: 450, width: 88, height: 88 }],
    ['rising diagonal', { left: 500, top: 62, width: 88, height: 88 }, { left: 112, top: 450, width: 88, height: 88 }],
  ])('keeps %s endpoints inside the board', (_direction, first, last) => {
    const segment = calculateSegment(first, last, board);
    for (const point of [segment.start, segment.end]) {
      expect(point.x).toBeGreaterThanOrEqual(0);
      expect(point.x).toBeLessThanOrEqual(board.width);
      expect(point.y).toBeGreaterThanOrEqual(0);
      expect(point.y).toBeLessThanOrEqual(board.height);
    }
  });

  it('accounts for board padding, gaps, and cell borders through measured rectangles', () => {
    expect(centerInBoard({ left: 121, top: 71, width: 76, height: 76 }, board)).toEqual({ x: 59, y: 59 });
  });

  it('scales the same diagonal proportionally after resizing', () => {
    const original = calculateSegment(
      { left: 112, top: 62, width: 88, height: 88 },
      { left: 500, top: 450, width: 88, height: 88 },
      board,
    );
    const smallBoard = { left: 20, top: 20, width: 250, height: 250 };
    const resized = calculateSegment(
      { left: 26, top: 26, width: 44, height: 44 },
      { left: 220, top: 220, width: 44, height: 44 },
      smallBoard,
    );
    expect(resized.start.x).toBeCloseTo(original.start.x / 2);
    expect(resized.start.y).toBeCloseTo(original.start.y / 2);
    expect(resized.end.x).toBeCloseTo(original.end.x / 2);
    expect(resized.end.y).toBeCloseTo(original.end.y / 2);
  });

  it.each(Array.from({ length: 46 }, (_, index) => index + 5))(
    'keeps every winning-line direction aligned and inside a %i×%i board',
    (size) => {
      const cellSize = board.width / size;
      const boxFor = ([row, column]: [number, number]): CellBox => ({
        left: board.left + column * cellSize,
        top: board.top + row * cellSize,
        width: cellSize,
        height: cellSize,
      });
      for (const line of [
        { type: 'row' as const, index: size - 1 },
        { type: 'col' as const, index: size - 1 },
        { type: 'diag' as const, index: 0 },
        { type: 'diag' as const, index: 1 },
      ]) {
        const [first, last] = lineCells(line, size);
        const segment = calculateSegment(boxFor(first), boxFor(last), board);
        for (const point of [segment.start, segment.end]) {
          expect(point.x).toBeGreaterThan(0);
          expect(point.x).toBeLessThan(board.width);
          expect(point.y).toBeGreaterThan(0);
          expect(point.y).toBeLessThan(board.height);
        }
      }
    },
  );
});
