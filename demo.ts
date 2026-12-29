#!/usr/bin/env node

import watch from './src/index.ts';

let target = '.';
if (process.argv.length === 3) {
  target = process.argv[2];
}

const ac = new AbortController();
process.once('SIGINT', () => ac.abort());
process.once('SIGTERM', () => ac.abort());

const watcher = watch(target, {
  signal: ac.signal,
  filter(rel) {
    return !rel.startsWith('node_modules/');
  },
  delay: 250,
});

for await (const batch of watcher) {
  for (const { type, name, ino } of batch) {
    console.warn(type.toUpperCase(), name, ino);
  }
}
