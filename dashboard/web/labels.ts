export const NEXT_ON_OTHERS = "came next on another asset";

export const PITCH = {
  title: "Make game-ready 3D models from a line of text or a concept image",
  body: "You list the assets your game needs. You or your agent run the steps that make each one, on this computer or on a rented GPU, and you decide on the results.",
};

export const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
