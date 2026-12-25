import { makeStill, type ModelFile } from "../../core/src/model-still.ts";

type Waiting = { model: ModelFile; told: Map<string, () => void> };

const waiting = new Map<string, Waiting>();
let isDrawing = false;

function tellSafely(tell: () => void) {
  try {
    tell();
  } catch (error) {
    console.error(error);
  }
}

async function drawEach() {
  isDrawing = true;
  for (const [sha256, { model, told }] of waiting) {
    await makeStill(model).catch(console.error);
    waiting.delete(sha256);
    for (const tell of told.values()) tellSafely(tell);
  }
  isDrawing = false;
}

export function putInLine(model: ModelFile, path: string, whenSettled: () => void) {
  const known = waiting.get(model.sha256);
  if (known) return void known.told.set(path, whenSettled);
  waiting.set(model.sha256, { model, told: new Map([[path, whenSettled]]) });
  if (!isDrawing) setImmediate(() => !isDrawing && void drawEach());
}
