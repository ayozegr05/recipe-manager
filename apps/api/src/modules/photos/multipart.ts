/**
 * Minimal deterministic multipart/form-data parser + structural image
 * validation for the dev-only local upload receiver (P2-01).
 *
 * - Extracts ONLY the `name="file"` part — never stores the envelope.
 * - Boundary recognition follows MIME delimiter lines: `--boundary`
 *   must start a line (offset 0 or preceded by LF) AND be followed by
 *   CRLF or `--`. Boundary-like bytes inside binary content are never
 *   treated as delimiters (P2 multipart binary preservation).
 * - `validateImageBytes` performs a structural parse of the container
 *   (PNG chunk walk + CRC32, JPEG marker/entropy walk to EOI, WebP
 *   RIFF chunk consistency, GIF trailer, ISO-BMFF box walk) — magic
 *   bytes alone are NOT accepted (P2). Single O(n) pass, no decode
 *   buffers: resource use is bounded by the existing 12mb cap.
 */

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

  // A delimiter is `--boundary` AT A LINE START followed by CRLF
  // (more parts) or `--` (closing). Everything else — including the
  // same byte sequence inside file content — is data, never split.
  const delimKind = (pos: number): 'open' | 'close' | null => {
    if (pos > 0 && raw[pos - 1] !== '\n') return null;
    const after = raw.slice(pos + marker.length, pos + marker.length + 2);
    if (after.startsWith('--')) return 'close';
    if (after === '\r\n' || after[0] === '\n') return 'open';
    return null;
  };
  const delims: { pos: number; kind: 'open' | 'close' }[] = [];
  for (let i = raw.indexOf(marker); i !== -1; i = raw.indexOf(marker, i + marker.length)) {
    const kind = delimKind(i);
    if (kind) delims.push({ pos: i, kind });
  }

  for (let d = 0; d < delims.length; d += 1) {
    const delim = delims[d]!;
    if (delim.kind !== 'open') continue;
    const next = delims[d + 1];
    if (!next) return null;
    // Part content runs from the end of this delimiter's line break to
    // the line break immediately preceding the next delimiter.
    const eolLen = raw[delim.pos + marker.length] === '\r' ? 2 : 1;
    const contentStart = delim.pos + marker.length + eolLen;
    const prevEolLen = raw[next.pos - 2] === '\r' ? 2 : 1;
    const contentEnd = next.pos - prevEolLen;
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

/** Full PNG container walk: IHDR first, every chunk CRC-verified, IEND last, exact end. */
function isValidPng(buf: Buffer): boolean {
  if (buf.length < 8 + 12 + 12 || !buf.subarray(0, 8).equals(PNG_SIG)) return false;
  let off = 8;
  let seenIhdr = false;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    if (len > 0x7fffffff) return false;
    const type = buf.toString('latin1', off + 4, off + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return false;
    const dataEnd = off + 8 + len;
    if (dataEnd + 4 > buf.length) return false; // truncated chunk
    if (crc32(buf.subarray(off + 4, dataEnd)) !== buf.readUInt32BE(dataEnd)) {
      return false; // corrupt chunk
    }
    if (!seenIhdr) {
      if (type !== 'IHDR') return false;
      seenIhdr = true;
    }
    off = dataEnd + 4;
    if (type === 'IEND') return seenIhdr && off === buf.length;
  }
  return false; // no IEND
}

/** JPEG marker + entropy walk: SOI, well-formed segments, SOS scan data, must reach EOI at EOF. */
function isValidJpeg(buf: Buffer): boolean {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return false;
  let off = 2;
  while (off + 1 < buf.length) {
    if (buf[off] !== 0xff) return false; // marker expected between segments
    const marker = buf[off + 1]!;
    if (marker === 0xd9) return off + 2 === buf.length; // EOI must end the file
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      off += 2; // standalone markers carry no length
      continue;
    }
    if (off + 4 > buf.length) return false;
    const segLen = buf.readUInt16BE(off + 2);
    if (segLen < 2) return false;
    if (marker === 0xda) {
      // SOS — entropy-coded data runs until the next REAL marker
      // (FF00 is stuffed data, FFD0-D7 are restart points).
      off += 2 + segLen;
      while (off + 1 < buf.length) {
        if (buf[off] !== 0xff) {
          off += 1;
          continue;
        }
        const m = buf[off + 1]!;
        if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) {
          off += 2; // stuffed byte / restart marker
          continue;
        }
        break; // real marker — outer loop re-handles it (next SOS, DNL, EOI…)
      }
      continue;
    }
    off += 2 + segLen;
  }
  return false; // ran out of bytes without EOI → truncated
}

/** WebP: RIFF container length must match exactly and chunks must be well-formed. */
function isValidWebp(buf: Buffer): boolean {
  if (buf.length < 12 || buf.readUInt32LE(4) !== buf.length - 8) return false;
  let off = 12;
  let image = false;
  while (off + 8 <= buf.length) {
    const fourcc = buf.toString('latin1', off, off + 4);
    const len = buf.readUInt32LE(off + 4);
    const end = off + 8 + len + (len % 2); // chunks are 2-byte aligned
    if (end > buf.length) return false;
    if (fourcc === 'VP8 ' || fourcc === 'VP8L' || fourcc === 'VP8X') image = true;
    off = end;
  }
  return image && off === buf.length;
}

/** GIF: header + mandatory 0x3B trailer as the final byte (catches truncation). */
function isValidGif(buf: Buffer): boolean {
  return buf.length > 13 && buf[buf.length - 1] === 0x3b;
}

/** ISO-BMFF (HEIC/AVIF): box walk — ftyp must be first, sizes must tile exactly. */
function isValidIsoBmff(buf: Buffer): boolean {
  let off = 0;
  let seenFtyp = false;
  while (off + 8 <= buf.length) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    if (!/^[A-Za-z0-9 ]{4}$/.test(type)) return false;
    if (size === 1) {
      if (off + 16 > buf.length) return false;
      size = Number(buf.readBigUInt64BE(off + 8));
    } else if (size === 0) {
      size = buf.length - off; // box extends to EOF
    }
    if (size < 8 || off + size > buf.length) return false;
    if (off === 0) {
      if (type !== 'ftyp') return false;
      seenFtyp = true;
    }
    off += size;
  }
  return seenFtyp && off === buf.length;
}

/** Magic-byte sniffing — used for the GET content type. */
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
 * Sniffed mime + structural container validation — magic bytes alone
 * do not establish that the payload is a decodable image (P2). Returns
 * the mime on success, null on any structural failure.
 */
export function validateImageBytes(buf: Buffer): string | null {
  const mime = sniffImageMime(buf);
  if (!mime) return null;
  switch (mime) {
    case 'image/png':
      return isValidPng(buf) ? mime : null;
    case 'image/jpeg':
      return isValidJpeg(buf) ? mime : null;
    case 'image/webp':
      return isValidWebp(buf) ? mime : null;
    case 'image/gif':
      return isValidGif(buf) ? mime : null;
    default:
      return isValidIsoBmff(buf) ? mime : null; // heic/avif
  }
}
