import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

const WIDTH = 0.6;
const HEIGHT = 1.8;
const DEPTH = 0.4;

function boxGlb(): Buffer {
  const [x, y, z] = [WIDTH / 2, HEIGHT / 2, DEPTH / 2];
  const corners = [-x, -y, -z, x, -y, -z, x, y, -z, -x, y, -z, -x, -y, z, x, -y, z, x, y, z, -x, y, z];
  const triangles = [
    0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 3, 6, 2, 3, 7, 6, 0, 7, 3, 0, 4, 7, 1, 2, 6, 1, 6, 5,
  ];
  const positions = Buffer.from(new Float32Array(corners).buffer);
  const indices = Buffer.from(new Uint16Array(triangles).buffer);
  const binary = Buffer.concat([positions, indices]);
  const document = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    buffers: [{ byteLength: binary.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.length, target: 34962 },
      { buffer: 0, byteOffset: positions.length, byteLength: indices.length, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 8, type: "VEC3", min: [-x, -y, -z], max: [x, y, z] },
      { bufferView: 1, componentType: 5123, count: triangles.length, type: "SCALAR" },
    ],
  };
  const padded = (bytes: Buffer, fill: number) =>
    Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4, fill)]);
  const json = padded(Buffer.from(JSON.stringify(document)), 0x20);
  const bin = padded(binary, 0);
  const chunk = (kind: number, bytes: Buffer) => {
    const header = Buffer.alloc(8);
    header.writeUInt32LE(bytes.length, 0);
    header.writeUInt32LE(kind, 4);
    return Buffer.concat([header, bytes]);
  };
  const body = Buffer.concat([chunk(0x4e4f534a, json), chunk(0x004e4942, bin)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + body.length, 8);
  return Buffer.concat([header, body]);
}

function redOverBluePng(width: number, height: number): Buffer {
  const rows = Buffer.alloc(height * (1 + width * 4));
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const at = row * (1 + width * 4) + 1 + column * 4;
      const inside = column >= 40 && column < width - 40;
      rows.set(row < height / 2 ? [220, 30, 30, inside ? 255 : 0] : [30, 30, 220, inside ? 255 : 0], at);
    }
  }
  const chunk = (kind: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typed = Buffer.concat([Buffer.from(kind, "latin1"), data]);
    const check = Buffer.alloc(4);
    check.writeUInt32BE(crc32(typed));
    return Buffer.concat([length, typed, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const jobPath = process.argv[2];
if (!jobPath) throw new Error("usage: fixture-shape-worker.ts JOB");
const dir = dirname(jobPath);
const job = JSON.parse(readFileSync(jobPath, "utf8")) as { job_key: string; output_dir: string };
const files = { "raw.glb": boxGlb(), "cutout.png": redOverBluePng(384, 512) };
mkdirSync(join(dir, job.output_dir), { recursive: true });
const outputs: Record<string, string> = {};
for (const [name, bytes] of Object.entries(files)) {
  writeFileSync(join(dir, job.output_dir, name), bytes);
  outputs[name] = createHash("sha256").update(bytes).digest("hex");
}
writeFileSync(
  join(dir, "result.json.tmp"),
  JSON.stringify({
    version: 2,
    job_key: job.job_key,
    status: "ok",
    outputs,
    metrics: {},
    model_revision: null,
    tool_versions: {},
  }),
);
renameSync(join(dir, "result.json.tmp"), join(dir, "result.json"));
