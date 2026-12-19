/** `string_decoder`, and the decoding behind every `setEncoding()`. */
import { wrapAsBuffer } from './buffer.js';

/** Decodes text that arrives in pieces; call with null at the end for what is left over. */
export function chunkDecoder(encoding: string): (bytes: Uint8Array | null) => string {
  const enc = encoding.toLowerCase();
  if (enc === 'base64' || enc === 'base64url') {
    // Three bytes make four characters: keep the remainder for the next chunk.
    let rest = new Uint8Array(0);
    return (bytes) => {
      const all = new Uint8Array(rest.length + (bytes?.length ?? 0));
      all.set(rest);
      if (bytes) all.set(bytes, rest.length);
      const take = bytes ? all.length - (all.length % 3) : all.length;
      rest = all.slice(take);
      return wrapAsBuffer(all.slice(0, take)).toString(enc);
    };
  }
  if (enc === 'hex' || enc === 'latin1' || enc === 'binary' || enc === 'ascii') {
    return (bytes) => (bytes ? wrapAsBuffer(bytes.slice()).toString(enc) : '');
  }
  const wide = enc === 'ucs2' || enc === 'ucs-2' || enc === 'utf16le' || enc === 'utf-16le';
  const text = new TextDecoder(wide ? 'utf-16le' : 'utf-8', { ignoreBOM: true });
  // Node drops an odd last byte of UTF-16 and shows a cut-off UTF-8 character as U+FFFD.
  return (bytes) => {
    if (bytes) return text.decode(bytes, { stream: true });
    const rest = text.decode();
    return wide ? '' : rest;
  };
}

const ENCODINGS: Record<string, string> = {
  utf8: 'utf8', 'utf-8': 'utf8', ucs2: 'utf16le', 'ucs-2': 'utf16le', utf16le: 'utf16le', 'utf-16le': 'utf16le',
  latin1: 'latin1', binary: 'latin1', base64: 'base64', base64url: 'base64url', hex: 'hex', ascii: 'ascii',
};

export interface StringDecoder {
  encoding: string;
  write(buf?: Uint8Array | string | null): string;
  end(buf?: Uint8Array | string | null): string;
  text(buf: Uint8Array, offset?: number): string;
}
type State = StringDecoder & { decodeChunk: (bytes: Uint8Array | null) => string };

/**
 * A function rather than a class: iconv-lite (inside raw-body, so behind
 * every Next.js API route) calls `StringDecoder.call(this, encoding)` and
 * takes over the prototype.
 */
export const StringDecoder = function StringDecoder(this: State | undefined, encoding?: string): unknown {
  if (this === undefined || this === null || (this as unknown) === globalThis) return new (StringDecoder as unknown as new (e?: string) => unknown)(encoding);
  const known = ENCODINGS[String(encoding || 'utf8').toLowerCase()];
  if (!known) throw Object.assign(new TypeError(`Unknown encoding: ${String(encoding)}`), { code: 'ERR_UNKNOWN_ENCODING' });
  this.encoding = known;
  Object.defineProperty(this, 'decodeChunk', { value: chunkDecoder(known), configurable: true, writable: true });
  return undefined;
} as unknown as { new (encoding?: string): StringDecoder; (this: unknown, encoding?: string): void; prototype: StringDecoder };

StringDecoder.prototype.write = function (this: State, buf): string {
  if (typeof buf === 'string') return buf;
  return buf === null || buf === undefined ? '' : this.decodeChunk(buf);
};
StringDecoder.prototype.end = function (this: State, buf): string {
  return this.write(buf) + this.decodeChunk(null);
};
StringDecoder.prototype.text = function (this: State, buf, offset = 0): string {
  return this.write(buf.subarray(offset));
};
