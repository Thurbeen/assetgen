import sharp from "sharp";

const SIDE = 48;

const flat = (background: string, side = SIDE) =>
  sharp({ create: { width: side, height: side, channels: 3, background } });

export const flatPng = (colour: string, side = SIDE): Promise<Buffer> => flat(colour, side).png().toBuffer();

export async function animatedGif(colours: string[]): Promise<Buffer> {
  const frames = await Promise.all(colours.map((colour) => flat(colour).png().toBuffer()));
  return sharp(frames, { join: { animated: true } })
    .gif({ delay: colours.map(() => 100) })
    .toBuffer();
}
