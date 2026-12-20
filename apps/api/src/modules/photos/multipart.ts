/**
 * Minimal deterministic multipart/form-data parser for the dev-only
 * local upload receiver (P2-01). Extracts the `file` field's bytes —
 * never stores the raw envelope. No streaming, no dependencies: the
 * body is already a bounded Buffer (express.raw 15mb).
 */

export interface MultipartFilePart {
  data: Buffer;
  contentType: string;
  filename: string | null;
}

/** Extract the `name="file"` part from a multipart body, or null. */
export function parseMultipartFile(body: Buffer, contentType: string): MultipartFilePart | null {
  const header = /multipart\/form-data\b[^;]*(?:;\s*[^=]+=(?:"([^"]*)"|([^;\s]+)))*/i.exec(
    contentType,
  );
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (!header || !boundaryMatch) return null;
  const boundary = `--${boundaryMatch[1] ?? boundaryMatch[2]}`;
  if (boundary.length < 4) return null;

  // latin1 maps bytes 1:1 to code points — binary-safe splitting.
  const raw = body.toString('latin1');
  for (const part of raw.split(boundary)) {
    if (part.startsWith('--')) break; // closing delimiter
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) continue;
    const headers = part.slice(0, headerEnd);
    if (!/content-disposition:\s*form-data\b/i.test(headers)) continue;
    if (!/name="file"/i.test(headers)) continue;
    let data = part.slice(headerEnd + 4);
    if (data.endsWith('\r\n')) data = data.slice(0, -2);
    const ct = /content-type:\s*([^\r\n]+)/i.exec(headers)?.[1]?.trim();
    const filename = /filename="([^"]*)"/i.exec(headers)?.[1];
    return {
      data: Buffer.from(data, 'latin1'),
      contentType: ct ?? 'application/octet-stream',
      filename: filename ?? null,
    };
  }
  return null;
}

/** Magic-byte image sniffing — the stored bytes' real content type. */
export function sniffImageMime(buf: Buffer): string | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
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
