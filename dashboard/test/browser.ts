import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { decodePng } from "../src/thumbnail.ts";
import { tempDir } from "../../core/test/runner/support.ts";

export type Viewport = { name: string; width: number; height: number; touch: boolean };

export const VIEWPORTS: Viewport[] = [
  { name: "desktop", width: 1440, height: 900, touch: false },
  { name: "laptop", width: 1280, height: 720, touch: false },
  { name: "phone-360", width: 360, height: 780, touch: true },
  { name: "phone-390", width: 390, height: 844, touch: true },
  { name: "landscape-667", width: 667, height: 375, touch: true },
  { name: "landscape-780", width: 780, height: 360, touch: true },
  { name: "landscape-844", width: 844, height: 390, touch: true },
];

export function findChromium(): string | undefined {
  const candidates = [
    process.env.CHROME_BIN,
    "chromium",
    "chromium-browser",
    "google-chrome",
    "google-chrome-stable",
  ].filter(Boolean) as string[];
  return candidates.find((name) => spawnSync(name, ["--version"], { stdio: "ignore" }).status === 0);
}

const CONTROL = 2;
const REPLY_TIMEOUT_MS = 20_000;
const HOLD_AND_WRITE_MS = 14_000;

type Reply = { id?: number; result?: Record<string, unknown>; error?: { message: string }; sessionId?: string };

const CUT_SHORT_BY_A_NAVIGATION = /Inspected target navigated or closed|Execution context was destroyed/;

const notYetIfANavigationCutItShort = (error: Error): false => {
  if (CUT_SHORT_BY_A_NAVIGATION.test(error.message)) return false;
  throw error;
};

export class Browser {
  private nextId = 1;
  private readonly waiting = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  private session: string | undefined;
  private readonly chromium: ChildProcess;
  private readonly socket: WebSocket;
  private readonly profile: string;

  private constructor(chromium: ChildProcess, socket: WebSocket, profile: string) {
    this.chromium = chromium;
    this.socket = socket;
    this.profile = profile;
    socket.addEventListener("message", (event) => {
      const reply = JSON.parse(String(event.data)) as Reply;
      const pending = reply.id === undefined ? undefined : this.waiting.get(reply.id);
      if (!pending || reply.id === undefined) return;
      this.waiting.delete(reply.id);
      if (reply.error) pending.reject(new Error(reply.error.message));
      else pending.resolve(reply.result ?? {});
    });
  }

  static async launch(executable: string, options: { webgl?: boolean; plainHttpHost?: string } = {}): Promise<Browser> {
    const profile = tempDir("dashboard-chromium");
    const chromium = spawn(
      executable,
      [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        "--no-first-run",
        ...(options.webgl
          ? ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"]
          : ["--disable-gpu"]),
        "--hide-scrollbars",
        ...(options.plainHttpHost ? [`--host-resolver-rules=MAP ${options.plainHttpHost} 127.0.0.1`] : []),
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    const endpoint = await new Promise<string>((resolve, reject) => {
      let log = "";
      chromium.stderr?.on("data", (chunk: Buffer) => {
        log += chunk.toString();
        const found = /DevTools listening on (ws:\/\/\S+)/.exec(log);
        if (found) resolve(found[1]);
      });
      chromium.once("exit", () => reject(new Error(`chromium exited before it listened: ${log}`)));
    });
    const socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    });
    const browser = new Browser(chromium, socket, profile);
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
    browser.session = sessionId as string;
    await browser.send("Page.enable");
    await browser.send("Runtime.enable");
    return browser;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const overdue = setTimeout(
        () => reject(new Error(`${method} got no answer in ${REPLY_TIMEOUT_MS} ms`)),
        REPLY_TIMEOUT_MS,
      );
      this.waiting.set(id, {
        resolve: (value) => {
          clearTimeout(overdue);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(overdue);
          reject(error);
        },
      });
      this.socket.send(JSON.stringify({ id, method, params, ...(this.session ? { sessionId: this.session } : {}) }));
    });
  }

  async viewport(v: Viewport) {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width: v.width,
      height: v.height,
      deviceScaleFactor: 1,
      mobile: v.touch,
    });
    await this.send(
      "Emulation.setTouchEmulationEnabled",
      v.touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false },
    );
  }

  evaluateAsAPerson<T>(expression: string): Promise<T> {
    return this.evaluate(expression, true);
  }

  async evaluate<T>(expression: string, userGesture = false): Promise<T> {
    const reply = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture,
    })) as {
      result: { value: T };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    };
    if (reply.exceptionDetails)
      throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  }

  async until(expression: string, what: string, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.evaluate<boolean>(`Boolean(${expression})`).catch(notYetIfANavigationCutItShort)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  async confirm(what: string) {
    await this.until(`document.querySelector('dialog[open] button[value="ok"]')`, `the confirm dialog of ${what}`);
    await this.evaluate(`document.querySelector('dialog[open] button[value="ok"]').click()`);
  }

  async open(url: string, ready: string) {
    await this.send("Page.navigate", { url });
    await this.until(`document.readyState === 'complete' && ${ready}`, `${url} to render`);
  }

  async key(key: string, modifiers = 0, commands: string[] = []) {
    const code: Record<string, number> = {
      Tab: 9,
      Enter: 13,
      Escape: 27,
      ArrowLeft: 37,
      ArrowUp: 38,
      ArrowRight: 39,
      ArrowDown: 40,
    };
    const text = key.length === 1 ? key : key === "Enter" ? "\r" : undefined;
    const base = {
      key,
      code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
      windowsVirtualKeyCode: code[key] ?? key.toUpperCase().charCodeAt(0),
      modifiers,
    };
    await this.send("Input.dispatchKeyEvent", {
      type: text ? "keyDown" : "rawKeyDown",
      ...base,
      ...(text && !(modifiers & CONTROL) ? { text } : {}),
      ...(commands.length ? { commands } : {}),
    });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }

  async clickAt(selector: string) {
    const point = await this.centre(selector);
    for (const type of ["mousePressed", "mouseReleased"])
      await this.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  }

  async wheel(selector: string, deltaY: number) {
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      ...(await this.centre(selector)),
      deltaX: 0,
      deltaY,
    });
  }

  async newTab() {
    const session = this.session;
    this.session = undefined;
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    this.session = sessionId as string;
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    return async () => {
      this.session = undefined;
      await this.send("Target.closeTarget", { targetId });
      this.session = session;
      await this.send("Page.bringToFront");
    };
  }

  private centre(selector: string) {
    return this.evaluate<{ x: number; y: number }>(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView({ block: "nearest" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
  }

  async type(text: string) {
    await this.send("Input.insertText", { text });
  }

  async drag(from: { x: number; y: number }, to: { x: number; y: number }) {
    const steps = 6;
    await this.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
    for (let i = 1; i <= steps; i++) {
      const point = { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps };
      await this.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point] });
    }
    await this.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  async tap(selector: string) {
    const point = await this.centre(selector);
    await this.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await this.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  async decisionWritten() {
    await this.until(
      `!document.querySelector('[data-held]') && !Object.keys(localStorage).some((key) => key.startsWith("review-unconfirmed:"))`,
      "the held decision to be written",
      HOLD_AND_WRITE_MS,
    );
  }

  async openRunAsset(asset: string) {
    const head = `document.querySelector('[data-run-asset="${asset}"] .run-asset-head')`;
    await this.until(head, `${asset} on the Runs tab`);
    await this.evaluate(`${head}.getAttribute("aria-expanded") === "true" || ${head}.click()`);
    await this.until(`document.querySelector('[data-run-asset="${asset}"] li.run')`, `the runs of ${asset}`);
  }

  async close() {
    this.socket.close();
    this.chromium.kill();
    await new Promise((resolve) => this.chromium.once("exit", resolve));
    rmSync(this.profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

export const CORNERS = {
  topLeft: [255, 0, 0],
  topRight: [0, 200, 0],
  bottomLeft: [0, 0, 255],
  bottomRight: [255, 0, 255],
} as const;

export type Corner = keyof typeof CORNERS;

const MARKER_SHARE = 6;
const CANVAS_GREY = 0xe8;

export function markedPng(width: number, height: number): Buffer {
  const marker = Math.max(4, Math.round(Math.min(width, height) / MARKER_SHARE));
  const stride = width * 3 + 1;
  const rows = Buffer.alloc(height * stride, CANVAS_GREY);
  const cornerAt = (x: number, y: number): Corner | undefined => {
    const left = x < marker;
    const right = x >= width - marker;
    const top = y < marker;
    const bottom = y >= height - marker;
    if (top && left) return "topLeft";
    if (top && right) return "topRight";
    if (bottom && left) return "bottomLeft";
    if (bottom && right) return "bottomRight";
    return undefined;
  };
  for (let y = 0; y < height; y++) {
    rows[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      const corner = cornerAt(x, y);
      if (corner) rows.set(CORNERS[corner], y * stride + 1 + x * 3);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, checksum]);
  };
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const COLOUR_TOLERANCE = 60;
const LEAST_MARKER_PIXELS = 4;

export async function cornersShown(
  browser: Browser,
  selector: string,
): Promise<{ image: string; missing: Corner[] }[]> {
  const count = await browser.evaluate<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
  const found: { image: string; missing: Corner[] }[] = [];
  for (let n = 0; n < count; n++) {
    const box = await browser.evaluate<{ x: number; y: number; width: number; height: number; image: string } | null>(
      `(async () => {
        const image = document.querySelectorAll(${JSON.stringify(selector)})[${n}];
        image.loading = "eager";
        const ancestors = [];
        for (let p = image.parentElement; p; p = p.parentElement) ancestors.push(p);
        const hiding = ancestors.filter((p) => /hidden|clip/.test(getComputedStyle(p).overflow));
        const kept = hiding.map((p) => [p.scrollLeft, p.scrollTop]);
        image.scrollIntoView({ block: "center", inline: "center" });
        hiding.forEach((p, i) => { p.scrollLeft = kept[i][0]; p.scrollTop = kept[i][1]; });
        await image.decode().catch(() => {});
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        let left = 0, top = 0, right = innerWidth, bottom = innerHeight;
        for (const box of [image, ...ancestors.filter((p) => getComputedStyle(p).overflow !== "visible")]) {
          const r = box.getBoundingClientRect();
          left = Math.max(left, r.left); top = Math.max(top, r.top);
          right = Math.min(right, r.right); bottom = Math.min(bottom, r.bottom);
        }
        if (right - left < 2 || bottom - top < 2) return null;
        return { x: left + scrollX, y: top + scrollY, width: right - left, height: bottom - top, image: image.alt || image.src };
      })()`,
    );
    if (!box) continue;
    const { image, ...clip } = box;
    const shot = (await browser.send("Page.captureScreenshot", { format: "png", clip: { ...clip, scale: 1 } })) as {
      data: string;
    };
    const bitmap = decodePng(Buffer.from(shot.data, "base64"));
    if (!bitmap) throw new Error(`could not decode the screenshot of ${image}`);
    const seen = new Map<Corner, number>();
    for (let at = 0; at < bitmap.pixels.length; at += bitmap.channels) {
      for (const [corner, colour] of Object.entries(CORNERS) as [Corner, readonly number[]][]) {
        if (colour.every((value, c) => Math.abs(bitmap.pixels[at + c] - value) < COLOUR_TOLERANCE))
          seen.set(corner, (seen.get(corner) ?? 0) + 1);
      }
    }
    const missing = (Object.keys(CORNERS) as Corner[]).filter((c) => (seen.get(c) ?? 0) < LEAST_MARKER_PIXELS);
    found.push({ image, missing });
  }
  return found;
}

function crc32(data: Buffer): number {
  let crc = ~0;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

const SHOW_STEPS = `document.querySelector('[data-action="workflow-steps"]')`;

export async function openGraph(browser: Browser, url: string) {
  await browser.open(url, SHOW_STEPS);
  await browser.evaluate(`${SHOW_STEPS}.click()`);
  await browser.until("document.querySelector('.graph-node')", "the graph");
}
