import sharp from "sharp";
import type { Sharp } from "sharp";
import { isMailIcon, MAIL_ICON_SIDE, MAX_ICON_BYTES, sniffImage } from "./icon-format.ts";

/**
 * Turns untrusted icon bytes into a small, freshly encoded square WebP. PNG, JPEG, GIF, WebP,
 * AVIF and ICO are decoded (libvips through sharp, which shrinks large JPEGs while decoding,
 * so 3000 px podcast artwork stays cheap), fitted into a square, scaled down and re-encoded:
 * nothing of the original file survives except its pixels. SVG and anything else is refused. A PNG of the same
 * pixels, at most MAIL_ICON_SIDE square, comes with it for emails, which cannot show WebP reliably.
 */

export const ICON_SIZE = 128;
const MAX_PIXELS = 16_000_000;
const MIN_SIDE = 16;
/** Wider or taller than this is a banner or a photo, not an icon. */
const MAX_ASPECT = 1.3;

// One image at a time on one thread, nothing cached: the worker runs with little memory.
sharp.cache(false);
sharp.concurrency(1);

/** `png`: the same icon for email, null when it could not be made (the WebP is still good). */
export type IconImage = { mime: "image/webp"; data: Buffer; width: number; height: number; png: Buffer | null };
export type IconRejection = "format" | "corrupt" | "toolarge" | "small" | "shape" | "empty";
export type NormalizeResult = ({ ok: true } & IconImage) | { ok: false; reason: IconRejection };

type Rgba = { width: number; height: number; data: Uint8Array };

export async function normalizeIcon(input: Uint8Array): Promise<NormalizeResult> {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const format = sniffImage(bytes);
  if (!format) return { ok: false, reason: "format" };
  let source: Buffer | Rgba | IconRejection = bytes;
  try {
    if (format === "ico") source = decodeIco(bytes);
  } catch {
    return { ok: false, reason: "corrupt" };
  }
  if (typeof source === "string") return { ok: false, reason: source };
  try {
    const open = () => Buffer.isBuffer(source)
      ? sharp(source, { limitInputPixels: MAX_PIXELS, animated: false, failOn: "error" })
      : sharp(Buffer.from((source as Rgba).data), { raw: { width: (source as Rgba).width, height: (source as Rgba).height, channels: 4 } });
    const meta = await open().metadata();
    // EXIF orientations 5–8 turn the picture a quarter; width and height swap.
    const turned = (meta.orientation ?? 1) >= 5;
    const width = turned ? meta.height : meta.width;
    const height = turned ? meta.width : meta.height;
    if (!width || !height) return { ok: false, reason: "corrupt" };
    if (width * height > MAX_PIXELS) return { ok: false, reason: "toolarge" };
    const shaped = checkShape(width, height);
    if (shaped) return { ok: false, reason: shaped };
    const side = Math.min(Math.max(width, height), ICON_SIZE);
    const { data, info } = await open().rotate().resize(side, side, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    if (!hasVisiblePixels(data)) return { ok: false, reason: "empty" };
    const out = await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).webp({ quality: 90, alphaQuality: 100, effort: 4 }).toBuffer();
    if (out.length > MAX_ICON_BYTES) return { ok: false, reason: "toolarge" };
    return { ok: true, mime: "image/webp", data: out, width: info.width, height: info.height, png: await mailPng(data, info.width) };
  } catch (error) {
    return { ok: false, reason: /pixel limit/i.test(String(error)) ? "toolarge" : "corrupt" };
  }
}

/**
 * The icon's pixels (a square of raw RGBA) as a PNG for email: scaled down to MAIL_ICON_SIDE when larger, never enlarged, transparency kept.
 * Full colour: 96 x 96 RGBA is under 38 KB even when nothing compresses, inside the cap. Null if encoding fails or the file fails the API's own check.
 */
async function mailPng(rgba: Buffer, side: number): Promise<Buffer | null> {
  try {
    let image = sharp(rgba, { raw: { width: side, height: side, channels: 4 } });
    if (side > MAIL_ICON_SIDE) image = image.resize(MAIL_ICON_SIDE, MAIL_ICON_SIDE);
    const out = await image.png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
    return isMailIcon(out) ? out : null;
  } catch {
    return null;
  }
}

/** How wide a shrunk picture is at most, and its WebP quality: plenty for a card or the reader, about a quarter of Instagram's own file. */
export const SHRUNK_WIDTH = 720;
const SHRUNK_QUALITY = 55;

/**
 * A kept picture made small: turned upright, at most SHRUNK_WIDTH wide (never enlarged), re-encoded as WebP, and only the
 * first frame of an animation. The original comes back when it is already the smaller file; null when the bytes don't decode.
 */
export async function shrinkPicture(input: Buffer): Promise<Buffer | null> {
  try {
    const out = await sharp(input, { limitInputPixels: MAX_PIXELS, animated: false, failOn: "error" })
      .rotate().resize({ width: SHRUNK_WIDTH, withoutEnlargement: true }).webp({ quality: SHRUNK_QUALITY, effort: 5 }).toBuffer();
    return out.length < input.length ? out : input;
  } catch {
    return null;
  }
}

/** The sides a cover's copies fit in: a row's or the player's thumbnail, and the item view's banner or a card, on a dense screen. */
export const COVER_SMALL = 160;
export const COVER_LARGE = 512;
/** Smaller than this is not a cover (a tracking pixel, a badge). */
const COVER_MIN_SIDE = 200;
/** Covers are square, a few as wide as a video; wider or taller than this is a strip. */
const COVER_MAX_ASPECT = 1.8;
/** Pictures whose sampled colours differ by less than this (of 255, on average) are one picture. */
const SAME_PICTURE = 6;

export type CoverResult = { found: true; small: Buffer; large: Buffer } | { found: false; reason: "show" | "unusable" };

/** A cover's two copies as WebP, or why it has none: it is the show's art again (`showArt`), or no picture a cover could be. */
export async function makeCover(input: Buffer, showArt: Buffer | null): Promise<CoverResult> {
  const format = sniffImage(input);
  if (!format || format === "ico") return { found: false, reason: "unusable" };
  try {
    const open = () => sharp(input, { limitInputPixels: MAX_PIXELS, animated: false, failOn: "error" });
    const { width, height } = await open().metadata();
    if (!width || !height || Math.min(width, height) < COVER_MIN_SIDE || Math.max(width, height) / Math.min(width, height) > COVER_MAX_ASPECT) return { found: false, reason: "unusable" };
    // Decoded once; everything else is made from the large copy's pixels.
    const { data, info } = await open().rotate().resize({ width: COVER_LARGE, height: COVER_LARGE, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#fff" }).toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
    const pixels = () => sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } });
    if (showArt && await samePicture(pixels(), sharp(showArt))) return { found: false, reason: "show" };
    const large = await pixels().webp({ quality: 72, effort: 6 }).toBuffer();
    const small = await pixels().resize({ width: COVER_SMALL, height: COVER_SMALL, fit: "inside" }).webp({ quality: 72, effort: 6 }).toBuffer();
    return { found: true, small, large };
  } catch {
    return { found: false, reason: "unusable" };
  }
}

async function samePicture(a: Sharp, b: Sharp): Promise<boolean> {
  const sample = (p: Sharp) => p.flatten({ background: "#fff" }).toColourspace("srgb").resize(16, 16, { fit: "fill" }).removeAlpha().raw().toBuffer();
  const [x, y] = [await sample(a), await sample(b)];
  if (x.length !== y.length) return false;
  let sum = 0;
  for (let i = 0; i < x.length; i++) sum += Math.abs(x[i]! - y[i]!);
  return sum / x.length < SAME_PICTURE;
}

function checkShape(width: number, height: number): IconRejection | null {
  if (Math.min(width, height) < MIN_SIDE) return "small";
  if (Math.max(width, height) / Math.min(width, height) > MAX_ASPECT) return "shape";
  return null;
}

/** ICO: pick the largest entry; entries hold either a whole PNG or a headerless BMP (DIB). */
function decodeIco(bytes: Buffer): Buffer | Rgba | IconRejection {
  const count = Math.min(bytes.readUInt16LE(4), 64);
  let best: { width: number; bpp: number; size: number; offset: number } | null = null;
  for (let i = 0; i < count; i++) {
    const at = 6 + i * 16;
    if (at + 16 > bytes.length) break;
    const entry = { width: bytes[at] || 256, bpp: bytes.readUInt16LE(at + 6), size: bytes.readUInt32LE(at + 8), offset: bytes.readUInt32LE(at + 12) };
    if (entry.offset + entry.size > bytes.length || entry.size < 16) continue;
    if (!best || entry.width > best.width || (entry.width === best.width && entry.bpp > best.bpp)) best = entry;
  }
  if (!best) return "corrupt";
  const data = bytes.subarray(best.offset, best.offset + best.size);
  return sniffImage(data) === "png" ? Buffer.from(data) : decodeDib(Buffer.from(data));
}

function decodeDib(d: Buffer): Rgba | IconRejection {
  const headerSize = d.readUInt32LE(0);
  if (headerSize < 40 || headerSize > d.length) return "corrupt";
  const width = d.readInt32LE(4);
  const height = Math.abs(d.readInt32LE(8)) / 2; // XOR image plus AND mask
  const bpp = d.readUInt16LE(14);
  const compression = d.readUInt32LE(16);
  if (width <= 0 || height <= 0 || width > 1024 || height > 1024 || !Number.isInteger(height)) return "corrupt";
  if (compression !== 0 && !(compression === 3 && bpp === 32)) return "format";
  if (![1, 4, 8, 24, 32].includes(bpp)) return "format";
  const paletteSize = bpp <= 8 ? (d.readUInt32LE(32) || 1 << bpp) : 0;
  const paletteAt = headerSize;
  const pixelsAt = paletteAt + paletteSize * 4;
  const stride = Math.ceil((width * bpp) / 32) * 4;
  const maskAt = pixelsAt + stride * height;
  const maskStride = Math.ceil(width / 32) * 4;
  if (maskAt > d.length) return "corrupt";
  const hasMask = maskAt + maskStride * height <= d.length;
  const out = new Uint8Array(width * height * 4);
  let anyAlpha = false;
  for (let y = 0; y < height; y++) {
    const row = pixelsAt + (height - 1 - y) * stride; // rows are stored bottom-up
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      let b: number, g: number, r: number, a = 255;
      if (bpp === 32) { b = d[row + x * 4]!; g = d[row + x * 4 + 1]!; r = d[row + x * 4 + 2]!; a = d[row + x * 4 + 3]!; if (a) anyAlpha = true; }
      else if (bpp === 24) { b = d[row + x * 3]!; g = d[row + x * 3 + 1]!; r = d[row + x * 3 + 2]!; }
      else {
        const bit = x * bpp;
        const idx = (d[row + (bit >> 3)]! >> (8 - bpp - (bit & 7))) & ((1 << bpp) - 1);
        const p = paletteAt + Math.min(idx, paletteSize - 1) * 4;
        b = d[p]!; g = d[p + 1]!; r = d[p + 2]!;
      }
      out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a;
    }
  }
  // The AND mask carries transparency unless a 32-bit image already has a real alpha channel.
  if (hasMask && !(bpp === 32 && anyAlpha)) {
    for (let y = 0; y < height; y++) {
      const row = maskAt + (height - 1 - y) * maskStride;
      for (let x = 0; x < width; x++) {
        const transparent = (d[row + (x >> 3)]! >> (7 - (x & 7))) & 1;
        out[(y * width + x) * 4 + 3] = transparent ? 0 : 255;
      }
    }
  }
  return { width, height, data: out };
}

function hasVisiblePixels(data: Uint8Array): boolean {
  for (let i = 3; i < data.length; i += 4) if (data[i]! > 16) return true;
  return false;
}
