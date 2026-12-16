import { createHash } from "node:crypto";

const VARINT = 0;
const LENGTH_DELIMITED = 2;
const FLOAT = 1;
const ATTRIBUTE_INT = 2;
const ATTRIBUTE_INTS = 7;
const OPSET = 13;
const IR_VERSION = 8;

function varint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  while (rest > 0x7f) {
    bytes.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  return [...bytes, rest];
}

const tag = (field: number, wire: number) => varint(field * 8 + wire);
const integer = (field: number, value: number) => [...tag(field, VARINT), ...varint(value)];
const bytes = (field: number, payload: number[]) => [
  ...tag(field, LENGTH_DELIMITED),
  ...varint(payload.length),
  ...payload,
];
const text = (field: number, value: string) => bytes(field, [...Buffer.from(value)]);

const tensorOf = (name: string, shape: number[]) => [
  ...text(1, name),
  ...bytes(
    2,
    bytes(1, [
      ...integer(1, FLOAT),
      ...bytes(
        2,
        shape.flatMap((size) => bytes(1, integer(1, size))),
      ),
    ]),
  ),
];

const node = (operator: string, inputs: string[], output: string, attributes: number[][] = []) => [
  ...inputs.flatMap((input) => text(1, input)),
  ...text(2, output),
  ...text(4, operator),
  ...attributes.flatMap((attribute) => bytes(5, attribute)),
];

function scalar(name: string, value: number): number[] {
  const raw = Buffer.alloc(4);
  raw.writeFloatLE(value);
  return [...integer(2, FLOAT), ...text(8, name), ...bytes(9, [...raw])];
}

export const STAND_IN_LOGIT_SCALE = 20;

export type StandInModel = { bytes: Uint8Array; sha256: string; size: number };

export function standInModel(size: number): StandInModel {
  const meanOverColours = node("ReduceMean", ["input_image"], "mean", [
    [...text(1, "axes"), ...integer(8, 1), ...integer(20, ATTRIBUTE_INTS)],
    [...text(1, "keepdims"), ...integer(3, 1), ...integer(20, ATTRIBUTE_INT)],
  ]);
  const graph = [
    ...bytes(1, meanOverColours),
    ...bytes(1, node("Mul", ["mean", "scale"], "output_image")),
    ...text(2, "bright-is-subject"),
    ...bytes(5, scalar("scale", STAND_IN_LOGIT_SCALE)),
    ...bytes(11, tensorOf("input_image", [1, 3, size, size])),
    ...bytes(12, tensorOf("output_image", [1, 1, size, size])),
  ];
  const model = Uint8Array.from([
    ...integer(1, IR_VERSION),
    ...bytes(7, graph),
    ...bytes(8, [...text(1, ""), ...integer(2, OPSET)]),
  ]);
  return { bytes: model, sha256: createHash("sha256").update(model).digest("hex"), size };
}
