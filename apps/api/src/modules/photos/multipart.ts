/**
 * Minimal deterministic multipart/form-data parser + real image
 * decoding for the dev-only local upload receiver (P2).
 *
 * - Extracts ONLY the `name="file"` part — never stores the envelope.
 * - Boundary recognition validates the COMPLETE MIME delimiter line:
 *   `--boundary` must start a line AND be terminated by optional
 *   transport padding + CRLF (open) or `--` + padding + CRLF/EOF
 *   (close). `--boundary--junk` and mid-content occurrences are data,
 *   never delimiters (P2-02).
 * - `validateImageBytes` performs ACTUAL bounded decoding: the local
 *   dev provider supports ONLY PNG — the one format decodable with
 *   available pure-JS tooling (pngjs, already a workspace dep).
 *   JPEG/WebP/GIF/HEIC/AVIF are explicitly rejected and documented;
 *   production Cloudinary behavior is untouched (it accepts its own
 *   supported set). Dimension and pixel-count bounds apply BEFORE
 *   decode so a hostile IHDR cannot force huge allocations.
 */

import { PNG } from 'pngjs';

export interface MultipartFilePart {
  data: Buffer;
  contentType: string;
  filename: string | null;
}

/** Extract the `name="file"` part from a multipart body, or null. */
export function parseMultipartFile(body: Buffer, contentType: string): MultipartFilePart | null {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (!boundaryMatch || !/multipart\/form-data/i.test(contentType)) return null;
  const marker = `--${boundaryMatch[1] ?? boundaryMatch[2]}`;
  if (marker.length < 4) return null;

  // latin1 maps bytes 1:1 to code points — binary-safe scanning.
  const raw = body.toString('latin1');

  // A delimiter is `--boundary` on a STRICT CRLF line (CRLF-framed
  // requests only): preceded by `\r\n` (or at offset 0) and its line
  // ends with `\r\n` (open) or `--` + padding + `\r\n`/EOF (close).
  // LF-only sequences inside binary content are data, never split.
  const delimAt = (pos: number): { kind: 'open' | 'close'; lineEnd: number } | null => {
    if (pos > 0 && !(raw[pos - 2] === '\r' && raw[pos - 1] === '\n')) return null;
    const tail = raw.slice(pos + marker.length);
    let i = 0;
    const closing = tail.startsWith('--');
    if (closing) i = 2;
    while (tail[i] === ' ' || tail[i] === '\t') i += 1; // transport padding
    if (tail[i] === '\r' && tail[i + 1] === '\n') {
      return { kind: closing ? 'close' : 'open', lineEnd: pos + marker.length + i + 2 };
    }
    if (closing && i >= tail.length) return { kind: 'close', lineEnd: raw.length };
    return null;
  };
  const delims: { pos: number; kind: 'open' | 'close'; lineEnd: number }[] = [];
  for (let i = raw.indexOf(marker); i !== -1; i = raw.indexOf(marker, i + marker.length)) {
    const delim = delimAt(i);
    if (delim) delims.push({ pos: i, ...delim });
  }

  for (let d = 0; d < delims.length; d += 1) {
    const delim = delims[d]!;
    if (delim.kind !== 'open') continue;
    const next = delims[d + 1];
    if (!next) return null;
    // Part content runs from the end of this delimiter line to the
    // `\r\n` immediately preceding the next delimiter (strict framing
    // guarantees that `\r\n` exists).
    const contentStart = delim.lineEnd;
    const contentEnd = next.pos - 2;
    if (contentEnd < contentStart) return null;
    const part = raw.slice(contentStart, contentEnd);

    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) continue;
    const headers = part.slice(0, headerEnd);
    if (!/content-disposition:\s*form-data\b/i.test(headers)) continue;
    if (!/name="file"/i.test(headers)) continue;
    return {
      data: Buffer.from(part.slice(headerEnd + 4), 'latin1'),
      contentType:
        /content-type:\s*([^\r\n]+)/i.exec(headers)?.[1]?.trim() ?? 'application/octet-stream',
      filename: /filename="([^"]*)"/i.exec(headers)?.[1] ?? null,
    };
  }
  return null;
}

/* ---------------------------------------------------------------- */
/* Structural image validation                                       */
/* ---------------------------------------------------------------- */

/** PNG CRC32 (ITU V.42 polynomial) — exported for deterministic tests. */
export const crc32 = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return (buf: Buffer | Uint8Array): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = table[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
})();

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Decode bounds — checked BEFORE pixel decode so a hostile IHDR cannot force huge allocs. */
const MAX_PNG_DIM = 8192;
const MAX_PNG_PIXELS = 16_777_216; // 4096² → ≤ 64 MiB of RGBA

/** colorType → allowed bit depths (PNG spec). */
const PNG_BIT_DEPTHS: Record<number, readonly number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

/**
 * CRC-verified PNG container walk — returns IHDR `{width,height}` or
 * null. Structure alone does NOT prove decodability; the real decode
 * happens in `validateImageBytes`.
 */
function parsePng(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 8 + 25 + 12 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  let off = 8;
  let seenIhdr = false;
  let seenIdat = false;
  let width = 0;
  let height = 0;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    if (len > 0x7fffffff) return null;
    const type = buf.toString('latin1', off + 4, off + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return null;
    const dataEnd = off + 8 + len;
    if (dataEnd + 4 > buf.length) return null; // truncated chunk
    if (crc32(buf.subarray(off + 4, dataEnd)) !== buf.readUInt32BE(dataEnd)) {
      return null; // corrupt chunk
    }
    if (type === 'IHDR') {
      // pngjs 3.4.0 decodes the LAST IHDR it sees — a duplicate would
      // let a hostile second IHDR bypass the dimension bounds checked
      // here. Reject on sight so the checked dims are the decoded dims.
      if (seenIhdr || len !== 13) return null;
      width = buf.readUInt32BE(off + 8);
      height = buf.readUInt32BE(off + 12);
      const bitDepth = buf[off + 16]!;
      const colorType = buf[off + 17]!;
      // compression and filter methods must be 0; interlace 0/1
      if (buf[off + 18] !== 0 || buf[off + 19] !== 0 || (buf[off + 20] ?? 2) > 1) {
        return null;
      }
      if (!PNG_BIT_DEPTHS[colorType]?.includes(bitDepth)) return null;
      seenIhdr = true;
    } else if (!seenIhdr) {
      return null; // IHDR must be the first chunk
    }
    if (type === 'IDAT') seenIdat = true;
    off = dataEnd + 4;
    if (type === 'IEND') {
      // IHDR+IDAT are the minimum for ANY pixel stream — IHDR+IEND
      // alone parses cleanly but cannot decode (P2-01).
      return seenIhdr && seenIdat && off === buf.length ? { width, height } : null;
    }
  }
  return null; // no IEND
}

/** Magic-byte sniffing — used for the GET content type only. */
export function sniffImageMime(buf: Buffer): string | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) return 'image/png';
  if (
    buf.length >= 12 &&
    buf.toString('latin1', 0, 4) === 'RIFF' &&
    buf.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString('latin1', 0, 6))) {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf.toString('latin1', 4, 8) === 'ftyp' &&
    /^(heic|heix|mif1|msf1|avif|avis)$/.test(buf.toString('latin1', 8, 12))
  ) {
    return buf.toString('latin1', 8, 12).startsWith('avi') ? 'image/avif' : 'image/heic';
  }
  return null;
}

/**
 * Real decodability check: the dev provider accepts PNG ONLY — every
 * byte must survive an actual `pngjs` pixel decode. Dimension and
 * pixel-count bounds are enforced before allocating the RGBA buffer.
 * All other formats (even structurally plausible ones — SOI+EOI JPEG,
 * header+trailer GIF, empty VP8X, ftyp-only BMFF) are rejected:
 * structural validity was never decodability (P2-01).
 */
export function validateImageBytes(buf: Buffer): string | null {
  const meta = parsePng(buf);
  if (!meta) return null;
  const { width, height } = meta;
  if (
    width < 1 ||
    height < 1 ||
    width > MAX_PNG_DIM ||
    height > MAX_PNG_DIM ||
    width * height > MAX_PNG_PIXELS
  ) {
    return null;
  }
  try {
    const decoded = PNG.sync.read(buf); // throws on ANY undecodable content
    if (decoded.width !== width || decoded.height !== height) return null;
    if (decoded.data.length !== width * height * 4) return null;
  } catch {
    return null;
  }
  return 'image/png';
}
