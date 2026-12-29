import { EventEmitter } from 'node:events';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';

import { MultiMap } from './data.ts';
import {
  changeKey,
  createMoveWatcher,
  createRecursiveWatcher,
  inodeKey,
  isErrnoCode,
  lstatMeta,
  type EntryMeta,
  type MoveWatcherLike,
  type RecursiveWatcherLike,
} from './helpers.ts';

export type WatchEventType = 'add' | 'change' | 'delete';

export interface WatchEvent {
  name: string;
  type: WatchEventType;
  ino: bigint;
}

export interface CorpusOptions {
  /**
   * Optional AbortSignal that shuts down the watcher when aborted.
   */
  signal: AbortSignal;

  /**
   * Whether to include dotfiles.
   *
   * @default false
   */
  dotfiles: boolean;

  /**
   * Whether to emit initial scan entries as an initial batch / raw events.
   *
   * @default false
   */
  initial: boolean;

  /**
   * Filter predicate for files or directories (directories end with path.sep).
   * Must be pure and stable over time. Default includes all.
   */
  filter: (name: string) => boolean;

  /**
   * Trailing-edge debounce delay in milliseconds to aggregate changes globally.
   * Negative values coalesce on a microtask only.
   *
   * @default -1
   */
  delay: number;
}

interface CorpusEventMap {
  ready: [];
  batch: [events: WatchEvent[]];
  raw: [name: string, eventType: WatchEventType, ino: bigint];
  close: [];
  error: [error: Error];
}

// Single-consumer async queue bridging push batches to for-await iteration.
class BatchQueue {
  #buffer: WatchEvent[][] = [];
  #waiters: PromiseWithResolvers<IteratorResult<WatchEvent[]>>[] = [];
  #closed = false;
  #error: Error | null = null;

  push(batch: WatchEvent[]): void {
    if (this.#closed) {
      return;
    }
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter.resolve({ value: batch, done: false });
      return;
    }
    this.#buffer.push(batch);
  }

  finish(error?: Error): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#error = error ?? null;

    while (this.#waiters.length > 0) {
      const waiter = this.#waiters.shift()!;
      if (this.#error) {
        waiter.reject(this.#error);
      } else {
        waiter.resolve({ value: undefined, done: true });
      }
    }
  }

  next(): Promise<IteratorResult<WatchEvent[]>> {
    const buffered = this.#buffer.shift();
    if (buffered !== undefined) {
      return Promise.resolve({ value: buffered, done: false });
    }
    if (this.#closed) {
      if (this.#error) {
        return Promise.reject(this.#error);
      }
      return Promise.resolve({ value: undefined, done: true });
    }
    const waiter = Promise.withResolvers<IteratorResult<WatchEvent[]>>();
    this.#waiters.push(waiter);
    return waiter.promise;
  }
}

export class CorpusWatcher extends EventEmitter<CorpusEventMap> {
  #toplevel: string;
  #closed = false;
  #fatalError: Error | null = null;
  #dev = 0n;

  #initial: boolean;
  #delayMs: number;
  #match: (name: string) => boolean;
  #basenameFilter: (name: string) => boolean;
  #caseSensitive: boolean | undefined = undefined;
  #ready: Promise<void>;

  #ac = new AbortController();
  #signal: AbortSignal;
  #rwatch: RecursiveWatcherLike | null = null;
  #mwatch: MoveWatcherLike | null = null;

  #dirs = new Map<string, Map<string, EntryMeta>>();
  #inodeMap = new MultiMap<string, string>();
  #dirty = new Map<string, Set<string>>();
  #debounceTimer: ReturnType<typeof setTimeout> | null = null;
  #microtaskPending = false;
  #workTail: Promise<void> = Promise.resolve();
  #iterators = new Set<BatchQueue>();

  #onAbort = (): void => {
    this.#shutdown();
  };

  #recordEvent(out: WatchEvent[], filename: string, type: WatchEventType, meta: EntryMeta): void {
    const name = meta.isDir ? path.join(filename, path.sep) : filename;
    out.push({ name, type, ino: meta.ino });
  }

  #emitBatch(batch: WatchEvent[]): void {
    if (this.#closed || batch.length === 0) {
      return;
    }
    for (const queue of this.#iterators) {
      queue.push(batch);
    }
    this.emit('batch', batch);
    for (const ev of batch) {
      this.emit('raw', ev.name, ev.type, ev.ino);
    }
  }

  #shutdown(error?: Error, emitError = true): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#fatalError = error ?? null;

    this.#signal.removeEventListener('abort', this.#onAbort);
    this.#ac.abort();

    if (this.#debounceTimer !== null) {
      clearTimeout(this.#debounceTimer);
      this.#debounceTimer = null;
    }
    this.#dirty.clear();

    this.#mwatch?.close();
    this.#rwatch?.close();
    this.#mwatch = null;
    this.#rwatch = null;

    for (const queue of this.#iterators) {
      queue.finish(error);
    }
    this.#iterators.clear();

    if (error && emitError) {
      this.emit('error', error);
    } else if (!error) {
      this.emit('close');
    }
  }

  #enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.#workTail.then(async () => {
      if (this.#closed) {
        return;
      }
      await task();
    });
    this.#workTail = next.catch(() => {});
    return next;
  }

  #announceInodeDelete(out: WatchEvent[], rel: string, meta: EntryMeta): void {
    this.#inodeMap.remove(inodeKey(meta), rel);
    this.#recordEvent(out, rel, 'delete', meta);
  }

  // Purges a removed or moved subdirectory and all tracked descendants.
  #purge(subdir: string, out: WatchEvent[]): boolean {
    const contents = this.#dirs.get(subdir);
    if (contents === undefined) {
      return false;
    }
    this.#rwatch?.hint(subdir, true);

    for (const [name, meta] of contents) {
      const filename = path.join(subdir, name);
      this.#purge(filename, out);
      this.#announceInodeDelete(out, filename, meta);
    }
    this.#dirs.delete(subdir);
    return true;
  }

  #findCandidateIgnoreCase(cand: string, contents: Map<string, EntryMeta>): string | null {
    if (this.#caseSensitive) {
      return null;
    }

    const lowered = cand.toLocaleLowerCase();
    if (lowered.toLocaleUpperCase() === lowered) {
      return null; // filename has no case-sensitive characters
    }

    let foundName: string | null = null;
    for (const other of contents.keys()) {
      if (other === cand || other.toLocaleLowerCase() !== lowered) {
        continue;
      }
      if (foundName) {
        this.#caseSensitive = true;
        return null;
      }
      foundName = other;
    }
    return foundName;
  }

  async #checkCaseInsensitiveCollision(
    dirname: string,
    basename: string,
    meta: EntryMeta,
    contents: Map<string, EntryMeta>,
    out: WatchEvent[],
  ): Promise<void> {
    const check = this.#findCandidateIgnoreCase(basename, contents);
    if (check === null) {
      return;
    }

    if (this.#caseSensitive === undefined) {
      const checkMeta = contents.get(check) ?? null;
      if (inodeKey(meta) !== inodeKey(checkMeta)) {
        this.#caseSensitive = true; // two distinct inodes share a case-folded name
        return;
      }
      const names = await fsp.readdir(path.join(this.#toplevel, dirname));
      this.#caseSensitive = names.includes(check);
    }

    if (this.#caseSensitive === false) {
      contents.delete(check);
      this.#announceInodeDelete(out, path.join(dirname, check), meta);
    }
  }

  // Updates a single tracked entry without recursing and appends any resulting events.
  async #updateEntry(rel: string, meta: EntryMeta | null, out: WatchEvent[]): Promise<boolean> {
    const dirname = path.dirname(rel);
    const basename = path.basename(rel);
    const contents = this.#dirs.get(dirname);
    if (contents === undefined) {
      return false;
    }
    const prev = contents.get(basename) ?? null;

    if (meta === null) {
      if (prev === null) {
        return false;
      }
      contents.delete(basename);
      this.#announceInodeDelete(out, rel, prev);
      return true;
    }

    contents.set(basename, meta);
    if (prev !== null) {
      if (inodeKey(prev) === inodeKey(meta)) {
        if (meta.isDir) {
          return false; // directory mtime updates are noisy and inconsistent across platforms
        }
        if (changeKey(prev) !== changeKey(meta)) {
          for (const linked of this.#inodeMap.all(inodeKey(meta))) {
            // Sync cached metadata for every hard link so later checks do not re-emit change.
            this.#dirs.get(path.dirname(linked))?.set(path.basename(linked), meta);
            this.#recordEvent(out, linked, 'change', meta);
          }
          return true;
        }
        return false;
      }
      this.#announceInodeDelete(out, rel, prev);
    }

    this.#inodeMap.set(inodeKey(meta), rel);
    await this.#checkCaseInsensitiveCollision(dirname, basename, meta, contents, out);
    this.#recordEvent(out, rel, 'add', meta);
    return true;
  }

  async #readFilteredEntries(rel: string): Promise<{ name: string; meta: EntryMeta }[] | null> {
    let dirents;
    try {
      dirents = await fsp.readdir(path.join(this.#toplevel, rel), { withFileTypes: true });
    } catch (err) {
      if (isErrnoCode(err, ['ENOENT', 'ENOTDIR'])) {
        return null;
      }
      throw err;
    }

    const candidates = dirents.filter((d) => {
      if (!this.#basenameFilter(d.name)) {
        return false;
      }
      if (d.isDirectory()) {
        return this.#match(path.join(rel, d.name, path.sep));
      }
      if (d.isFile() || d.isSymbolicLink()) {
        return this.#match(path.join(rel, d.name));
      }
      return true; // DT_UNKNOWN: filter after lstat
    });

    const stats = await Promise.all(
      candidates.map(async (d) => ({
        name: d.name,
        knownType: d.isDirectory() || d.isFile() || d.isSymbolicLink(),
        meta: await lstatMeta(path.join(this.#toplevel, rel, d.name)),
      })),
    );

    const entries: { name: string; meta: EntryMeta }[] = [];
    for (const item of stats) {
      if (item.meta === null || item.meta.dev !== this.#dev) {
        continue;
      }
      if (!item.knownType) {
        const req = item.meta.isDir
          ? path.join(rel, item.name, path.sep)
          : path.join(rel, item.name);
        if (!this.#match(req)) {
          continue;
        }
      }
      entries.push({ name: item.name, meta: item.meta });
    }
    return entries;
  }

  // Scans a directory; only recurses into existing subdirectories when recursive is true.
  async #scan(rel: string, recursive: boolean, out: WatchEvent[]): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#rwatch?.hint(rel);

    const entries = await this.#readFilteredEntries(rel);
    if (entries === null) {
      this.#purge(rel, out);
      return;
    }

    let contents = this.#dirs.get(rel);
    if (contents === undefined) {
      contents = new Map();
      this.#dirs.set(rel, contents);
    }
    const prev = new Set(contents.keys());

    for (const { name, meta } of entries) {
      const subrel = path.join(rel, name);
      const isNewSubdir = meta.isDir && !this.#dirs.has(subrel);
      await this.#updateEntry(subrel, meta, out);
      if (meta.isDir && (recursive || isNewSubdir)) {
        await this.#scan(subrel, true, out);
      }
      prev.delete(name);
    }

    for (const name of prev) {
      const oldMeta = contents.get(name);
      contents.delete(name);
      const filename = path.join(rel, name);
      if (this.#dirs.has(filename)) {
        this.#purge(filename, out);
      }
      if (oldMeta) {
        this.#announceInodeDelete(out, filename, oldMeta);
      }
    }
  }

  async #processSingleEntry(reldir: string, basename: string, out: WatchEvent[]): Promise<void> {
    const cand = path.join(reldir, basename);
    const meta = await lstatMeta(path.join(this.#toplevel, cand));

    const isDir = meta?.isDir || this.#dirs.has(cand);
    const matchTarget = isDir ? path.join(cand, path.sep) : cand;
    if (!this.#match(matchTarget)) {
      return;
    }
    if (meta !== null && meta.dev !== this.#dev) {
      return;
    }

    const changed = await this.#updateEntry(cand, meta, out);
    if (!changed) {
      return;
    }

    if (meta === null) {
      if (this.#dirs.has(cand)) {
        this.#purge(cand, out);
      }
      return;
    }
    if (meta.isDir && !this.#dirs.has(cand)) {
      await this.#scan(cand, true, out);
    }
  }

  #scheduleFlush(): void {
    if (this.#closed) {
      return;
    }

    if (this.#delayMs >= 0) {
      if (this.#debounceTimer !== null) {
        clearTimeout(this.#debounceTimer);
      }
      this.#debounceTimer = setTimeout(() => {
        this.#debounceTimer = null;
        this.#triggerFlush();
      }, this.#delayMs);
      return;
    }

    if (this.#microtaskPending) {
      return;
    }
    this.#microtaskPending = true;
    queueMicrotask(() => {
      this.#microtaskPending = false;
      this.#triggerFlush();
    });
  }

  #triggerFlush(): void {
    if (this.#closed || this.#dirty.size === 0) {
      return;
    }

    const snapshot = this.#dirty;
    this.#dirty = new Map();

    void this.#enqueue(async () => {
      const batch: WatchEvent[] = [];
      for (const [reldir, names] of snapshot) {
        if (!this.#dirs.has(reldir)) {
          continue; // directory was deleted while queued
        }
        if (names.size >= 2) {
          // Non-recursive rescan of this directory only; new subdirs still recurse.
          await this.#scan(reldir, false, batch);
          continue;
        }
        for (const basename of names) {
          await this.#processSingleEntry(reldir, basename, batch);
        }
      }
      this.#emitBatch(batch);
    }).catch((err) => {
      const wrapped = err instanceof Error ? err : new Error(String(err));
      this.#shutdown(wrapped);
    });
  }

  #sharedHandler = (rel: string | null, error?: Error): void => {
    if (this.#closed) {
      return;
    }
    if (error || rel === null) {
      this.#shutdown(error ?? new Error('watcher reported null path'));
      return;
    }

    const basename = path.basename(rel);
    if (!this.#basenameFilter(basename)) {
      return;
    }

    const dirname = path.dirname(rel);
    if (!this.#dirs.has(dirname)) {
      return; // ignore untracked or filtered parent directory
    }

    let names = this.#dirty.get(dirname);
    if (names === undefined) {
      names = new Set();
      this.#dirty.set(dirname, names);
    }
    names.add(basename);
    this.#scheduleFlush();
  };

  #moveHandler = (error?: Error): void => {
    if (this.#closed) {
      return;
    }
    if (error) {
      this.#shutdown(error);
      return;
    }

    void this.#enqueue(async () => {
      this.#mwatch?.refresh();
      this.#rwatch?.refreshRoot();
      const batch: WatchEvent[] = [];
      await this.#scan('.', true, batch);
      this.#emitBatch(batch);
    }).catch((err) => {
      this.#shutdown(new Error('scan failed', { cause: err }));
    });
  };

  constructor(toplevel: string, partialOptions: Partial<CorpusOptions> = {}) {
    super();

    const dotfiles = partialOptions.dotfiles ?? false;
    this.#initial = partialOptions.initial ?? false;
    this.#delayMs = partialOptions.delay ?? -1;
    this.#match = partialOptions.filter ?? (() => true);
    this.#basenameFilter = dotfiles ? (f) => f !== '.' && f !== '..' : (f) => f[0] !== '.';

    this.#signal = partialOptions.signal
      ? AbortSignal.any([partialOptions.signal, this.#ac.signal])
      : this.#ac.signal;

    // Resolve and append trailing slash because macOS requires it for reliable event delivery.
    this.#toplevel = path.join(path.resolve(toplevel), path.sep);

    if (this.#signal.aborted) {
      this.#closed = true;
      this.#ready = Promise.reject(new Error('aborted before ready'));
      this.#ready.catch(() => {});
      queueMicrotask(() => this.emit('close'));
      return;
    }

    this.#signal.addEventListener('abort', this.#onAbort, { once: true });

    const ready = Promise.withResolvers<void>();
    this.#ready = ready.promise;

    // Prevent unhandledRejection when callers consume via events or async iteration only.
    this.#ready.catch(() => {});

    setImmediate(() => {
      if (this.#closed) {
        ready.reject(new Error('closed before ready'));
        return;
      }
      void this.#enqueue(async () => {
        const meta = await lstatMeta(this.#toplevel);
        if (!meta || !meta.isDir) {
          throw new Error(`not a directory: ${this.#toplevel}`);
        }
        this.#dev = meta.dev;
        this.#rwatch = createRecursiveWatcher(
          this.#toplevel,
          this.#signal,
          this.#sharedHandler,
          this.#moveHandler,
        );
        this.#mwatch = createMoveWatcher(this.#toplevel, this.#signal, this.#moveHandler);

        const initialEvents: WatchEvent[] = [];
        await this.#scan('.', true, initialEvents);
        if (this.#closed) {
          throw new Error('closed before ready');
        }
        if (this.#initial && initialEvents.length > 0) {
          this.#emitBatch(initialEvents);
        }
      }).then(
        () => {
          ready.resolve();
          this.emit('ready');
        },
        (err: unknown) => {
          const wrapped = err instanceof Error ? err : new Error(String(err));
          const hasListener = this.listenerCount('error') > 0;
          this.#shutdown(wrapped, hasListener);
          ready.reject(wrapped);
        },
      );
    });
  }

  // Resolves after the initial scan completes, or rejects if the target path is invalid.
  get ready(): Promise<void> {
    return this.#ready;
  }

  // Returns a sorted snapshot of all currently tracked paths (directories end with path.sep).
  files(): string[] {
    const out: string[] = [];
    for (const [dir, contents] of this.#dirs) {
      for (const [name, meta] of contents) {
        const rel = path.join(dir, name);
        out.push(meta.isDir ? path.join(rel, path.sep) : rel);
      }
    }
    return out.sort();
  }

  // Iterates over coalesced WatchEvent[] batches until close, abort, or error.
  [Symbol.asyncIterator](): AsyncIterableIterator<WatchEvent[]> {
    const queue = new BatchQueue();
    if (this.#closed) {
      queue.finish(this.#fatalError ?? undefined);
    } else {
      this.#iterators.add(queue);
    }

    const cleanup = (): void => {
      this.#iterators.delete(queue);
      queue.finish();
    };

    return {
      next: () => queue.next(),
      return: () => {
        cleanup();
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
      throw: (err) => {
        cleanup();
        this.close();
        return Promise.reject(err);
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  }

  // Shuts down all underlying filesystem watchers, timers, and active iterators.
  close(): void {
    this.#shutdown();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
    await this.#workTail;
  }
}

// Creates a new CorpusWatcher targeting the specified directory.
export function watch(toplevel: string, options?: Partial<CorpusOptions>): CorpusWatcher {
  return new CorpusWatcher(toplevel, options);
}

export default watch;
