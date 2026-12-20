import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

const WEB = join(import.meta.dirname, "..", "web");
const css = readFileSync(join(WEB, "app.css"), "utf8");
const STATES = ["queued", "running", "waiting-for-you", "blocked", "done", "failed"];
const COLOUR_PROPERTY = /^(color|background(-color)?|border(-[a-z]+)*|fill|stroke|outline(-color)?|box-shadow)$/;
const LITERAL_COLOUR = /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|var\(--(?!state-)/i;

type Rule = { selector: string; body: string };

const rules = (): Rule[] =>
  [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
    selector: (selector as string).trim(),
    body: body as string,
  }));

const declarations = (body: string) =>
  body
    .split(";")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const colon = line.indexOf(":");
      return { property: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() };
    });

const stateOf = (selector: string) =>
  STATES.find((state) => new RegExp(`\\.s-${state}(?![\\w-])|\\[data-state="${state}"\\]`).test(selector));

describe("the state tokens", () => {
  test("each state has one ink, fill, line and mark token, defined once in :root", () => {
    const root = rules().filter((rule) => rule.selector === ":root");
    for (const state of STATES)
      for (const part of ["ink", "fill", "line", "mark"]) {
        const name = `--state-${state}-${part}`;
        const defined = root.flatMap((rule) => declarations(rule.body)).filter((d) => d.property === name);
        assert.equal(defined.length, 1, `${name} is defined once`);
        assert.equal(css.split(`${name}:`).length - 1, 1, `${name} is set nowhere else`);
      }
  });

  test("every rule that styles a state takes its colours from that state's tokens and no other", () => {
    const wrong: string[] = [];
    for (const rule of rules()) {
      const states = [...new Set(rule.selector.split(",").map(stateOf))];
      if (states.length !== 1 || !states[0]) {
        if (states.some(Boolean)) wrong.push(`${rule.selector}: one rule for several states, or a state and others`);
        continue;
      }
      const state = states[0];
      for (const { property, value } of declarations(rule.body)) {
        if (!COLOUR_PROPERTY.test(property)) continue;
        const others = STATES.filter((s) => s !== state && value.includes(`--state-${s}-`));
        if (LITERAL_COLOUR.test(value) || others.length) wrong.push(`${rule.selector} { ${property}: ${value} }`);
      }
    }
    assert.deepEqual(wrong, []);
  });

  test("no script paints a state with a colour of its own", () => {
    const scripts = ["app.ts", "graph.ts", "states.ts"].map((file) => readFileSync(join(WEB, file), "utf8"));
    const painted = scripts.flatMap((source) =>
      [...source.matchAll(/s-(queued|running|waiting-for-you|blocked|done|failed)[^\n]*?(#[0-9a-f]{6}|rgba?\()/gi)].map(
        (match) => match[0],
      ),
    );
    assert.deepEqual(painted, []);
  });
});
