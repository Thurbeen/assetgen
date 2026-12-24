import sharp from "sharp";

export const TILES_ACROSS = 7;
const SMALLEST_STRIDE = 5;

const greatestCommon = (a: number, b: number): number => (b === 0 ? a : greatestCommon(b, a % b));

function shuffled(across: number, down: number): number[] {
  const count = across * down;
  const strides = Array.from({ length: count }, (_, at) => at + SMALLEST_STRIDE);
  const partsEveryColumn = (stride: number) => ![1, down - 1].includes(stride % down);
  const stride = strides.find((step) => greatestCommon(step, count) === 1 && partsEveryColumn(step)) ?? 1;
  return Array.from({ length: count }, (_, at) => (at * stride) % count);
}

export async function swatchOf(path: string): Promise<Uint8Array> {
  const { data, info } = await sharp(path).greyscale().raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  const side = Math.max(1, Math.floor(Math.min(width, height) / TILES_ACROSS));
  const [across, down] = [Math.floor(width / side), Math.floor(height / side)];
  const swatch = new Uint8Array(across * side * down * side);
  for (const [to, from] of shuffled(across, down).entries())
    for (let y = 0; y < side; y += 1)
      for (let x = 0; x < side; x += 1) {
        const read = ((Math.floor(from / across) * side + y) * width + (from % across) * side + x) * channels;
        const write = (Math.floor(to / across) * side + y) * across * side + (to % across) * side + x;
        swatch[write] = data[read] as number;
      }
  return sharp(swatch, { raw: { width: across * side, height: down * side, channels: 1 } })
    .toColourspace("srgb")
    .png()
    .toBuffer();
}
