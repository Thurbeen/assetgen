import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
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

const REPLY_TIMEOUT_MS = 20_000;

type Reply = { id?: number; result?: Record<string, unknown>; error?: { message: string }; sessionId?: string };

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

  static async launch(executable: string, options: { webgl?: boolean } = {}): Promise<Browser> {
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

  async evaluate<T>(expression: string): Promise<T> {
    const reply = (await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })) as {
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
      if (await this.evaluate<boolean>(`Boolean(${expression})`)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  async open(url: string, ready: string) {
    await this.send("Page.navigate", { url });
    await this.until(`document.readyState === 'complete' && ${ready}`, `${url} to render`);
  }

  async key(key: string, modifiers = 0) {
    const code: Record<string, number> = { Tab: 9, Enter: 13, Escape: 27, ArrowLeft: 37, ArrowRight: 39 };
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
      ...(text ? { text } : {}),
    });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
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
    const point = await this.evaluate<{ x: number; y: number }>(
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
    await this.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await this.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  async close() {
    this.socket.close();
    this.chromium.kill();
    await new Promise((resolve) => this.chromium.once("exit", resolve));
    rmSync(this.profile, { recursive: true, force: true, maxRetries: 5 });
  }
}
