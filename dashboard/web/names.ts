export const nameFrom = (title: string) =>
  title
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^\w.+-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+|-+$/g, "");

export function shortNameFrom(title: string, most: number): string {
  const name = nameFrom(title).toLowerCase();
  if (name.length <= most) return name;
  const wordEnd = name.lastIndexOf("-", most);
  return nameFrom(name.slice(0, wordEnd > 0 ? wordEnd : most));
}
