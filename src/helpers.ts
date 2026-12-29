import * as fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';

// Native recursive watching is cheap on macOS and Windows; Linux uses filtered per-dir watchers.
export const supportsRecursive = process.platform === 'darwin' || process.platform === 'win32';

// Platforms where fs.watch tracks the directory inode rather than its path on disk.
export const inodeDir = process.platform === 'linux' || process.platform === 'android';

export interface EntryMeta {
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  size: bigint;
  isDir: boolean;
}

export type WatchCallback = (rel: string | null, error?: Error) => void;
export type MoveCallback = (error?: Error) => void;

export interface RecursiveWatcherLike {
  hint(rel: string, purge?: boolean): boolean;
  refreshRoot(): void;
  close(): void;
}

export interface MoveWatcherLike {
  refresh(): void;
  close(): void;
}

function closeWatcher(watcher: fs.FSWatcher | null | undefined): void {
  if (!watcher) {
    return;
  }
  watcher.unref();
  watcher.close();
}

export function isErrnoCode(err: unknown, codes: string[]): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) {
    return false;
  }
  return typeof err.code === 'string' && codes.includes(err.code);
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export function metaFromStat(stat: fs.BigIntStats): EntryMeta {
  return {
    dev: stat.dev,
    ino: stat.ino,
    mtimeNs: stat.mtimeNs,
    size: stat.size,
    isDir: stat.isDirectory(),
  };
}

// Returns compact bigint lstat metadata for p, or null if the path or an ancestor is gone.
export async function lstatMeta(p: fs.PathLike): Promise<EntryMeta | null> {
  try {
    const stat = await fsp.lstat(p, { bigint: true });
    return metaFromStat(stat);
  } catch (err) {
    if (isErrnoCode(err, ['ENOENT', 'ENOTDIR'])) {
      return null;
    }
    throw err;
  }
}

// Synchronous bigint lstat helper used inside fs.watch root-move checks.
export function lstatMetaSync(p: fs.PathLike): EntryMeta | null {
  try {
    const stat = fs.lstatSync(p, { bigint: true, throwIfNoEntry: false });
    return stat ? metaFromStat(stat) : null;
  } catch (err) {
    if (isErrnoCode(err, ['ENOENT', 'ENOTDIR'])) {
      return null;
    }
    throw err;
  }
}

export function inodeKey(meta: EntryMeta | null | undefined): string {
  if (!meta) {
    return '';
  }
  return `${meta.dev}-${meta.ino}`;
}

export function changeKey(meta: EntryMeta | null | undefined): string {
  if (!meta) {
    return '';
  }
  return `${meta.ino}-${meta.mtimeNs}-${meta.size}-${meta.dev}`;
}

// Watches a folder recursively using native OS support.
class NativeRecursiveWatcher implements RecursiveWatcherLike {
  #watcher: fs.FSWatcher | null = null;

  constructor(dir: string, signal: AbortSignal, handler: WatchCallback) {
    this.#watcher = fs.watch(dir, { recursive: true, signal }, (_ev, filename) => {
      if (filename !== null) {
        handler(filename);
      }
    });
    this.#watcher.on('error', (error) => {
      if (!signal.aborted && !isAbortError(error)) {
        handler(null, error);
      }
    });
  }

  hint(_rel: string, _purge = false): boolean {
    return true;
  }

  refreshRoot(): void {
    // native recursive watcher does not track root inode directly
  }

  close(): void {
    closeWatcher(this.#watcher);
    this.#watcher = null;
  }
}

// Watches a folder recursively via filtered per-directory watchers and optional root move checks.
class FauxRecursiveWatcher implements RecursiveWatcherLike {
  #dir: string;
  #rootBase: string;
  #rootStatKey = '';
  #signal: AbortSignal;
  #handler: WatchCallback;
  #onMove: MoveCallback | null;
  #watchers = new Map<string, fs.FSWatcher>();

  constructor(
    dir: string,
    signal: AbortSignal,
    handler: WatchCallback,
    onMove: MoveCallback | null,
  ) {
    this.#dir = dir;
    this.#rootBase = path.basename(dir);
    this.#signal = signal;
    this.#handler = handler;
    this.#onMove = onMove;
    this.#rootStatKey = inodeKey(lstatMetaSync(dir));
  }

  refreshRoot(): void {
    if (this.#signal.aborted) {
      return;
    }
    this.#rootStatKey = inodeKey(lstatMetaSync(this.#dir));
    if (!this.#rootStatKey) {
      this.#onMove?.(new Error(`cannot get inode of dir: ${this.#dir}`));
      return;
    }
    const prev = this.#watchers.get('.');
    closeWatcher(prev);
    this.#watchers.delete('.');
    this.hint('.');
  }

  hint(rel: string, purge = false): boolean {
    if (rel.startsWith('../') || rel === '..') {
      throw new Error(`scan outside bounds: ${rel}`);
    }

    if (purge) {
      const prev = this.#watchers.get(rel);
      closeWatcher(prev);
      this.#watchers.delete(rel);
      return false;
    }

    if (this.#signal.aborted) {
      return false;
    }

    // Reuse existing watcher so repeated directory scans do not drop events during replacement.
    if (this.#watchers.has(rel)) {
      return true;
    }

    const subdir = path.join(this.#dir, rel);
    const isRoot = rel === '.';
    let watcher: fs.FSWatcher;
    try {
      watcher = fs.watch(subdir, { recursive: false, signal: this.#signal }, (_ev, filename) => {
        if (isRoot && this.#checkRootMoved(filename)) {
          return;
        }
        if (filename !== null) {
          this.#handler(path.join(rel, filename));
        }
      });
    } catch (err) {
      if (isAbortError(err) || isErrnoCode(err, ['ENOENT', 'ENOTDIR'])) {
        return false;
      }
      throw err;
    }

    watcher.on('error', (error) => {
      if (!this.#signal.aborted && !isAbortError(error)) {
        this.#handler(null, error);
      }
    });
    this.#watchers.set(rel, watcher);
    return true;
  }

  #checkRootMoved(filename: string | null): boolean {
    if (!this.#onMove || this.#signal.aborted) {
      return false;
    }
    // Node reports the watched dir's own basename even though it can collide with child files.
    if (filename && filename !== this.#rootBase && filename !== this.#dir) {
      return false;
    }
    const currentKey = inodeKey(lstatMetaSync(this.#dir));
    if (currentKey === this.#rootStatKey) {
      return false;
    }
    if (!currentKey) {
      this.#onMove(new Error(`cannot get inode of dir: ${this.#dir}`));
    } else {
      this.#onMove();
    }
    return true;
  }

  close(): void {
    for (const watcher of this.#watchers.values()) {
      closeWatcher(watcher);
    }
    this.#watchers.clear();
    this.#handler = () => {};
    this.#onMove = null;
  }
}

interface ParentWatchEntry {
  part: string;
  watcher: fs.FSWatcher | null;
  next: string;
}

// Watches ancestor directories on non-inode platforms, skipping unwatchable restricted ancestors.
class AncestorMoveWatcher implements MoveWatcherLike {
  #dir: string;
  #signal: AbortSignal;
  #watchers: ParentWatchEntry[] = [];
  #handler: MoveCallback;

  constructor(dir: string, signal: AbortSignal, handler: MoveCallback) {
    this.#dir = dir;
    this.#signal = signal;
    this.#handler = handler;

    let work = dir;
    for (;;) {
      const parent = path.dirname(work);
      if (parent === work) {
        break;
      }
      this.#watchers.unshift({
        part: parent,
        watcher: null,
        next: path.basename(work),
      });
      work = parent;
    }

    this.refresh();
  }

  refresh(): void {
    if (this.#signal.aborted) {
      return;
    }
    const statKey = inodeKey(lstatMetaSync(this.#dir));
    if (!statKey) {
      this.#handler(new Error(`cannot get inode of dir: ${this.#dir}`));
      return;
    }

    for (const entry of this.#watchers) {
      closeWatcher(entry.watcher);
      entry.watcher = null;

      try {
        entry.watcher = fs.watch(
          entry.part,
          { recursive: false, signal: this.#signal },
          (_ev, filename) => {
            if (filename !== entry.next) {
              return;
            }
            const checkKey = inodeKey(lstatMetaSync(this.#dir));
            if (checkKey !== statKey) {
              this.#handler();
            }
          },
        );
      } catch (err) {
        // Skip restricted ancestor dirs (e.g. / in containers) rather than failing startup.
        if (isAbortError(err) || isErrnoCode(err, ['EACCES', 'EPERM', 'ENOENT'])) {
          continue;
        }
        throw err;
      }

      entry.watcher.on('error', (err) => {
        if (this.#signal.aborted || isAbortError(err)) {
          return;
        }
        if (isErrnoCode(err, ['EACCES', 'EPERM'])) {
          closeWatcher(entry.watcher);
          entry.watcher = null;
          return;
        }
        this.#handler(err);
      });
    }
  }

  close(): void {
    for (const entry of this.#watchers) {
      closeWatcher(entry.watcher);
      entry.watcher = null;
    }
  }
}

export function createRecursiveWatcher(
  dir: string,
  signal: AbortSignal,
  handler: WatchCallback,
  onMove: MoveCallback,
): RecursiveWatcherLike {
  if (supportsRecursive) {
    return new NativeRecursiveWatcher(dir, signal, handler);
  }
  // On inode-tracked platforms (Linux), fold root move checks into the root directory watcher.
  return new FauxRecursiveWatcher(dir, signal, handler, inodeDir ? onMove : null);
}

export function createMoveWatcher(
  dir: string,
  signal: AbortSignal,
  handler: MoveCallback,
): MoveWatcherLike | null {
  if (inodeDir) {
    return null; // handled directly by FauxRecursiveWatcher on the root directory
  }
  return new AncestorMoveWatcher(dir, signal, handler);
}
