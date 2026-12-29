import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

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
const { pathname: tmpdir } = new URL('./tmp', import.meta.url);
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

  it('announces hard-link changes on all linked paths', async () => {
    const ctx = await createWatcher();

    fs.writeFileSync(ctx.t('testFile1'), 'hi');
    fs.linkSync(ctx.t('testFile1'), ctx.t('testFile2'));

    assert.equal(await ctx.wait(2), true);
    assert.deepEqual(ctx.queue, [
      { type: 'add', filename: 'testFile1' },
      { type: 'add', filename: 'testFile2' },
    ]);
    ctx.clear();

    fs.appendFileSync(ctx.t('testFile2'), '\nand stuff');
    assert.equal(await ctx.wait(2), true);
    assert.deepEqual(ctx.queue, [
      { type: 'change', filename: 'testFile1' },
      { type: 'change', filename: 'testFile2' },
    ]);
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

  it('emits error when watched directory is removed', async () => {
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

  it('supports Symbol.dispose and Symbol.asyncDispose', async () => {
    const root = makeTempRoot();

    let closedSync = false;
    {
      using w = watch(root);
      await w.ready;
      w.once('close', () => {
        closedSync = true;
      });
    }
    assert.equal(closedSync, true);

    let closedAsync = false;
    {
      await using w = watch(root);
      await w.ready;
      w.once('close', () => {
        closedAsync = true;
      });
      fs.writeFileSync(path.join(root, 'async-dispose.txt'), 'hi');
    }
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
