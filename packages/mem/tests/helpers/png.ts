// Image fixtures without an image library: PNGs written from raw pixels
// (Bun.deflateSync + Bun.hash.crc32), decoded back with Bun.inflateSync, plus
// the RIFF/JPEG byte surgery the media tests need. Bun.Image decodes and
// encodes everything else.
// PNG: https://www.w3.org/TR/png-3/  WebP container: RFC 9649.

export interface Rgba {
  r: number;
  g: number;
  b: number;
  /** 0 to 255; defaults to opaque. */
  alpha?: number;
}

export interface DecodedPixels {
  width: number;
  height: number;
  channels: 3 | 4;
  pixels: Uint8Array;
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const ascii = (text: string) => new TextEncoder().encode(text);

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(ascii(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, Bun.hash.crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    // 5552 bytes is the longest run whose sums cannot overflow 2^31 before the modulo.
    const end = Math.min(i + 5552, bytes.length);
    for (; i < end; i++) {
      a += bytes[i]!;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** A zlib stream (RFC 1950): Bun.deflateSync writes raw deflate, PNG wants the wrapper. */
function zlibDeflate(raw: Uint8Array): Uint8Array {
  const deflated = Bun.deflateSync(raw);
  const out = new Uint8Array(deflated.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflated, 2);
  new DataView(out.buffer).setUint32(2 + deflated.length, adler32(raw));
  return out;
}

/** An 8-bit RGB (3 channels) or RGBA (4 channels) PNG of raw, row-major pixels. */
export function pngFromPixels(pixels: Uint8Array, width: number, height: number, channels: 3 | 4): Buffer {
  if (pixels.length !== width * height * channels) throw new Error("pixel buffer does not match its dimensions");
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, channels === 4 ? 6 : 2, 0, 0, 0], 8);
  const stride = width * channels;
  const filtered = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) filtered.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  return Buffer.concat([
    Uint8Array.from(PNG_SIGNATURE),
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlibDeflate(filtered)),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

/** A PNG filled with one color; 4 channels keeps an alpha channel. */
export function solidPng(width: number, height: number, color: Rgba, channels: 3 | 4 = 3): Buffer {
  const pixel = [color.r, color.g, color.b, color.alpha ?? 255].slice(0, channels);
  const pixels = new Uint8Array(width * height * channels);
  for (let i = 0; i < pixels.length; i += channels) pixels.set(pixel, i);
  return pngFromPixels(pixels, width, height, channels);
}

/** Deterministic xorshift noise, which compresses badly in every codec. */
export function noisePixels(length: number, seed: number): Uint8Array {
  const pixels = new Uint8Array(length);
  let state = seed;
  for (let i = 0; i < length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    pixels[i] = state & 255;
  }
  return pixels;
}

const paeth = (a: number, b: number, c: number) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/** Decodes a non-interlaced 8-bit RGB or RGBA PNG, the kind Bun.Image's `.png()` writes. */
export function decodePng(bytes: Uint8Array): DecodedPixels {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let channels: 3 | 4 = 4;
  const idat: Uint8Array[] = [];
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = view.getUint32(offset);
    const type = new TextDecoder().decode(bytes.subarray(offset + 4, offset + 8));
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      const [depth, colorType, , , interlace] = data.subarray(8, 13);
      if (depth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6))
        throw new Error(`unsupported PNG: depth ${depth}, color type ${colorType}, interlace ${interlace}`);
      channels = colorType === 6 ? 4 : 3;
    } else if (type === "IDAT") idat.push(data);
    offset += length + 12;
  }
  const zlib = Buffer.concat(idat);
  const filtered = Bun.inflateSync(zlib.subarray(2, zlib.length - 4));
  const stride = width * channels;
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = filtered[y * (stride + 1)];
    const row = filtered.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? pixels[y * stride + x - channels]! : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x]! : 0;
      const upLeft = y > 0 && x >= channels ? pixels[(y - 1) * stride + x - channels]! : 0;
      const predictor =
        filter === 0
          ? 0
          : filter === 1
            ? left
            : filter === 2
              ? up
              : filter === 3
                ? (left + up) >> 1
                : filter === 4
                  ? paeth(left, up, upLeft)
                  : NaN;
      if (Number.isNaN(predictor)) throw new Error(`unknown PNG filter ${filter}`);
      pixels[y * stride + x] = (row[x]! + predictor) & 255;
    }
  }
  return { width, height, channels, pixels };
}

/** Any image Bun.Image reads, decoded to raw pixels through a PNG re-encode. */
export async function decodePixels(bytes: Uint8Array): Promise<DecodedPixels> {
  return decodePng(await new Bun.Image(bytes).png().bytes());
}

/** The FourCCs of a WebP's RIFF chunks in file order (VP8X, ALPH, VP8, ICCP, EXIF, XMP …). */
export function webpChunks(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: string[] = [];
  for (let offset = 12; offset + 8 <= bytes.length;) {
    chunks.push(new TextDecoder().decode(bytes.subarray(offset, offset + 4)));
    const size = view.getUint32(offset + 4, true);
    offset += 8 + size + (size & 1);
  }
  return chunks;
}

function riffChunk(fourCC: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + data.length + (data.length & 1));
  out.set(ascii(fourCC), 0);
  new DataView(out.buffer).setUint32(4, data.length, true);
  out.set(data, 8);
  return out;
}

function riffWebp(chunks: Uint8Array[]): Buffer {
  const body = Buffer.concat([ascii("WEBP"), ...chunks]);
  const header = Buffer.alloc(8);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

const uint24le = (value: number) => [value & 255, (value >> 8) & 255, (value >> 16) & 255];

/**
 * An animated WebP: a VP8X header with the animation flag, an ANIM chunk and
 * one ANMF frame per still, opaque, lossy WebP given (each must be a simple
 * RIFF/VP8 file of the same size).
 */
export function animatedWebp(stills: Uint8Array[], width: number, height: number): Buffer {
  const vp8x = Uint8Array.from([0x02, 0, 0, 0, ...uint24le(width - 1), ...uint24le(height - 1)]);
  const anim = Uint8Array.from([0, 0, 0, 0, 0, 0]);
  const frames = stills.map((still) => {
    const bitstream = webpChunks(still).includes("VP8 ") ? still.subarray(12) : undefined;
    if (!bitstream) throw new Error("animatedWebp needs simple lossy WebP stills");
    const frameHeader = Uint8Array.from([
      ...uint24le(0),
      ...uint24le(0),
      ...uint24le(width - 1),
      ...uint24le(height - 1),
      ...uint24le(100),
      0,
    ]);
    return riffChunk("ANMF", Buffer.concat([frameHeader, bitstream]));
  });
  return riffWebp([riffChunk("VP8X", vp8x), riffChunk("ANIM", anim), ...frames]);
}

/**
 * A copy of a JPEG with an APP1 Exif segment right after SOI: IFD0 holds an
 * ImageDescription, an Orientation and a GPS IFD pointer; the GPS IFD holds
 * GPSLatitudeRef and GPSLongitudeRef. Little-endian TIFF (CIPA DC-008).
 */
export function jpegWithExif(jpeg: Uint8Array, exif: { orientation: number; description: string }): Buffer {
  const description = Buffer.from(`${exif.description}\0`, "ascii");
  const ifd0Entries = 3;
  const ifd0Size = 2 + ifd0Entries * 12 + 4;
  const gpsOffset = 8 + ifd0Size;
  const gpsSize = 2 + 2 * 12 + 4;
  const descriptionOffset = gpsOffset + gpsSize;
  const tiff = Buffer.alloc(descriptionOffset + description.length);
  tiff.write("II", 0, "ascii");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  const entry = (at: number, tag: number, type: number, count: number, value: (offset: number) => void) => {
    tiff.writeUInt16LE(tag, at);
    tiff.writeUInt16LE(type, at + 2);
    tiff.writeUInt32LE(count, at + 4);
    value(at + 8);
  };
  tiff.writeUInt16LE(ifd0Entries, 8);
  entry(10, 0x010e, 2, description.length, (at) => tiff.writeUInt32LE(descriptionOffset, at));
  entry(22, 0x0112, 3, 1, (at) => tiff.writeUInt16LE(exif.orientation, at));
  entry(34, 0x8825, 4, 1, (at) => tiff.writeUInt32LE(gpsOffset, at));
  tiff.writeUInt32LE(0, 46);
  tiff.writeUInt16LE(2, gpsOffset);
  entry(gpsOffset + 2, 0x0001, 2, 2, (at) => tiff.write("N\0", at, "ascii"));
  entry(gpsOffset + 14, 0x0003, 2, 2, (at) => tiff.write("W\0", at, "ascii"));
  tiff.writeUInt32LE(0, gpsOffset + 26);
  description.copy(tiff, descriptionOffset);
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "ascii"), tiff]);
  const segment = Buffer.alloc(4);
  segment.writeUInt16BE(0xffe1, 0);
  segment.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), segment, payload, jpeg.subarray(2)]);
}
