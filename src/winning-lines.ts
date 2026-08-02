import { lineCells } from './bingo-core';
import type { CompletedLine } from './types';

export interface Point {
  x: number;
  y: number;
}

export interface Segment {
  start: Point;
  end: Point;
}

export interface CellBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function centerInBoard(cell: CellBox, board: CellBox): Point {
  return {
    x: cell.left + cell.width / 2 - board.left,
    y: cell.top + cell.height / 2 - board.top,
  };
}

export function calculateSegment(start: CellBox, end: CellBox, board: CellBox): Segment {
  return { start: centerInBoard(start, board), end: centerInBoard(end, board) };
}

export class WinningLineOverlay {
  readonly #board: HTMLElement;
  readonly #svg: SVGSVGElement;
  #lines: CompletedLine[] = [];
  #size = 5;
  readonly #observer: ResizeObserver;

  constructor(board: HTMLElement, svg: SVGSVGElement) {
    this.#board = board;
    this.#svg = svg;
    this.#observer = new ResizeObserver(() => this.draw());
    this.#observer.observe(board);
  }

  set(lines: CompletedLine[], size: number): void {
    this.#lines = lines;
    this.#size = size;
    this.draw();
  }

  draw(): void {
    this.#svg.replaceChildren();
    const boardRect = this.#board.getBoundingClientRect();
    this.#svg.setAttribute('viewBox', `0 0 ${boardRect.width} ${boardRect.height}`);

    for (const completedLine of this.#lines) {
      const [startPosition, endPosition] = lineCells(completedLine, this.#size);
      const startCell = this.#cell(...startPosition);
      const endCell = this.#cell(...endPosition);
      if (!startCell || !endCell) continue;

      const segment = calculateSegment(
        startCell.getBoundingClientRect(),
        endCell.getBoundingClientRect(),
        boardRect,
      );
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('x1', String(segment.start.x));
      line.setAttribute('y1', String(segment.start.y));
      line.setAttribute('x2', String(segment.end.x));
      line.setAttribute('y2', String(segment.end.y));
      line.setAttribute('class', 'winning-stroke');
      this.#svg.append(line);
    }
  }

  disconnect(): void {
    this.#observer.disconnect();
  }

  #cell(row: number, column: number): HTMLElement | null {
    return this.#board.querySelector<HTMLElement>(`.cell[data-r="${row}"][data-c="${column}"]`);
  }
}
