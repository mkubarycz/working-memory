import { renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { BrowserWindow } from 'electron';

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowState extends WindowBounds {
  maximized?: boolean;
}

export interface DisplayArea {
  workArea: WindowBounds;
  primary?: boolean;
}

export interface WindowBoundsOptions {
  defaultWidth: number;
  defaultHeight: number;
  minWidth: number;
  minHeight: number;
}

const MIN_VISIBLE_EDGE = 64;
let temporaryFileSequence = 0;

function temporaryPath(filePath: string): string {
  temporaryFileSequence += 1;
  return `${filePath}.${process.pid}.${temporaryFileSequence}.tmp`;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function parseWindowBounds(value: unknown): WindowState | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<WindowState>;
  if (![candidate.x, candidate.y, candidate.width, candidate.height].every(isFiniteNumber)) return null;
  if (candidate.width! <= 0 || candidate.height! <= 0) return null;
  if (candidate.maximized !== undefined && typeof candidate.maximized !== 'boolean') return null;
  return {
    x: Math.round(candidate.x!),
    y: Math.round(candidate.y!),
    width: Math.round(candidate.width!),
    height: Math.round(candidate.height!),
    ...(candidate.maximized === undefined ? {} : { maximized: candidate.maximized }),
  };
}

function overlapArea(bounds: WindowBounds, display: DisplayArea): number {
  const area = display.workArea;
  const overlapWidth = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
  const overlapHeight = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y);
  return Math.max(0, overlapWidth) * Math.max(0, overlapHeight);
}

function titleBarReachable(bounds: WindowBounds, displays: DisplayArea[]): boolean {
  return displays.some(({ workArea: area }) =>
    bounds.y >= area.y && bounds.y + MIN_VISIBLE_EDGE <= area.y + area.height
    && Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x) >= MIN_VISIBLE_EDGE);
}

function coveredByDisplays(bounds: WindowBounds, displays: DisplayArea[]): boolean {
  let uncovered = [bounds];
  for (const { workArea: area } of displays) {
    uncovered = uncovered.flatMap(rect => {
      const left = Math.max(rect.x, area.x), top = Math.max(rect.y, area.y);
      const right = Math.min(rect.x + rect.width, area.x + area.width);
      const bottom = Math.min(rect.y + rect.height, area.y + area.height);
      if (left >= right || top >= bottom) return [rect];
      return [
        { x: rect.x, y: rect.y, width: rect.width, height: top - rect.y },
        { x: rect.x, y: bottom, width: rect.width, height: rect.y + rect.height - bottom },
        { x: rect.x, y: top, width: left - rect.x, height: bottom - top },
        { x: right, y: top, width: rect.x + rect.width - right, height: bottom - top },
      ].filter(piece => piece.width > 0 && piece.height > 0);
    });
  }
  return uncovered.length === 0;
}

function fitWithinDisplay(bounds: WindowBounds, area: WindowBounds, options: WindowBoundsOptions): WindowBounds {
  const width = Math.min(Math.max(bounds.width, options.minWidth), area.width);
  const height = Math.min(Math.max(bounds.height, options.minHeight), area.height);
  return {
    x: Math.min(Math.max(bounds.x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(bounds.y, area.y), area.y + area.height - height),
    width,
    height,
  };
}

export function resolveWindowBounds(
  saved: WindowBounds | null,
  displays: DisplayArea[],
  options: WindowBoundsOptions,
): WindowBounds | null {
  if (displays.length === 0) return saved;
  if (saved) {
    const display = displays.reduce((best, candidate) =>
      overlapArea(saved, candidate) > overlapArea(saved, best) ? candidate : best);
    const bounds = {
      x: saved.x, y: saved.y,
      width: Math.max(saved.width, options.minWidth),
      height: Math.max(saved.height, options.minHeight),
    };
    const area = display.workArea;
    if (titleBarReachable(bounds, displays)
      && (coveredByDisplays(bounds, displays)
        || (bounds.width <= area.width && bounds.height <= area.height
          && overlapArea(bounds, display) >= bounds.width * bounds.height / 2))) return bounds;
    if (overlapArea(bounds, display) > 0) return fitWithinDisplay(bounds, area, options);
    const primary = (displays.find(candidate => candidate.primary) ?? displays[0]).workArea;
    const fitted = fitWithinDisplay(bounds, primary, options);
    return {
      ...fitted,
      x: Math.round(primary.x + (primary.width - fitted.width) / 2),
      y: Math.round(primary.y + (primary.height - fitted.height) / 2),
    };
  }

  const area = (displays.find((display) => display.primary) ?? displays[0]).workArea;
  const width = Math.min(Math.max(options.defaultWidth, options.minWidth), area.width);
  const height = Math.min(Math.max(options.defaultHeight, options.minHeight), area.height);
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height,
  };
}

export async function readWindowBounds(filePath: string): Promise<WindowState | null> {
  try {
    const state = parseWindowBounds(JSON.parse(await readFile(filePath, 'utf8')));
    if (!state) console.warn('Unable to read desktop window state: invalid saved bounds.');
    return state;
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
      console.warn('Unable to read desktop window state:', error);
    }
    return null;
  }
}

export function writeWindowBoundsSync(filePath: string, bounds: WindowState): void {
  const pendingPath = temporaryPath(filePath);
  writeFileSync(pendingPath, `${JSON.stringify(bounds)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(pendingPath, filePath);
}

export function trackWindowState(window: BrowserWindow, filePath: string): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const saveImmediately = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (window.isDestroyed()) return;
    try {
      // Synchronous atomic replacement keeps an older debounced save from overtaking quit.
      writeWindowBoundsSync(filePath, { ...window.getNormalBounds(), maximized: window.isMaximized() });
    } catch (error) {
      console.warn('Unable to save desktop window state:', error);
    }
  };
  const scheduleSave = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(saveImmediately, 250);
  };
  window.on('move', scheduleSave);
  window.on('resize', scheduleSave);
  window.on('maximize', scheduleSave);
  window.on('unmaximize', scheduleSave);
  window.on('close', saveImmediately);
  window.on('closed', () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  });
  return saveImmediately;
}