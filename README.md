[![Test](https://github.com/samthor/sents/actions/workflows/node.js.yml/badge.svg)](https://github.com/samthor/sents)

Filesystem watcher that uses `fs.watch` and friends (i.e., no polling).

⚠️ **This is the library—check out [sents-cli](https://npmjs.com/package/sents-cli) to use this on the command-line.**

# Features

* Zero dependencies 🍩 and no native code
* Async, non-blocking directory scans (`fs/promises`) and non-recursive single-directory rescans
* Global trailing-edge batching via `for await` or events (`'batch'`, `'raw'`)
* Filtered per-directory watching on Linux (prunes excluded subdirectories before calling `fs.watch`)
* Supports hard links (announces changes at all places an inode is found)
* Handles awkward renames on case-insensitive filesystems ("foo" => "FOO" is announced)
* Supports `AbortSignal` and explicit resource management (`using` / `await using`)
* Uses `bigint` `lstat` internally for exact 64-bit inodes and nanosecond `mtimeNs` precision

It does not support some features:

* Following symlinks
* Renames (instead announce delete/add&mdash;what do renames mean in a world of hard links?)
* Watching across volumes
* And it should not be used on network shares (they need polling, every watcher hates these)

# Usage

Modern async iteration (recommended):

```ts
import watch from 'sents';

const ac = new AbortController();
process.once('SIGINT', () => ac.abort());

const watcher = watch('.', {
  signal: ac.signal,
  delay: 50,
  filter: (rel) => rel.endsWith('/') || rel.endsWith('.md'),
});

// Yields coalesced WatchEvent[] batches after the initial scan completes.
for await (const batch of watcher) {
  for (const { type, name, ino } of batch) {
    console.warn(type.toUpperCase(), name, ino);
  }
}
```

Or with events:

```ts
import watch from 'sents';

const watcher = watch('.', { delay: 50 });

watcher.on('batch', (events) => {
  console.warn(events);
});

// Type is 'add', 'change', or 'delete'.
watcher.on('raw', (filename, type, ino) => {
  console.warn(type.toUpperCase(), filename, ino);
});

// If the watcher emits an error, it's no longer usable.
watcher.on('error', (e) => {
  console.warn('got error', e);
});

// Call .close() (or abort signal, or `using watcher = watch(...)`) to shut down.
setTimeout(() => watcher.close(), 60 * 1000);
```

Note that this watches a single _directory_, and directly watching files is not supported.

The events emitted by `sents` are `"ready"`, `"batch"`, `"raw"`, `"close"`, and `"error"`.

# Options

```ts
const watcher = watch('.', {
  signal: ac.signal,
  dotfiles: false,
  initial: false,
  filter: (rel) => true,
  delay: 50,
});
```

* `signal` is an optional `AbortSignal` that shuts down the watcher when aborted
* `dotfiles` controls whether files starting with `.` are included (default `false`)
* `initial` controls whether pre-existing files from the initial scan are emitted as the first batch (default `false`); call `watcher.files()` after `await watcher.ready` to inspect the tracked tree directly
* `filter` allows filtering of results (return `true` to include, default includes all)
  - When directories are passed, they end with `path.sep` (i.e., `/` most places); if you filter them out, `sents` never scans or watches their subdirectories
  - This should be a pure function—don't change results over time
* `delay` is a global trailing-edge debounce in ms to aggregate bursts into a single batch (if negative/unset, coalesces on a microtask)

# Notes

On macOS and Windows, watching a whole directory subtree natively is cheap.
On Linux and other platforms, `sents` installs a watcher only on subdirectories allowed by `filter`.
Keep this in mind when building tools using `sents`—use `filter` to prune folders like `node_modules/` or `.git/`.

## Initial Snapshot

By default (`initial: false`), `sents` does not emit `'add'` events for files that already exist before watching starts.
If you need the initial list of tracked files, wait for `ready` and call `files()`:

```ts
const watcher = watch('.');
await watcher.ready;
console.log(watcher.files());
```

Or pass `{ initial: true }` to receive the initial scan as the first yielded batch.
