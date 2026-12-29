// Maps each key to a unique set of values.
export class MultiMap<K, V> {
  #raw = new Map<K, Set<V>>();

  set(k: K, v: V): boolean {
    const prev = this.#raw.get(k);
    if (prev === undefined) {
      this.#raw.set(k, new Set([v]));
      return true;
    }

    if (prev.has(v)) {
      return false;
    }
    prev.add(v);
    return true;
  }

  all(k: K): V[] {
    const prev = this.#raw.get(k);
    if (prev === undefined) {
      return [];
    }
    return [...prev];
  }

  remove(k: K, v: V): boolean {
    const prev = this.#raw.get(k);
    if (prev === undefined || !prev.has(v)) {
      return false;
    }

    prev.delete(v);
    if (prev.size === 0) {
      this.#raw.delete(k);
    }
    return true;
  }
}
