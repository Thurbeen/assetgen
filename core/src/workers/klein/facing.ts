import { greyOf, type Pixels } from "../../image/pixels.ts";
import { BICUBIC, resample } from "../../stages/cutout/resample.ts";

const WIDTH = 96;
const HEIGHT = 128;
const APART_FROM_BACKGROUND = 24;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  return sorted.length % 2 === 1
    ? (sorted[Math.floor(middle)] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

export function silhouette(image: Pixels): Pixels {
  const grey = resample(greyOf(image), WIDTH, HEIGHT, BICUBIC).data;
  const at = (x: number, y: number) => grey[y * WIDTH + x] as number;
  const columns = Array.from({ length: WIDTH }, (_, x) => x);
  const rows = Array.from({ length: HEIGHT }, (_, y) => y);
  const background = median([
    ...columns.map((x) => at(x, 0)),
    ...columns.map((x) => at(x, HEIGHT - 1)),
    ...rows.map((y) => at(0, y)),
    ...rows.map((y) => at(WIDTH - 1, y)),
  ]);
  return {
    width: WIDTH,
    height: HEIGHT,
    channels: 1,
    data: grey.map((value) => (Math.abs(value - background) > APART_FROM_BACKGROUND ? 1 : 0)),
  };
}

export function facesOpposite(left: Pixels, right: Pixels): boolean {
  const [leftMask, rightMask] = [silhouette(left).data, silhouette(right).data];
  let [same, mirrored] = [0, 0];
  for (let y = 0; y < HEIGHT; y++)
    for (let x = 0; x < WIDTH; x++) {
      const here = leftMask[y * WIDTH + x] as number;
      same += Math.abs(here - (rightMask[y * WIDTH + x] as number));
      mirrored += Math.abs(here - (rightMask[y * WIDTH + (WIDTH - 1 - x)] as number));
    }
  return mirrored < same;
}
