import Type from "typebox";

export const Sha256 = Type.String({ pattern: "^[0-9a-f]{64}$", description: "sha256 of a file's bytes, lower-case hex" });

export const ImageDigest = Type.String({ pattern: "^sha256:[0-9a-f]{64}$", description: "digest of a worker's container image" });

export const StorePath = Type.String({
  pattern: "^[^/\\\\.][^/\\\\]*(/[^/\\\\.][^/\\\\]*)*$",
  description: "path relative to the asset folder, with forward slashes and no segment that starts with a dot",
});

export const Timestamp = Type.String({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}", description: "ISO 8601 date and time" });

export const HashedFiles = Type.Record(StorePath, Sha256, { additionalProperties: false, description: "files by path, each with its sha256" });

export const FreeForm = Type.Record(Type.String(), Type.Unknown());
