export const nameFrom = (title: string) =>
  title
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^\w.+-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+|-+$/g, "");

const LAST_WORD = /[-_.+][^-_.+]*$/;

export function shortNameFrom(title: string, most: number): string {
  const name = nameFrom(title).toLowerCase();
  if (name.length <= most) return name;
  const wordEnd = name.slice(0, most + 1).search(LAST_WORD);
  return nameFrom(name.slice(0, wordEnd < most / 2 ? most : wordEnd));
}
