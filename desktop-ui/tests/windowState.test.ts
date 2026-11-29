import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseWindowBounds,
  readWindowBounds,
  resolveWindowBounds,
  writeWindowBoundsSync,
} from '../src/main/windowState';

const options = { defaultWidth: 1280, defaultHeight: 820, minWidth: 900, minHeight: 600 };
const displays = [
  { workArea: { x: 0, y: 25, width: 1440, height: 875 }, primary: true },
  { workArea: { x: -1920, y: 0, width: 1920, height: 1080 } },
];

describe('desktop window state', () => {
  const directories: string[] = [];
  async function stateDirectory() {
    const directory = await mkdtemp(join(tmpdir(), 'working-memory-window-state-'));
    directories.push(directory);
    return directory;
  }
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
  });
  it('accepts finite bounds and rejects malformed persisted values', () => {
    expect(parseWindowBounds({ x: -20, y: 30, width: 1000, height: 700 }))
      .toEqual({ x: -20, y: 30, width: 1000, height: 700 });
    expect(parseWindowBounds({ x: 0, y: 0, width: '1000', height: 700 })).toBeNull();
    expect(parseWindowBounds({ x: 0, y: 0, width: Number.NaN, height: 700 })).toBeNull();
    expect(parseWindowBounds({ x: 0, y: 0, width: 1000, height: 700, maximized: 'yes' })).toBeNull();
  });

  it('preserves bounds on a current display and enforces minimum dimensions', () => {
    expect(resolveWindowBounds({ x: -1700, y: 80, width: 700, height: 400 }, displays, options))
      .toEqual({ x: -1700, y: 80, width: 900, height: 600 });
  });

  it('recovers off-screen bounds on the primary display without resetting their size', () => {
    expect(resolveWindowBounds({ x: 5000, y: 4000, width: 1000, height: 700 }, displays, options))
      .toEqual({ x: 220, y: 113, width: 1000, height: 700 });
  });

  it('preserves a visible cross-monitor placement regardless of display enumeration order', () => {
    const bounds = { x: -1000, y: 80, width: 1100, height: 700 };
    expect(resolveWindowBounds(bounds, displays, options)).toEqual(bounds);
    expect(resolveWindowBounds(bounds, [...displays].reverse(), options)).toEqual(bounds);
  });

  it('preserves a wide window spanning connected monitors, but fits it after disconnection', () => {
    const bounds = { x: -1800, y: 80, width: 2500, height: 700 };
    expect(resolveWindowBounds(bounds, displays, options)).toEqual(bounds);
    expect(resolveWindowBounds(bounds, [displays[0]], options))
      .toEqual({ x: 0, y: 80, width: 1440, height: 700 });
  });

  it('recovers an inaccessible title bar even when the window body is visible', () => {
    expect(resolveWindowBounds({ x: 100, y: -200, width: 1000, height: 700 }, displays, options))
      .toEqual({ x: 100, y: 25, width: 1000, height: 700 });
  });

  it('preserves the reported three-monitor snapshot exactly', () => {
    const bounds = { x: 0, y: 33, width: 1728, height: 982 };
    expect(resolveWindowBounds(bounds, [
      { workArea: { x: 0, y: 33, width: 1728, height: 986 }, primary: true },
      { workArea: { x: -2971, y: -1410, width: 2560, height: 1410 } },
      { workArea: { x: -411, y: -1410, width: 2560, height: 1410 } },
    ], options)).toEqual(bounds);
  });

  it('clamps oversized windows to the available work area', () => {
    expect(resolveWindowBounds({ x: 20, y: 30, width: 2000, height: 1400 }, displays, options))
      .toEqual({ x: 0, y: 25, width: 1440, height: 875 });
  });

  it('round-trips maximized state and reports corrupt files while allowing startup', async () => {
    const directory = await stateDirectory();
    const filePath = join(directory, 'window-state.json');
    const bounds = { x: 42, y: 51, width: 1100, height: 720, maximized: true };
    writeWindowBoundsSync(filePath, bounds);
    expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual(bounds);
    expect(await readWindowBounds(filePath)).toEqual(bounds);
    await writeFile(filePath, '{broken', 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await readWindowBounds(filePath)).toBeNull();
    expect(warn).toHaveBeenCalledWith('Unable to read desktop window state:', expect.any(SyntaxError));
    await writeFile(filePath, '{"x":0}', 'utf8');
    expect(await readWindowBounds(filePath)).toBeNull();
    expect(warn).toHaveBeenCalledWith('Unable to read desktop window state: invalid saved bounds.');
  });

  it('defaults a missing file quietly but reports filesystem read failures', async () => {
    const directory = await stateDirectory();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await readWindowBounds(join(directory, 'missing.json'))).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    expect(await readWindowBounds(directory)).toBeNull();
    expect(warn).toHaveBeenCalledWith('Unable to read desktop window state:', expect.any(Error));
  });

  it('supports a synchronous close-path save', async () => {
    const directory = await stateDirectory();
    const filePath = join(directory, 'window-state.json');
    const bounds = { x: 12, y: 20, width: 1200, height: 760 };
    writeWindowBoundsSync(filePath, bounds);
    expect(await readWindowBounds(filePath)).toEqual(bounds);
  });
});