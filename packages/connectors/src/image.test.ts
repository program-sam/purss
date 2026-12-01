import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { crc32 } from "node:zlib";
import { isMailIcon, isStoredCover, isStoredIcon, MAX_MAIL_ICON_BYTES, sniffImage } from "./icon-format.ts";
import { COVER_LARGE, COVER_SMALL, makeCover, normalizeIcon } from "./image.ts";

const solid = (width: number, height: number, format: "png" | "jpeg" | "gif" | "webp", alpha = 1) =>
  sharp({ create: { width, height, channels: 4, background: { r: 200, g: 40, b: 40, alpha } } })[format]().toBuffer();

async function pixel(webp: Buffer, x: number, y: number): Promise<number[]> {
  const { data, info } = await sharp(webp).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * 4;
  return [...data.subarray(i, i + 4)];
}

/** An ICO holding one 32-bit BMP entry: top half red, bottom half blue, left column transparent. */
function bmpIco(size: number): Buffer {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); header.writeInt32LE(size, 4); header.writeInt32LE(size * 2, 8);
  header.writeUInt16LE(1, 12); header.writeUInt16LE(32, 14);
  const pixels = Buffer.alloc(size * size * 4);
  for (let row = 0; row < size; row++) {
    const y = size - 1 - row; // stored bottom-up
    for (let x = 0; x < size; x++) {
      const o = (row * size + x) * 4;
      const red = y < size / 2;
      pixels[o] = red ? 0 : 255; pixels[o + 1] = 0; pixels[o + 2] = red ? 255 : 0; pixels[o + 3] = x === 0 ? 0 : 255;
    }
  }
  const mask = Buffer.alloc(Math.ceil(size / 32) * 4 * size);
  const image = Buffer.concat([header, pixels, mask]);
  const dir = Buffer.alloc(6 + 16);
  dir.writeUInt16LE(1, 2); dir.writeUInt16LE(1, 4);
  dir[6] = size; dir[7] = size; dir.writeUInt16LE(1, 10); dir.writeUInt16LE(32, 12);
  dir.writeUInt32LE(image.length, 14); dir.writeUInt32LE(22, 18);
  return Buffer.concat([dir, image]);
}

function pngIco(png: Buffer): Buffer {
  const dir = Buffer.alloc(22);
  dir.writeUInt16LE(1, 2); dir.writeUInt16LE(1, 4);
  dir.writeUInt16LE(1, 10); dir.writeUInt16LE(32, 12);
  dir.writeUInt32LE(png.length, 14); dir.writeUInt32LE(22, 18);
  return Buffer.concat([dir, png]);
}

test("large artwork in every raster format becomes a 128 px WebP the API accepts", async () => {
  for (const format of ["png", "jpeg", "gif", "webp"] as const) {
    const r = await normalizeIcon(await solid(900, 900, format));
    assert.ok(r.ok, format);
    assert.equal(r.mime, "image/webp");
    assert.equal(r.width, 128);
    assert.equal(r.height, 128);
    assert.ok(isStoredIcon(r.data), `${format} output is a small WebP`);
  }
});

test("3000 px podcast artwork decodes within the worker's memory budget", async () => {
  const art = await sharp({ create: { width: 3000, height: 3000, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 60 } } }).jpeg({ quality: 92 }).toBuffer();
  global.gc?.();
  const before = process.memoryUsage().rss;
  const r = await normalizeIcon(art);
  assert.ok(r.ok);
  assert.equal(r.width, 128);
  assert.ok(process.memoryUsage().rss - before < 120 * 1024 * 1024, "decoding stays well under the 192 MB container limit");
});

test("small icons are kept at their size, never enlarged", async () => {
  const r = await normalizeIcon(await solid(32, 32, "png"));
  assert.ok(r.ok);
  assert.equal(r.width, 32);
});

test("nearly square logos are fitted with transparent padding, not cropped", async () => {
  const r = await normalizeIcon(await solid(120, 100, "png"));
  assert.ok(r.ok);
  assert.equal(r.width, 120);
  assert.equal(r.height, 120);
  assert.equal((await pixel(r.data, 60, 2))[3], 0, "padding above the logo is transparent");
  assert.ok((await pixel(r.data, 60, 60))[3]! > 240, "the logo itself is intact");
});

test("banners, tiny images, blank images, SVG and non-images are refused", async () => {
  assert.deepEqual(await normalizeIcon(await solid(600, 200, "png")), { ok: false, reason: "shape" });
  assert.deepEqual(await normalizeIcon(await solid(12, 12, "png")), { ok: false, reason: "small" });
  assert.deepEqual(await normalizeIcon(await solid(64, 64, "png", 0)), { ok: false, reason: "empty" });
  assert.deepEqual(await normalizeIcon(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), { ok: false, reason: "format" });
  assert.deepEqual(await normalizeIcon(Buffer.from("<!doctype html><title>Forbidden</title>")), { ok: false, reason: "format" });
  const png = await solid(64, 64, "png");
  assert.deepEqual(await normalizeIcon(png.subarray(0, 60)), { ok: false, reason: "corrupt" }, "a truncated PNG");
});

test("a PNG declaring a huge canvas is refused before it is decoded", async () => {
  const png = Buffer.from(await solid(16, 16, "png"));
  png.writeUInt32BE(20_000, 16); // IHDR width
  png.writeUInt32BE(20_000, 20); // IHDR height
  const r = await normalizeIcon(png);
  assert.equal(r.ok, false);
});

test("ICO files: BMP entries keep their colours, orientation and alpha; PNG entries are decoded too", async () => {
  const r = await normalizeIcon(bmpIco(32));
  assert.ok(r.ok);
  assert.equal(r.width, 32);
  const top = await pixel(r.data, 16, 4);
  const bottom = await pixel(r.data, 16, 28);
  assert.ok(top[0]! > 200 && top[2]! < 60, `top is red (${top})`);
  assert.ok(bottom[2]! > 200 && bottom[0]! < 60, `bottom is blue (${bottom})`);
  assert.equal((await pixel(r.data, 0, 16))[3], 0, "the transparent column stays transparent");

  const p = await normalizeIcon(pngIco(await solid(48, 48, "png")));
  assert.ok(p.ok);
  assert.equal(p.width, 48);
});

test("only WebP passes the API's stored-icon check", async () => {
  assert.equal(isStoredIcon(await solid(32, 32, "png")), false);
  assert.equal(isStoredIcon(await solid(32, 32, "webp")), true);
  assert.equal(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 ")), "webp");
  assert.equal(isStoredIcon(Buffer.alloc(70_000)), false);
});

// ---------- the PNG that goes beside an icon, for emails

async function mailPngOf(input: Buffer): Promise<{ png: Buffer; meta: { format?: string; width?: number; height?: number } }> {
  const r = await normalizeIcon(input);
  assert.ok(r.ok && r.png, "the icon comes with a PNG");
  assert.ok(isMailIcon(r.png), "the API's own check accepts it");
  return { png: r.png, meta: await sharp(r.png).metadata() };
}

test("every raster format gets a real PNG of at most 96 px beside its WebP, and a WebP that is already small is not enlarged", async () => {
  for (const format of ["png", "jpeg", "gif", "webp"] as const) {
    const { png, meta } = await mailPngOf(await solid(900, 900, format));
    assert.deepEqual([meta.format, meta.width, meta.height], ["png", 96, 96], format);
    assert.ok(png.length < MAX_MAIL_ICON_BYTES);
  }
  const lossless = await sharp({ create: { width: 300, height: 300, channels: 4, background: { r: 10, g: 120, b: 200, alpha: 1 } } }).webp({ lossless: true }).toBuffer();
  assert.equal((await mailPngOf(lossless)).meta.width, 96);
  for (const side of [16, 32, 96]) assert.equal((await mailPngOf(await solid(side, side, "png"))).meta.width, side, `${side} px stays ${side} px`);
  assert.equal((await mailPngOf(await solid(97, 97, "png"))).meta.width, 96);
});

test("the PNG shows the same picture as the WebP: colours, a transparent half and the padding of a nearly square logo", async () => {
  const rgba = Buffer.alloc(400 * 400 * 4);
  for (let i = 0; i < 400 * 400; i++) rgba.set(i % 400 < 200 ? [255, 0, 0, 0] : [0, 0, 255, 255], i * 4); // the left half is transparent
  const half = await sharp(rgba, { raw: { width: 400, height: 400, channels: 4 } }).png().toBuffer();
  const { png } = await mailPngOf(half);
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)];
  assert.equal(at(10, 48)[3], 0, "the transparent half stays transparent in the PNG");
  assert.deepEqual(at(80, 48), [0, 0, 255, 255]);

  const padded = (await mailPngOf(await solid(120, 100, "png"))).png;
  const raw = await sharp(padded).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(raw.info.width, 96);
  assert.equal(raw.data[(2 * 96 + 48) * 4 + 3], 0, "padding above the logo is transparent");
  assert.ok(raw.data[(48 * 96 + 48) * 4 + 3]! > 240, "the logo itself is intact");
});

test("ICO files and photographic artwork also get a PNG within the cap", async () => {
  assert.equal((await mailPngOf(bmpIco(32))).meta.width, 32);
  assert.equal((await mailPngOf(pngIco(await solid(48, 48, "png")))).meta.width, 48);
  // Noise does not compress: the worst case for a 96 px RGBA PNG is still under the cap.
  const noise = await sharp({ create: { width: 128, height: 128, channels: 4, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 90 } } }).png().toBuffer();
  const { png, meta } = await mailPngOf(noise);
  assert.equal(meta.width, 96);
  assert.ok(png.length <= MAX_MAIL_ICON_BYTES, `${png.length} bytes`);
});

test("an image that is refused has no PNG either, and a missing or empty input is refused", async () => {
  for (const input of [await solid(600, 200, "png"), await solid(12, 12, "png"), await solid(64, 64, "png", 0), Buffer.from("<svg/>"), Buffer.alloc(0)]) {
    const r = await normalizeIcon(input);
    assert.equal(r.ok, false);
    assert.equal("png" in r, false);
  }
});

/** A PNG chunk: length, type, data, checksum. */
function chunk(type: string, data: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
/** The chunk with its last checksum byte changed. */
const brokenCrc = (c: Buffer) => { const out = Buffer.from(c); out.writeUInt8(out.readUInt8(out.length - 1) ^ 1, out.length - 1); return out; };
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ihdr = (width: number, height: number, colour = 6) => {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(width, 0); d.writeUInt32BE(height, 4); d[8] = 8; d[9] = colour;
  return chunk("IHDR", d);
};

test("the API's PNG check wants the signature, an IHDR within 96 px, image data and a closing IEND, with every checksum right", async () => {
  const good = Buffer.concat([SIGNATURE, ihdr(96, 96), chunk("IDAT", Buffer.from("x")), chunk("IEND")]);
  assert.equal(isMailIcon(good), true, "a minimal well-formed file");
  assert.equal(isMailIcon(await sharp({ create: { width: 40, height: 40, channels: 3, background: "#fff" } }).png().toBuffer()), true, "a real PNG");

  const bad: Record<string, Buffer> = {
    "a WebP": await solid(32, 32, "webp"),
    "a JPEG": await solid(32, 32, "jpeg"),
    "empty": Buffer.alloc(0),
    "only a signature": SIGNATURE,
    "a forged header: right signature, no chunks after it": Buffer.concat([SIGNATURE, Buffer.alloc(64)]),
    "a header whose checksum does not match": Buffer.concat([SIGNATURE, brokenCrc(ihdr(96, 96)), chunk("IDAT", Buffer.from("x")), chunk("IEND")]),
    "a width past 96": Buffer.concat([SIGNATURE, ihdr(97, 96), chunk("IDAT", Buffer.from("x")), chunk("IEND")]),
    "a height past 96": Buffer.concat([SIGNATURE, ihdr(96, 4000), chunk("IDAT", Buffer.from("x")), chunk("IEND")]),
    "a zero width": Buffer.concat([SIGNATURE, ihdr(0, 96), chunk("IDAT", Buffer.from("x")), chunk("IEND")]),
    "a colour type PNG does not have": Buffer.concat([SIGNATURE, ihdr(96, 96, 5), chunk("IDAT", Buffer.from("x")), chunk("IEND")]),
    "no image data": Buffer.concat([SIGNATURE, ihdr(96, 96), chunk("IEND")]),
    "no IEND (cut off)": Buffer.concat([SIGNATURE, ihdr(96, 96), chunk("IDAT", Buffer.from("x"))]),
    "bytes after IEND": Buffer.concat([SIGNATURE, ihdr(96, 96), chunk("IDAT", Buffer.from("x")), chunk("IEND"), Buffer.from("<script>")]),
    "IHDR not first": Buffer.concat([SIGNATURE, chunk("tEXt", Buffer.from("a\0b")), ihdr(96, 96), chunk("IDAT", Buffer.from("x")), chunk("IEND")]),
    "a second IHDR": Buffer.concat([SIGNATURE, ihdr(96, 96), ihdr(96, 96), chunk("IDAT", Buffer.from("x")), chunk("IEND")]),
    "a chunk longer than the file": Buffer.concat([SIGNATURE, ihdr(96, 96), Buffer.from([0x7f, 0xff, 0xff, 0xff]), Buffer.from("IDAT")]),
    "a file over 48 KB": Buffer.concat([SIGNATURE, ihdr(96, 96), chunk("IDAT", Buffer.alloc(MAX_MAIL_ICON_BYTES)), chunk("IEND")]),
  };
  for (const [name, bytes] of Object.entries(bad)) assert.equal(isMailIcon(bytes), false, name);
  const real = await sharp({ create: { width: 40, height: 40, channels: 3, background: "#fff" } }).png().toBuffer();
  assert.equal(isMailIcon(real.subarray(0, real.length - 3)), false, "a real PNG with its end cut off");
  assert.equal(isMailIcon(await sharp({ create: { width: 200, height: 200, channels: 3, background: "#fff" } }).png().toBuffer()), false, "a real PNG larger than 96 px");
});

const picture = (width: number, height: number, hue: number) => sharp(Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="hsl(${hue},70%,50%)"/><circle cx="30%" cy="40%" r="20%" fill="#fff"/><rect x="60%" y="60%" width="30%" height="30%" fill="#111"/></svg>`));

test("a cover becomes two small WebP copies in its own proportions, never enlarged", async () => {
  const r = await makeCover(await picture(1400, 1400, 20).png().toBuffer(), null);
  assert.ok(r.found && isStoredCover(r.small) && isStoredCover(r.large));
  assert.deepEqual([(await sharp(r.small).metadata()).width, (await sharp(r.large).metadata()).width], [COVER_SMALL, COVER_LARGE]);
  const wide = await makeCover(await picture(1280, 720, 20).jpeg().toBuffer(), null);
  assert.ok(wide.found);
  assert.equal((await sharp(wide.large).metadata()).height, 288);
  const little = await makeCover(await picture(300, 300, 20).png().toBuffer(), null);
  assert.ok(little.found);
  assert.equal((await sharp(little.large).metadata()).width, 300);
  // See-through, black-and-white and palette pictures.
  for (const odd of [await sharp({ create: { width: 400, height: 400, channels: 4, background: { r: 9, g: 9, b: 9, alpha: 0 } } }).png().toBuffer(), await picture(400, 400, 20).grayscale().png().toBuffer(), await picture(400, 400, 20).png({ palette: true }).toBuffer()]) {
    assert.ok((await makeCover(odd, await picture(128, 128, 200).webp().toBuffer())).found);
  }
});

test("the show's art again is told from a cover of its own, and what no cover could be is refused", async () => {
  const art = (await normalizeIcon(await picture(3000, 3000, 20).jpeg().toBuffer()));
  assert.ok(art.ok);
  assert.deepEqual(await makeCover(await picture(1400, 1400, 20).jpeg({ quality: 60 }).toBuffer(), art.data), { found: false, reason: "show" });
  assert.ok((await makeCover(await picture(1400, 1400, 200).jpeg().toBuffer(), art.data)).found);
  for (const bad of [await picture(100, 100, 20).png().toBuffer(), await picture(1200, 300, 20).png().toBuffer(), Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), Buffer.from("<!doctype html>"), (await picture(400, 400, 20).png().toBuffer()).subarray(0, 300)]) {
    assert.deepEqual(await makeCover(bad, null), { found: false, reason: "unusable" });
  }
});
