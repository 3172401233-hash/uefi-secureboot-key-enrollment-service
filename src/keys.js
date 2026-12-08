export class KeyDirectory {
  #keys = new Map();

  constructor(keys = []) {
    for (const key of keys) this.add(key);
  }

  add(key) {
    if (!key || !key.id) throw new Error('key definition requires an id');
    this.#keys.set(key.id, { issuer: null, ...key });
    return this;
  }

  get(id) {
    return this.#keys.get(id);
  }

  chain(leafId) {
    const chain = [];
    const seen = new Set();
    let id = leafId;
    while (id) {
      if (seen.has(id)) {
        return { chain, anchor: chain[0], cyclic: true };
      }
      seen.add(id);
      const key = this.#keys.get(id);
      if (!key) {
        return { chain, anchor: chain.length ? chain[chain.length - 1] : null, missing: id };
      }
      chain.push(id);
      if (!key.issuer || key.issuer === id) {
        return { chain, anchor: id };
      }
      id = key.issuer;
    }
    return { chain, anchor: null };
  }
}

export class KeyBundle {
  constructor({ pk = null, kek = [], db = [], dbx = [] } = {}) {
    this.pk = pk;
    this.kek = new Set(kek);
    this.db = new Set(db);
    this.dbx = new Set(dbx);
  }

  clone() {
    return new KeyBundle(this.toJSON());
  }

  replace(other) {
    this.pk = other.pk;
    this.kek = new Set(other.kek);
    this.db = new Set(other.db);
    this.dbx = new Set(other.dbx);
    return this;
  }

  toJSON() {
    return {
      pk: this.pk,
      kek: [...this.kek],
      db: [...this.db],
      dbx: [...this.dbx],
    };
  }

  equals(other) {
    const candidate = other instanceof KeyBundle ? other.toJSON() : new KeyBundle(other).toJSON();
    const current = this.toJSON();
    const sameSet = (a, b) => a.length === b.length && a.every((id) => b.includes(id));
    return current.pk === candidate.pk
      && sameSet(current.kek, candidate.kek)
      && sameSet(current.db, candidate.db)
      && sameSet(current.dbx, candidate.dbx);
  }
}
