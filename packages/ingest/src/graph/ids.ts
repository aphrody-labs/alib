// Node-ID normalization, identical to graphify/ids.py: casefold + NFKC to a fixpoint,
// non-word runs → "_", collapse "_", strip "_". ASCII takes the lower() fast path.

const NONWORD = /[^\p{L}\p{N}_]+/gu;
const memo = new Map<string, string>();

export function normalizeId(s: string): string {
  const hit = memo.get(s);
  if (hit !== undefined) return hit;
  let cur: string;
  if (/^[\x00-\x7f]*$/.test(s)) cur = s.toLowerCase();
  else {
    cur = s;
    for (let i = 0; i < 6; i++) {
      const next = cur.toLowerCase().normalize("NFKC");
      if (next === cur) break;
      cur = next;
    }
  }
  cur = cur
    .replace(NONWORD, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (memo.size > 1 << 17) memo.clear();
  memo.set(s, cur);
  return cur;
}

const stripEdge = (p: string) => p.replace(/^[_.]+|[_.]+$/g, "");

/** `make_id(*parts)`: join non-empty parts (edge `_`/`.` stripped) with `_`, then normalize. */
export function makeId(...parts: (string | undefined | null)[]): string {
  return normalizeId(
    parts
      .filter((p): p is string => !!p)
      .map(stripEdge)
      .join("_"),
  );
}

/** Path without its final extension, POSIX separators (graphify `_file_stem`). */
export function fileStem(rel: string): string {
  const base = rel.split("/").pop() ?? "";
  if (!base) return "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? rel.slice(0, rel.length - (base.length - dot)) : rel;
}

export const fileNodeId = (rel: string) => makeId(fileStem(rel));

export const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
export const extname = (p: string) => {
  const b = basename(p);
  const i = b.lastIndexOf(".");
  return i > 0 ? b.slice(i) : "";
};

/** 12-hex SHA-1 of a name, appended to colliding declaration ids (`decl_salt`). */
export function declSalt(name: string): string {
  return new Bun.CryptoHasher("sha1").update(name).digest("hex").slice(0, 12);
}

/**
 * Per-file declaration id registry (graphify `DeclIdRegistry`): the first declaration keeps its id;
 * a different-kind declaration that normalizes alike (`class Foo` / `function foo`) is salted apart.
 */
export class DeclIds {
  private owners = new Map<string, { kind: string; name: string }>();
  private assigned = new Map<string, string>();
  private byName = new Map<string, Set<string>>();

  constructor(reserved: string[] = []) {
    for (const r of reserved) this.owners.set(r, { kind: "file", name: r });
  }

  resolve(nid: string, name: string, kind: string, taken: Set<string>): string {
    const key = `${kind}\0${nid}`;
    const prior = this.assigned.get(`${key}\0${name}`) ?? this.assigned.get(key);
    const owner = this.owners.get(nid);
    if (
      owner &&
      owner.kind === kind &&
      (owner.name === name || owner.name.replace(/^_+|_+$/g, "") !== name.replace(/^_+|_+$/g, ""))
    )
      return nid;
    if (!owner && !taken.has(nid)) {
      this.owners.set(nid, { kind, name });
      this.assigned.set(key, nid);
      this.index(kind, name, nid);
      return nid;
    }
    if (prior) return prior;
    if (owner && owner.kind !== "file" && owner.kind !== kind && owner.name === name) return nid;
    let candidate = makeId(nid, declSalt(name));
    for (let n = 2; taken.has(candidate) || this.owners.has(candidate); n++)
      candidate = makeId(makeId(nid, declSalt(name)), String(n));
    this.owners.set(candidate, { kind, name });
    this.assigned.set(owner?.kind === kind ? `${key}\0${name}` : key, candidate);
    this.index(kind, name, candidate);
    return candidate;
  }

  private index(kind: string, name: string, nid: string) {
    const k = `${kind}\0${normalizeId(name)}`;
    let s = this.byName.get(k);
    if (!s) this.byName.set(k, (s = new Set()));
    s.add(nid);
  }

  lookup(name: string, kinds = ["type", "fn", "var", "ns", "alias"]): string | undefined {
    const norm = normalizeId(name);
    const exact: string[] = [];
    for (const kind of kinds)
      for (const id of this.byName.get(`${kind}\0${norm}`) ?? [])
        if (this.owners.get(id)?.name === name) exact.push(id);
    if (exact.length === 1) return exact[0];
    for (const kind of kinds) {
      const ids = this.byName.get(`${kind}\0${norm}`);
      if (ids?.size) return ids.size === 1 ? [...ids][0] : undefined;
    }
    return undefined;
  }
}
