import { extname } from "node:path";
import Type from "typebox";
import { parse } from "./contract.ts";
import { picturePinner, readListFile } from "./final-list.ts";
import { Refusal } from "./runner/queue.ts";
import { Name, Sha256 } from "./schema/common.ts";
import type { PinnedFile } from "./workers/klein/style.ts";

const closed = { additionalProperties: false } as const;
const MOST_PICTURES = 50;
const LONGEST_PIECE_SECONDS = 900;

const DenseList = Type.Object(
  {
    pictures: Type.Array(
      Type.Object(
        {
          id: Name,
          kind: Type.String({ minLength: 1 }),
          picture: Type.String({ minLength: 1, description: "the id of a ready idea, or a picture file" }),
          sha256: Type.Optional(Sha256),
          longest_seconds: Type.Optional(
            Type.Integer({
              minimum: 60,
              maximum: LONGEST_PIECE_SECONDS,
              description: "how long the drawing of this picture may take, instead of the limit the machine works out",
            }),
          ),
        },
        closed,
      ),
      { minItems: 1, maxItems: MOST_PICTURES },
    ),
  },
  closed,
);

export type ListedPicture = { id: string; kind: string; input: string; pin: PinnedFile; longestSeconds?: number };

export async function readDenseList(
  store: string,
  listFile: string,
): Promise<{ pictures: ListedPicture[]; keepPictures: () => void }> {
  const { pinned, keepPictures } = picturePinner(store, listFile);
  const pictures: ListedPicture[] = [];
  for (const { id, kind, picture, sha256, longest_seconds: longestSeconds } of parse(
    DenseList,
    readListFile(listFile),
    listFile,
  ).pictures) {
    const pin = await pinned(id, picture);
    if (sha256 !== undefined && sha256 !== pin.sha256)
      throw new Refusal(`${id}: ${picture} is ${pin.sha256}, the list pins ${sha256}`);
    if (pictures.some((listed) => listed.id === id)) throw new Refusal(`${id} is listed twice`);
    pictures.push({
      id,
      kind,
      input: `picture${extname(pin.file)}`,
      pin,
      ...(longestSeconds === undefined ? {} : { longestSeconds }),
    });
  }
  return { pictures, keepPictures };
}
