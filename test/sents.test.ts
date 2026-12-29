import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import watch, {
  type CorpusOptions,
  type CorpusWatcher,
  type WatchEvent,
  type WatchEventType,
} from '../src/index.ts';

interface RawEvent {
  filename: string;
  type: WatchEventType;
}

const cleanups: (() => void)[] = [];
let rootCount = 0;

// Use a known temp dir for all tests, cleaned before and after the suite.
const tmpdir = fileURLToPath(new URL('./tmp', import.meta.url));
fs.rmSync(tmpdir, { recursive: true, force: true });

after(() => {
  for (const fn of cleanups) {
    fn();
  }
  fs.rmSync(tmpdir, { recursive: true, force: true });
});

class TestWatcherContext {
  #w: CorpusWatcher;
  #root: string;
  #queue: RawEvent[] = [];
  #batches: WatchEvent[][] = [];

  constructor(root: string, options?: Partial<CorpusOptions>) {
    this.#root = root;
    this.#w = watch(root, options);
    this.#w.on('raw', (filename, type) => {
      this.#queue.push({ filename, type });
    });
    this.#w.on('batch', (batch) => {
      this.#batches.push(batch);
    });
  }

  get watcher(): CorpusWatcher {
    return this.#w;
  }

  cleanup = (): void => {
    this.#w.close();
  };

  get ready(): Promise<void> {
    return this.#w.ready;
  }

  clear(): void {
    this.#queue.length = 0;
    this.#batches.length = 0;
  }

  get queue(): RawEvent[] {
    return this.#queue.slice();
  }

  get batches(): WatchEvent[][] {
    return this.#batches.slice();
  }

  error(handler: (err: Error) => void): void {
    this.#w.on('error', handler);
  }

  wait(size = 1, delay = 1000): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (ok: boolean): void => {
        clearTimeout(timer);
        this.#w.off('raw', checker);
        resolve(ok);
      };
      const checker = (): void => {
        if (this.#queue.length >= size) {
          done(true);
        }
      };
      const timer = setTimeout(() => done(false), delay);

      this.#w.on('raw', checker);
      checker();
    });
  }

  t(first: string, ...rest: string[]): string {
    return path.join(this.#root, first, ...rest);
  }
}

function makeTempRoot(): string {
  const root = path.join(
    tmpdir,
    `root${++rootCount}_${Math.floor(Math.random() * 65536).toString(16)}`,
  );
  fs.mkdirSync(root, { recursive: true });
  return root;
}

async function createWatcher(options?: Partial<CorpusOptions>): Promise<TestWatcherContext> {
  const root = makeTempRoot();
  const ctx = new TestWatcherContext(root, options);
  cleanups.push(ctx.cleanup);
  await ctx.ready;

  // Give OS watchers a brief moment to settle (especially on macOS).
  await new Promise((r) => setTimeout(r, 50));
  return ctx;
}

describe('sents v1', () => {
  it('detects folder creation with trailing separator', async () => {
    const ctx = await createWatcher();

    fs.mkdirSync(ctx.t('blah'));
    assert.equal(await ctx.wait(), true);
    assert.deepEqual(ctx.queue, [{ type: 'add', filename: `blah${path.sep}` }]);
  });

  it('tracks file add, change, and delete without trailing slash', async () => {
    const ctx = await createWatcher();

    fs.writeFileSync(ctx.t('testFile'), 'hi');
    assert.equal(await ctx.wait(), true);
    assert.deepEqual(ctx.queue, [{ type: 'add', filename: 'testFile' }]);
    ctx.clear();

    fs.writeFileSync(ctx.t('testFile'), 'update');
    assert.equal(await ctx.wait(), true);
    assert.deepEqual(ctx.queue, [{ type: 'change', filename: 'testFile' }]);
    ctx.clear();

    fs.rmSync(ctx.t('testFile'), { force: true });
    assert.equal(await ctx.wait(), true);
    assert.deepEqual(ctx.queue, [{ type: 'delete', filename: 'testFile' }]);
  });

  it('supports distinct case files on case-sensitive filesystems', async () => {
    const ctx = await createWatcher();
    fs.writeFileSync(ctx.t('testFile'), 'hi');

    try {
      fs.statSync(ctx.t('TESTfile'));
      return; // case-insensitive fs, skip
    } catch {
      // case-sensitive fs, continue
    }

    fs.writeFileSync(ctx.t('testFILE'), 'other file');
    assert.equal(await ctx.wait(2), true);
    assert.deepEqual(ctx.queue, [
      { type: 'add', filename: 'testFile' },
      { type: 'add', filename: 'testFILE' },
    ]);
  });

  it('announces hard-link changes on all linked paths and cleans up on unlink', async () => {
    const ctx = await createWatcher();

    fs.writeFileSync(ctx.t('testFile1'), 'hi');
    fs.linkSync(ctx.t('testFile1'), ctx.t('testFile2'));

    assert.equal(await ctx.wait(2), true);
    assert.deepEqual(
      ctx.queue.sort((a, b) => a.filename.localeCompare(b.filename)),
      [
        { type: 'add', filename: 'testFile1' },
        { type: 'add', filename: 'testFile2' },
      ],
    );
    ctx.clear();

    fs.appendFileSync(ctx.t('testFile2'), '\nand stuff');
    assert.equal(await ctx.wait(2), true);
    assert.equal(await ctx.wait(3, 80), false);
    assert.deepEqual(
      ctx.queue.sort((a, b) => a.filename.localeCompare(b.filename)),
      [
        { type: 'change', filename: 'testFile1' },
        { type: 'change', filename: 'testFile2' },
      ],
    );
    ctx.clear();

    // Even when a directory rescan checks both hard links in one pass, only emit once per link.
    fs.appendFileSync(ctx.t('testFile2'), '\nrescan');
    fs.writeFileSync(ctx.t('other'), 'x');
    assert.equal(await ctx.wait(3), true);
    assert.equal(await ctx.wait(4, 80), false);
    assert.deepEqual(
      ctx.queue.sort((a, b) => a.filename.localeCompare(b.filename)),
      [
        { type: 'add', filename: 'other' },
        { type: 'change', filename: 'testFile1' },
        { type: 'change', filename: 'testFile2' },
      ],
    );
    ctx.clear();

    // Unlink one hard link; subsequent edits should only announce the surviving path.
    fs.unlinkSync(ctx.t('testFile1'));
    assert.equal(await ctx.wait(1), true);
    assert.deepEqual(ctx.queue, [{ type: 'delete', filename: 'testFile1' }]);
    ctx.clear();

    fs.appendFileSync(ctx.t('testFile2'), '\nmore');
    assert.equal(await ctx.wait(1), true);
    assert.equal(await ctx.wait(2, 80), false);
    assert.deepEqual(ctx.queue, [{ type: 'change', filename: 'testFile2' }]);
  });

  it('announces delete and add when renaming folder to different case', async () => {
    const ctx = await createWatcher();

    fs.mkdirSync(ctx.t('sens_what'));
    assert.equal(await ctx.wait(), true);
    assert.deepEqual(ctx.queue, [{ type: 'add', filename: `sens_what${path.sep}` }]);
    ctx.clear();

    fs.renameSync(ctx.t('sens_what'), ctx.t('SENS_WHAT'));
    assert.equal(await ctx.wait(2), true);
    assert.deepEqual(ctx.queue, [
      { type: 'delete', filename: `sens_what${path.sep}` },
      { type: 'add', filename: `SENS_WHAT${path.sep}` },
    ]);
  });

  it('emits error when watched directory is removed', async (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows locks open watched directories against rmdir');
      return;
    }
    const ctx = await createWatcher();

    const err = await new Promise<Error>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 1000);
      ctx.error((e) => {
        clearTimeout(timer);
        resolve(e);
      });
      fs.rmdirSync(ctx.t('.'));
    });
    assert.ok(err instanceof Error);
  });

  it('rejects active for-await loop when watched directory is removed', async (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows locks open watched directories against rmdir');
      return;
    }
    const root = makeTempRoot();
    const w = watch(root);
    cleanups.push(() => w.close());
    // Attach error handler so EventEmitter does not throw synchronously before for-await catches.
    w.on('error', () => {});
    await w.ready;
    await new Promise((r) => setTimeout(r, 50));

    const timer = setTimeout(() => {
      fs.rmdirSync(root);
    }, 30);

    await assert.rejects(async () => {
      for await (const _batch of w) {
        // should reject when root disappears
      }
    });
    clearTimeout(timer);
  });

  it('suppresses initial scan events by default and exposes files() snapshot', async () => {
    const root = makeTempRoot();
    fs.mkdirSync(path.join(root, 'sub'));
    fs.writeFileSync(path.join(root, 'a.md'), 'a');
    fs.writeFileSync(path.join(root, 'sub', 'b.md'), 'b');

    const ctx = new TestWatcherContext(root);
    cleanups.push(ctx.cleanup);
    await ctx.ready;

    assert.deepEqual(ctx.queue, []);
    assert.deepEqual(ctx.watcher.files(), ['a.md', `sub${path.sep}`, path.join('sub', 'b.md')]);
  });

  it('emits initial scan as first batch when initial: true', async () => {
    const root = makeTempRoot();
    fs.writeFileSync(path.join(root, 'hello.txt'), 'hi');

    const w = watch(root, { initial: true });
    cleanups.push(() => w.close());

    const iter = w[Symbol.asyncIterator]();
    const first = await iter.next();
    assert.equal(first.done, false);
    assert.deepEqual(
      first.value.map((e) => ({ name: e.name, type: e.type })),
      [{ name: 'hello.txt', type: 'add' }],
    );
    await iter.return?.();
  });

  it('yields coalesced batches via for-await and stops on AbortSignal', async () => {
    const root = makeTempRoot();
    fs.mkdirSync(path.join(root, 'dirA'));
    fs.mkdirSync(path.join(root, 'dirB'));

    const ac = new AbortController();
    const w = watch(root, { signal: ac.signal, delay: 40 });
    cleanups.push(() => w.close());
    await w.ready;
    await new Promise((r) => setTimeout(r, 50));

    const received: WatchEvent[][] = [];
    const loop = (async () => {
      for await (const batch of w) {
        received.push(batch);
        ac.abort();
      }
    })();

    // Mutate two separate subdirectories within the trailing debounce window.
    fs.writeFileSync(path.join(root, 'dirA', 'one.txt'), '1');
    fs.writeFileSync(path.join(root, 'dirB', 'two.txt'), '2');

    await loop;

    assert.equal(received.length, 1);
    const names = received[0].map((e) => `${e.type}:${e.name}`).sort();
    assert.deepEqual(names, [
      `add:${path.join('dirA', 'one.txt')}`,
      `add:${path.join('dirB', 'two.txt')}`,
    ]);
  });

  it('closes watcher automatically when breaking out of for-await', async () => {
    const root = makeTempRoot();
    const w = watch(root);
    await w.ready;
    await new Promise((r) => setTimeout(r, 50));

    let closed = false;
    w.once('close', () => {
      closed = true;
    });

    const trigger = setTimeout(() => {
      fs.writeFileSync(path.join(root, 'trigger.txt'), 'go');
    }, 20);

    for await (const batch of w) {
      assert.equal(batch[0]?.name, 'trigger.txt');
      break;
    }
    clearTimeout(trigger);

    assert.equal(closed, true);
  });

  it('watches newly created subdirectories with a trailing-slash directory filter', async () => {
    const ctx = await createWatcher({
      filter: (name) => name.endsWith(path.sep) || name.endsWith('.md'),
    });

    fs.mkdirSync(ctx.t('2027'));
    assert.equal(await ctx.wait(1), true);
    assert.deepEqual(ctx.queue, [{ type: 'add', filename: `2027${path.sep}` }]);
    ctx.clear();

    fs.writeFileSync(ctx.t('2027', 'ignore.txt'), 'nope');
    fs.writeFileSync(ctx.t('2027', 'post.md'), '# hi');
    assert.equal(await ctx.wait(1), true);
    assert.deepEqual(ctx.queue, [{ type: 'add', filename: path.join('2027', 'post.md') }]);
  });

  it('purges all descendants when deleting a non-empty nested directory', async () => {
    const root = makeTempRoot();
    fs.mkdirSync(path.join(root, 'parent', 'child'), { recursive: true });
    fs.writeFileSync(path.join(root, 'parent', 'a.txt'), 'a');
    fs.writeFileSync(path.join(root, 'parent', 'child', 'b.txt'), 'b');

    const ctx = new TestWatcherContext(root, { delay: 30 });
    cleanups.push(ctx.cleanup);
    await ctx.ready;
    await new Promise((r) => setTimeout(r, 50));

    fs.rmSync(path.join(root, 'parent'), { recursive: true, force: true });
    assert.equal(await ctx.wait(4), true);

    const deleted = ctx.queue
      .filter((e) => e.type === 'delete')
      .map((e) => e.filename)
      .sort();
    assert.deepEqual(deleted, [
      `parent${path.sep}`,
      path.join('parent', 'a.txt'),
      path.join('parent', 'child', path.sep),
      path.join('parent', 'child', 'b.txt'),
    ]);
    assert.deepEqual(ctx.watcher.files(), []);
  });

  it('discovers nested files when a pre-populated directory is moved in', async () => {
    const outside = makeTempRoot();
    const staged = path.join(outside, 'imported');
    fs.mkdirSync(path.join(staged, 'deep'), { recursive: true });
    fs.writeFileSync(path.join(staged, 'one.txt'), '1');
    fs.writeFileSync(path.join(staged, 'deep', 'two.txt'), '2');

    const ctx = await createWatcher({ delay: 30 });

    fs.renameSync(staged, ctx.t('imported'));
    assert.equal(await ctx.wait(4), true);

    const added = ctx.queue
      .filter((e) => e.type === 'add')
      .map((e) => e.filename)
      .sort();
    assert.deepEqual(added, [
      `imported${path.sep}`,
      path.join('imported', 'deep', path.sep),
      path.join('imported', 'deep', 'two.txt'),
      path.join('imported', 'one.txt'),
    ]);
  });

  it('ignores dotfiles by default and tracks them when dotfiles: true', async () => {
    const root = makeTempRoot();
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref');
    fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(root, 'visible.txt'), 'ok');

    const hiddenCtx = new TestWatcherContext(root, { dotfiles: false });
    cleanups.push(hiddenCtx.cleanup);
    await hiddenCtx.ready;
    assert.deepEqual(hiddenCtx.watcher.files(), ['visible.txt']);

    await new Promise((r) => setTimeout(r, 50));
    fs.writeFileSync(path.join(root, '.newdot'), 'ignored');
    assert.equal(await hiddenCtx.wait(1, 80), false);
    assert.deepEqual(hiddenCtx.queue, []);

    const shownCtx = new TestWatcherContext(root, { dotfiles: true });
    cleanups.push(shownCtx.cleanup);
    await shownCtx.ready;
    assert.deepEqual(shownCtx.watcher.files(), [
      '.env',
      `.git${path.sep}`,
      path.join('.git', 'HEAD'),
      '.newdot',
      'visible.txt',
    ]);

    await new Promise((r) => setTimeout(r, 50));
    fs.writeFileSync(path.join(root, '.live'), 'seen');
    assert.equal(await shownCtx.wait(1), true);
    assert.deepEqual(shownCtx.queue, [{ type: 'add', filename: '.live' }]);
  });

  it('does not follow directory symlinks including circular loops', async () => {
    const root = makeTempRoot();
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(root, path.join(root, 'self-loop'), linkType);

    const ctx = new TestWatcherContext(root);
    cleanups.push(ctx.cleanup);
    await ctx.ready;

    // Symlink itself is tracked as a non-directory entry without recursing into itself.
    assert.deepEqual(ctx.watcher.files(), ['self-loop']);

    await new Promise((r) => setTimeout(r, 50));
    fs.symlinkSync(root, path.join(root, 'live-loop'), linkType);
    assert.equal(await ctx.wait(1), true);
    assert.deepEqual(ctx.queue, [{ type: 'add', filename: 'live-loop' }]);
  });

  it('reports delete and add on atomic rename replacement and continues tracking changes', async () => {
    const ctx = await createWatcher({ delay: 30 });

    fs.writeFileSync(ctx.t('target.txt'), 'v1');
    assert.equal(await ctx.wait(1), true);
    const firstIno = ctx.batches[0]?.[0]?.ino;
    assert.ok(firstIno !== undefined);
    ctx.clear();

    // Simulate atomic editor save using a hidden temp file renamed onto target.txt.
    fs.writeFileSync(ctx.t('.target.tmp'), 'v2');
    fs.renameSync(ctx.t('.target.tmp'), ctx.t('target.txt'));
    assert.equal(await ctx.wait(2), true);

    assert.deepEqual(
      ctx.queue,
      [
        { type: 'delete', filename: 'target.txt' },
        { type: 'add', filename: 'target.txt' },
      ],
    );
    const flatEvents = ctx.batches.flat();
    const newIno = flatEvents.find((e) => e.type === 'add')?.ino;
    assert.ok(newIno !== undefined && newIno !== firstIno);
    ctx.clear();

    // Verify the new inode is tracked for subsequent in-place changes.
    fs.writeFileSync(ctx.t('target.txt'), 'v3-longer');
    assert.equal(await ctx.wait(1), true);
    assert.deepEqual(ctx.queue, [{ type: 'change', filename: 'target.txt' }]);
  });

  it('does not re-emit deletions after a multi-file directory rescan', async () => {
    const ctx = await createWatcher({ delay: 30 });

    fs.writeFileSync(ctx.t('a.txt'), 'a');
    fs.writeFileSync(ctx.t('b.txt'), 'b');
    assert.equal(await ctx.wait(2), true);
    ctx.clear();

    fs.rmSync(ctx.t('a.txt'));
    fs.rmSync(ctx.t('b.txt'));
    assert.equal(await ctx.wait(2), true);
    assert.deepEqual(
      ctx.queue.sort((x, y) => x.filename.localeCompare(y.filename)),
      [
        { type: 'delete', filename: 'a.txt' },
        { type: 'delete', filename: 'b.txt' },
      ],
    );
    ctx.clear();

    fs.writeFileSync(ctx.t('c.txt'), 'c');
    fs.writeFileSync(ctx.t('d.txt'), 'd');
    assert.equal(await ctx.wait(2), true);
    assert.deepEqual(
      ctx.queue.sort((x, y) => x.filename.localeCompare(y.filename)),
      [
        { type: 'add', filename: 'c.txt' },
        { type: 'add', filename: 'd.txt' },
      ],
    );
  });

  it('handles an already-aborted AbortSignal without leaking watchers', async () => {
    const ac = new AbortController();
    ac.abort();

    const w = watch(tmpdir, { signal: ac.signal });
    await assert.rejects(w.ready, /aborted before ready/);
  });

  it('rejects ready and for-await cleanly for a nonexistent directory', async () => {
    const w = watch(path.join(tmpdir, 'does-not-exist-xyz'));
    await assert.rejects(w.ready);

    await assert.rejects(async () => {
      for await (const _batch of w) {
        // should not yield
      }
    });
  });

  it('rejects ready when target is a regular file instead of a directory', async () => {
    const root = makeTempRoot();
    const filePath = path.join(root, 'plain.txt');
    fs.writeFileSync(filePath, 'not a dir');

    const w = watch(filePath);
    await assert.rejects(w.ready, /not a directory/);
  });

  it('supports Symbol.dispose and Symbol.asyncDispose', async () => {
    const root = makeTempRoot();

    let closedSync = false;
    const syncWatcher = watch(root);
    await syncWatcher.ready;
    syncWatcher.once('close', () => {
      closedSync = true;
    });
    syncWatcher[Symbol.dispose]();
    assert.equal(closedSync, true);

    let closedAsync = false;
    const asyncWatcher = watch(root);
    await asyncWatcher.ready;
    asyncWatcher.once('close', () => {
      closedAsync = true;
    });
    fs.writeFileSync(path.join(root, 'async-dispose.txt'), 'hi');
    await asyncWatcher[Symbol.asyncDispose]();
    assert.equal(closedAsync, true);
  });

  it('reports exact bigint inodes', async () => {
    const ctx = await createWatcher();

    fs.writeFileSync(ctx.t('ino.txt'), 'hi');
    assert.equal(await ctx.wait(), true);
    assert.equal(typeof ctx.batches[0]?.[0]?.ino, 'bigint');
    assert.ok((ctx.batches[0]?.[0]?.ino ?? 0n) > 0n);
  });
});
