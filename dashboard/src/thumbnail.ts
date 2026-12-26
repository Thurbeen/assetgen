import { crc32, deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from("\x89PNG\r\n\x1a\n", "latin1");
const CHANNELS_BY_COLOUR_TYPE: Record<number, number> = { 2: 3, 6: 4 };
const OPAQUE = 255;
const MOST_PIXELS_DECODED = 2048 * 2048;

export type Bitmap = { width: number; height: number; channels: number; pixels: Buffer };

function chunks(png: Buffer): Map<string, Buffer[]> {
  const found = new Map<string, Buffer[]>();
  for (let at = SIGNATURE.length; at + 8 <= png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    found.set(type, [...(found.get(type) ?? []), png.subarray(at + 8, at + 8 + length)]);
    at += length + 12;
  }
  return found;
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const toLeft = Math.abs(estimate - left);
  const toUp = Math.abs(estimate - up);
  const toUpLeft = Math.abs(estimate - upLeft);
  return toLeft <= toUp && toLeft <= toUpLeft ? left : toUp <= toUpLeft ? up : upLeft;
}

function unfilter(rows: Buffer, width: number, height: number, channels: number): Buffer {
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = rows[y * (stride + 1)];
    const from = y * (stride + 1) + 1;
    const to = y * stride;
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? pixels[to + i - channels] : 0;
      const up = y > 0 ? pixels[to + i - stride] : 0;
      const upLeft = y > 0 && i >= channels ? pixels[to + i - stride - channels] : 0;
      const predicted =
        filter === 1
          ? left
          : filter === 2
            ? up
            : filter === 3
              ? (left + up) >> 1
              : filter === 4
                ? paeth(left, up, upLeft)
                : 0;
      pixels[to + i] = (rows[from + i] + predicted) & 255;
    }
  }
  return pixels;
}

export function decodePng(png: Buffer): Bitmap | undefined {
  try {
    if (!png.subarray(0, SIGNATURE.length).equals(SIGNATURE)) return undefined;
    const found = chunks(png);
    const header = found.get("IHDR")?.[0];
    if (!header || header.length < 13) return undefined;
    const width = header.readUInt32BE(0);
    const height = header.readUInt32BE(4);
    const channels = CHANNELS_BY_COLOUR_TYPE[header[9]];
    const eightBitAndNotInterlaced = header[8] === 8 && header[12] === 0;
    if (!channels || !eightBitAndNotInterlaced || !width || !height || width * height > MOST_PIXELS_DECODED)
      return undefined;
    const expected = height * (width * channels + 1);
    const rows = inflateSync(Buffer.concat(found.get("IDAT") ?? []), { maxOutputLength: expected });
    if (rows.length < expected) return undefined;
    return { width, height, channels, pixels: unfilter(rows, width, height, channels) };
  } catch {
    return undefined;
  }
}

function shrink(image: Bitmap, factor: number): Bitmap {
  const width = Math.floor(image.width / factor);
  const height = Math.floor(image.height / factor);
  const { channels } = image;
  const pixels = Buffer.alloc(width * height * channels);
  const sums = new Float64Array(width * 4);
  for (let y = 0; y < height; y++) {
    sums.fill(0);
    for (let dy = 0; dy < factor; dy++) {
      const row = (y * factor + dy) * image.width * channels;
      for (let x = 0; x < width * factor; x++) {
        const target = Math.floor(x / factor) * 4;
        const from = row + x * channels;
        const weight = channels === 4 ? image.pixels[from + 3] : OPAQUE;
        for (let c = 0; c < 3; c++) sums[target + c] += image.pixels[from + c] * weight;
        sums[target + 3] += weight;
      }
    }
    for (let x = 0; x < width; x++) {
      const weight = sums[x * 4 + 3];
      const to = (y * width + x) * channels;
      for (let c = 0; c < 3; c++) pixels[to + c] = weight ? Math.round(sums[x * 4 + c] / weight) : 0;
      if (channels === 4) pixels[to + 3] = Math.round(weight / (factor * factor));
    }
  }
  return { width, height, channels, pixels };
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

function encodePng(image: Bitmap): Buffer {
  const stride = image.width * image.channels;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(image.width, 0);
  header.writeUInt32BE(image.height, 4);
  header.set([8, image.channels === 3 ? 2 : 6, 0, 0, 0], 8);
  const rows = Buffer.alloc(image.height * (stride + 1));
  for (let y = 0; y < image.height; y++) image.pixels.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export function thumbnail(png: Buffer, width: number): Buffer {
  const image = decodePng(png);
  const factor = image ? Math.floor(image.width / width) : 0;
  return image && factor >= 2 && image.height >= factor ? encodePng(shrink(image, factor)) : png;
}
