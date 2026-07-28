/**
 * StackBlitz `@webcontainer/snapshot` binary wire-format codec.
 *
 * The upstream format is NOT opaque. `@webcontainer/snapshot@0.1.0`
 * (`dist/index.js`) builds a plain tree and MessagePack-encodes it:
 *
 *   root      = { d: <dir-map> }                        // msgpack map
 *   dir-map   = { [name: string]: node }                // msgpack map
 *   node      = { d: <dir-map> }   (directory)
 *             | { f: { c: <bytes> } }   (file; `c` = msgpack bin)
 *
 * Symlinks / sockets / FIFOs / devices are rejected by the upstream
 * serializer (`throwIfUnsupported`); we mirror that on encode.
 *
 * We implement exactly the three msgpack types this format uses — map,
 * str (UTF-8), and bin — across every length class, so we can both DECODE
 * a genuine upstream snapshot and EMIT a byte-compatible one, WITHOUT
 * pulling `@msgpack/msgpack` into the shipped runtime. `@msgpack/msgpack`
 * and `@webcontainer/snapshot` are used only in tests, to prove
 * interop against the real encoder/decoder.
 *
 * Cross-checked in `tests/snapshot-interchange.test.ts`.
 */

import type { FileSystemTree } from './types';

// ---------------------------------------------------------------------------
// Minimal MessagePack primitives (map / str / bin only)
// ---------------------------------------------------------------------------

class ByteWriter {
  private buf = new Uint8Array(1024);
  private len = 0;
  private ensure(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
  u8(b: number): void {
    this.ensure(1);
    this.buf[this.len++] = b & 0xff;
  }
  u16(n: number): void {
    this.ensure(2);
    this.buf[this.len++] = (n >>> 8) & 0xff;
    this.buf[this.len++] = n & 0xff;
  }
  u32(n: number): void {
    this.ensure(4);
    this.buf[this.len++] = (n >>> 24) & 0xff;
    this.buf[this.len++] = (n >>> 16) & 0xff;
    this.buf[this.len++] = (n >>> 8) & 0xff;
    this.buf[this.len++] = n & 0xff;
  }
  bytes(b: Uint8Array): void {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }
  result(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

class ByteReader {
  pos = 0;
  constructor(private readonly buf: Uint8Array) {}
  private need(n: number): void {
    if (this.pos + n > this.buf.length) {
      throw new Error(
        `snapshot: truncated msgpack (need ${n} bytes at offset ${this.pos}, have ${this.buf.length})`
      );
    }
  }
  u8(): number {
    this.need(1);
    return this.buf[this.pos++];
  }
  u16(): number {
    this.need(2);
    const v = (this.buf[this.pos] << 8) | this.buf[this.pos + 1];
    this.pos += 2;
    return v >>> 0;
  }
  u32(): number {
    this.need(4);
    // Avoid the sign flip from `<<24` by multiplying the high byte.
    const v =
      this.buf[this.pos] * 0x1000000 +
      ((this.buf[this.pos + 1] << 16) |
        (this.buf[this.pos + 2] << 8) |
        this.buf[this.pos + 3]);
    this.pos += 4;
    return v >>> 0;
  }
  take(n: number): Uint8Array {
    this.need(n);
    const s = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return s;
  }
}

const utf8Encode = (s: string): Uint8Array => new TextEncoder().encode(s);
const utf8Decode = (b: Uint8Array): string => new TextDecoder().decode(b);

function writeStr(w: ByteWriter, s: string): void {
  const bytes = utf8Encode(s);
  const n = bytes.length;
  if (n < 32) w.u8(0xa0 | n); // fixstr
  else if (n < 0x100) {
    w.u8(0xd9);
    w.u8(n);
  } else if (n < 0x10000) {
    w.u8(0xda);
    w.u16(n);
  } else {
    w.u8(0xdb);
    w.u32(n);
  }
  w.bytes(bytes);
}

function writeBin(w: ByteWriter, b: Uint8Array): void {
  const n = b.length;
  if (n < 0x100) {
    w.u8(0xc4);
    w.u8(n);
  } else if (n < 0x10000) {
    w.u8(0xc5);
    w.u16(n);
  } else {
    w.u8(0xc6);
    w.u32(n);
  }
  w.bytes(b);
}

function writeMapHeader(w: ByteWriter, n: number): void {
  if (n < 16) w.u8(0x80 | n); // fixmap
  else if (n < 0x10000) {
    w.u8(0xde);
    w.u16(n);
  } else {
    w.u8(0xdf);
    w.u32(n);
  }
}

/** Decoded msgpack value: string, bytes, or an ordered map (plain object). */
type MsgValue = string | Uint8Array | { [k: string]: MsgValue };

function readValue(r: ByteReader): MsgValue {
  const b = r.u8();
  if ((b & 0x80) === 0) {
    // positive fixint — not part of the snapshot grammar, but harmless
    return String(b);
  }
  if ((b & 0xf0) === 0x80) return readMap(r, b & 0x0f); // fixmap
  if ((b & 0xe0) === 0xa0) return utf8Decode(r.take(b & 0x1f)); // fixstr
  switch (b) {
    case 0xc4:
      return r.take(r.u8()).slice(); // bin8 (copy off the backing buffer)
    case 0xc5:
      return r.take(r.u16()).slice(); // bin16
    case 0xc6:
      return r.take(r.u32()).slice(); // bin32
    case 0xd9:
      return utf8Decode(r.take(r.u8())); // str8
    case 0xda:
      return utf8Decode(r.take(r.u16())); // str16
    case 0xdb:
      return utf8Decode(r.take(r.u32())); // str32
    case 0xde:
      return readMap(r, r.u16()); // map16
    case 0xdf:
      return readMap(r, r.u32()); // map32
    default:
      throw new Error(
        `snapshot: unsupported msgpack type 0x${b.toString(16).padStart(2, '0')} at offset ${r.pos - 1}`
      );
  }
}

function readMap(r: ByteReader, entries: number): { [k: string]: MsgValue } {
  const out: { [k: string]: MsgValue } = {};
  for (let i = 0; i < entries; i++) {
    const key = readValue(r);
    if (typeof key !== 'string') {
      throw new Error('snapshot: non-string map key (not a valid snapshot)');
    }
    out[key] = readValue(r);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Snapshot tree <-> FileSystemTree
// ---------------------------------------------------------------------------

/**
 * Coerce a FileNode's `contents` (post-kernel-export it may be a plain UTF-8
 * string, or a `{ contents, encoding }` marker for binary) into raw bytes.
 */
function fileContentsToBytes(file: {
  contents?: string | Uint8Array;
  encoding?: string;
}): Uint8Array {
  const { contents, encoding } = file;
  if (contents == null) return new Uint8Array(0);
  if (contents instanceof Uint8Array) return contents;
  if (encoding === 'base64') return base64ToBytes(contents);
  if (encoding === 'hex') return hexToBytes(contents);
  return utf8Encode(contents);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.length % 2 === 0 ? hex : '0' + hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return out;
}

function isDirectoryNode(
  node: FileSystemTree[string]
): node is { directory: FileSystemTree } {
  return !!node && typeof node === 'object' && 'directory' in node;
}

/**
 * Encode a FileSystemTree into a StackBlitz-compatible binary snapshot
 * (msgpack). Symlink nodes are rejected exactly as the upstream serializer
 * rejects them (`Cannot serialize unsupported file type ... 'symbolic link'`).
 */
export function encodeSnapshot(tree: FileSystemTree): Uint8Array {
  const w = new ByteWriter();
  writeMapHeader(w, 1); // root = { d: <dir-map> }
  writeStr(w, 'd');
  writeDirMap(w, tree, '');
  return w.result();
}

function writeDirMap(w: ByteWriter, tree: FileSystemTree, prefix: string): void {
  const entries = Object.entries(tree);
  writeMapHeader(w, entries.length);
  for (const [name, node] of entries) {
    const path = prefix ? `${prefix}/${name}` : name;
    writeStr(w, name);
    if (isDirectoryNode(node)) {
      writeMapHeader(w, 1);
      writeStr(w, 'd');
      writeDirMap(w, node.directory, path);
      continue;
    }
    const file = (node as { file?: { symlink?: string; contents?: string | Uint8Array; encoding?: string } }).file;
    if (file && typeof file.symlink === 'string') {
      throw new Error(
        `Cannot serialize unsupported file type at '${path}': 'symbolic link'`
      );
    }
    // file node: { f: { c: <bytes> } }
    writeMapHeader(w, 1);
    writeStr(w, 'f');
    writeMapHeader(w, 1);
    writeStr(w, 'c');
    writeBin(w, fileContentsToBytes(file ?? {}));
  }
}

/**
 * Decode a StackBlitz binary snapshot (msgpack) into a FileSystemTree with
 * raw `Uint8Array` file contents. Throws on structurally-invalid input.
 */
export function decodeSnapshot(bytes: Uint8Array): FileSystemTree {
  const root = readValue(new ByteReader(bytes));
  if (typeof root === 'string' || root instanceof Uint8Array || !('d' in root)) {
    throw new Error(
      'mount(): input is not a valid @webcontainer/snapshot (missing root directory)'
    );
  }
  const dir = root.d;
  if (typeof dir === 'string' || dir instanceof Uint8Array) {
    throw new Error('mount(): invalid snapshot (root `d` is not a directory map)');
  }
  return snapDirToTree(dir);
}

function snapDirToTree(dirMap: { [k: string]: MsgValue }): FileSystemTree {
  const out: FileSystemTree = {};
  for (const [name, node] of Object.entries(dirMap)) {
    if (typeof node === 'string' || node instanceof Uint8Array) {
      throw new Error(`snapshot: entry '${name}' is neither a file nor a directory`);
    }
    if ('d' in node) {
      const sub = node.d;
      if (typeof sub === 'string' || sub instanceof Uint8Array) {
        throw new Error(`snapshot: directory '${name}' has a non-map body`);
      }
      out[name] = { directory: snapDirToTree(sub) };
    } else if ('f' in node) {
      const f = node.f;
      const c = typeof f === 'object' && !(f instanceof Uint8Array) ? f.c : undefined;
      out[name] = {
        file: { contents: c instanceof Uint8Array ? c : new Uint8Array(0) },
      };
    } else {
      throw new Error(`snapshot: entry '${name}' has neither 'd' nor 'f' tag`);
    }
  }
  return out;
}
