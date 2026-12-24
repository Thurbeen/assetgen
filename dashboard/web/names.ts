export const nameFrom = (title: string) =>
  title
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^\w.+-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+|-+$/g, "");

export const shortNameFrom = (title: string, most: number) => nameFrom(nameFrom(title).slice(0, most)).toLowerCase();
