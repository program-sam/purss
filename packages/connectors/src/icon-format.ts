import { crc32 } from "node:zlib";

/** Image format checks without any decoder, so the API can verify stored icons cheaply. */

/** Largest file the API accepts and stores for one icon. */
export const MAX_ICON_BYTES = 64 * 1024;
/** The PNG kept beside an icon, for emails (mail clients can't show WebP): its largest side and file. */
export const MAIL_ICON_SIDE = 96;
export const MAX_MAIL_ICON_BYTES = 48 * 1024;

export type ImageFormat = "png" | "jpeg" | "gif" | "webp" | "avif" | "ico";

export function sniffImage(b: Uint8Array): ImageFormat | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "gif";
  if (b.length >= 16 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return "webp";
  if (b.length >= 12 && ascii(b, 4, 4) === "ftyp" && /^avi[fs]$/.test(ascii(b, 8, 4))) return "avif";
  if (b.length >= 22 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0 && (b[4]! | (b[5]! << 8)) > 0) return "ico";
  return null;
}

/** True when stored bytes really are a WebP image. The API checks this before storing an icon. */
export function isStoredIcon(b: Uint8Array): boolean {
  return b.length <= MAX_ICON_BYTES && sniffImage(b) === "webp";
}

/**
 * True when stored bytes are a PNG an email can carry: within the file cap, a signature, chunks that each pass their checksum and run from an IHDR
 * (a width and height of 1 to MAIL_ICON_SIDE, a colour type PNG has) through image data to the closing IEND with nothing after it. Nothing is
 * decoded, so a damaged pixel stream is not noticed here; the worker made the PNG.
 */
export function isMailIcon(b: Uint8Array): boolean {
  if (b.length > MAX_MAIL_ICON_BYTES || sniffImage(b) !== "png") return false;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let at = 8;
  let chunks = 0;
  let data = false;
  while (at + 12 <= b.length) {
    const length = view.getUint32(at);
    const type = ascii(b, at + 4, 4);
    const next = at + 12 + length;
    if (next > b.length || crc32(b.subarray(at + 4, at + 8 + length)) !== view.getUint32(at + 8 + length)) return false;
    if (chunks++ === 0) {
      if (type !== "IHDR" || length !== 13) return false;
      const width = view.getUint32(at + 8);
      const height = view.getUint32(at + 12);
      if (width < 1 || width > MAIL_ICON_SIDE || height < 1 || height > MAIL_ICON_SIDE || ![0, 2, 3, 4, 6].includes(b[at + 17]!)) return false;
    } else if (type === "IHDR") {
      return false;
    } else if (type === "IDAT") {
      data = true;
    }
    at = next;
    if (type === "IEND") return length === 0 && data && at === b.length;
  }
  return false;
}

/** Largest file the API accepts and stores for one copy of a cover. */
export const MAX_COVER_BYTES = 200 * 1024;

/** True when stored bytes really are a WebP image of a cover copy's size. */
export function isStoredCover(b: Uint8Array): boolean {
  return b.length > 0 && b.length <= MAX_COVER_BYTES && sniffImage(b) === "webp";
}

export function ascii(b: Uint8Array, at: number, len: number): string {
  return String.fromCharCode(...b.subarray(at, at + len));
}
