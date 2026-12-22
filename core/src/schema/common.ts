import Type, { type Static, type TSchema } from "typebox";

export const Sha256 = Type.String({
  pattern: "^[0-9a-f]{64}$",
  description: "sha256 of a file's bytes, lower-case hex",
});

export const ImageDigest = Type.String({
  pattern: "^sha256:[0-9a-f]{64}$",
  description: "digest of a worker's container image",
});

export const StorePath = Type.String({
  pattern: "^[^/\\\\.][^/\\\\]*(/[^/\\\\.][^/\\\\]*)*$",
  description: "path relative to the asset folder, with forward slashes and no segment that starts with a dot",
});

export const NAME_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._+-]*$";

export const Name = Type.String({
  pattern: NAME_PATTERN,
  description: "a name that is also a file name: letters, digits, dot, underscore, plus and hyphen",
});

export const Timestamp = Type.String({
  pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$",
  description: "ISO 8601 date and time with its offset",
});

export const HashedFiles = Type.Record(StorePath, Sha256, {
  additionalProperties: false,
  description: "files by path, each with its sha256",
});

export const MapOf = <Item extends TSchema>(item: Item, options: { description?: string } = {}) =>
  Type.Unsafe<Record<string, Static<Item>>>({ type: "object", additionalProperties: item, ...options });

export const Version = <Number extends number>(version: Number) =>
  Type.Unsafe<Number>({ type: "integer", const: version });

export const FreeForm = MapOf(Type.Unknown());
