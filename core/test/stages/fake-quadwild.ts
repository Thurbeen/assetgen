import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CELLS_AT_SCALE_1 = 20;

const args = process.argv.slice(2);
const [folder, scale] = args.slice(-2);
const log = args.length > 2 ? args[0] : undefined;
if (!folder || !scale) throw new Error("usage: fake-quadwild.ts [LOG] FOLDER SCALE");
if (log) appendFileSync(log, `${folder} ${scale}\n`);
const CELLS = Math.max(1, Math.round(CELLS_AT_SCALE_1 / Number(scale)));
const dense = readFileSync(join(folder, "dense.obj"), "utf8");
const radius = Math.max(
  ...dense
    .split("\n")
    .filter((line) => line.startsWith("v "))
    .map((line) => Math.hypot(...line.slice(2).split(" ").map(Number))),
);

const ids = new Map<string, number>();
const vertices: string[] = [];
const faces: string[] = [];
const vertexAt = (point: [number, number, number]) => {
  const key = point.join(",");
  const known = ids.get(key);
  if (known !== undefined) return known;
  const length = Math.hypot(...point);
  vertices.push(`v ${point.map((value) => (value / length) * radius).join(" ")}`);
  ids.set(key, vertices.length);
  return vertices.length;
};
for (const axis of [0, 1, 2]) {
  for (const side of [-1, 1]) {
    const at = (u: number, v: number) => {
      const point: [number, number, number] = [0, 0, 0];
      point[axis] = side;
      point[(axis + 1) % 3] = -1 + (2 * u) / CELLS;
      point[(axis + 2) % 3] = -1 + (2 * v) / CELLS;
      return vertexAt(point);
    };
    for (let u = 0; u < CELLS; u++)
      for (let v = 0; v < CELLS; v++) {
        const corners = [at(u, v), at(u + 1, v), at(u + 1, v + 1), at(u, v + 1)];
        faces.push(`f ${(side > 0 ? corners : corners.reverse()).join(" ")}`);
      }
  }
}
writeFileSync(join(folder, "quads.obj"), `${[...vertices, ...faces].join("\n")}\n`);
