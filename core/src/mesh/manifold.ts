import Module, { type ManifoldToplevel } from "manifold-3d";
import type { Welded } from "./topology.ts";

let loading: Promise<ManifoldToplevel> | undefined;

function load(): Promise<ManifoldToplevel> {
  loading ??= Module().then((wasm) => {
    wasm.setup();
    return wasm;
  });
  return loading;
}

export const ACCEPTED_BY_MANIFOLD = "NoError";

export async function manifoldStatus(welded: Welded): Promise<string> {
  const wasm = await load();
  try {
    const manifold = new wasm.Manifold(
      new wasm.Mesh({ numProp: 3, vertProperties: Float32Array.from(welded.positions), triVerts: welded.triangles }),
    );
    const status = manifold.status();
    manifold.delete();
    return status;
  } catch (error) {
    if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
    throw error;
  }
}
