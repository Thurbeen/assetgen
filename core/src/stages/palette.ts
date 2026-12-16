import { crc32 } from "node:zlib";
import Type, { type Static } from "typebox";

const closed = { additionalProperties: false };
const Style = Type.Object({ style: Type.String(), edit_style: Type.Optional(Type.String()) }, closed);

export const Palette = Type.Object(
  {
    accents: Type.Array(Type.String({ minLength: 1 }), {
      minItems: 1,
      description: "the accent colours; an asset's id picks one",
    }),
    replaced: Type.Array(Type.String({ minLength: 1 }), {
      description: "phrases of a description the asset's accent takes the place of, longest first",
    }),
    accent_sentence: Type.String({
      description: "what is added to a description before the accent, such as: Its accent colour is",
    }),
    styles: Type.Record(Type.String(), Style, { description: "the style of each asset kind" }),
    default_style: Style,
  },
  {
    ...closed,
    title: "Palette",
    description: "the accent colours and styles a project gives its assets, kept outside the repository",
  },
);
export type Palette = Static<typeof Palette>;

export const accentOf = (assetId: string, accents: readonly string[]): string =>
  accents[crc32(assetId) % accents.length] as string;

export type PaletteEntry = { id: string; kind: string; description: string; concept?: Record<string, unknown> };

export type Recoloured<Entry extends PaletteEntry> = Entry & { accent: string; concept: Record<string, unknown> };

export function recolour<Entry extends PaletteEntry>(entry: Entry, palette: Palette): Recoloured<Entry> {
  const accent = accentOf(entry.id, palette.accents);
  const description = palette.replaced
    .reduce((text, phrase) => text.replaceAll(phrase, accent), entry.description)
    .replace(/\.+$/, "");
  const style = Object.hasOwn(palette.styles, entry.kind)
    ? (palette.styles[entry.kind] as Static<typeof Style>)
    : palette.default_style;
  return {
    ...structuredClone(entry),
    description: `${description}. ${palette.accent_sentence} ${accent}`,
    concept: { ...structuredClone(entry.concept ?? {}), ...style },
    accent,
  };
}
