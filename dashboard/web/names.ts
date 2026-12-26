export const nameFrom = (title: string) =>
  title
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^\w.+-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+|-+$/g, "");
