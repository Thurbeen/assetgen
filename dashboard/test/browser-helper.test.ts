import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Browser, findChromium } from "./browser.ts";

const chromium = findChromium();
const page = (text: string) => `data:text/html,<p>${text}</p>`;

describe("the browser helper", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  before(async () => {
    browser = await Browser.launch(chromium as string);
  });
  after(async () => {
    await browser?.close();
  });

  test("until keeps waiting when a navigation cuts one of its checks short", async () => {
    await browser.open(page("first"), "true");
    const send = browser.send.bind(browser);
    let cut = false;
    browser.send = async (method, params) => {
      if (method === "Runtime.evaluate" && !cut) {
        cut = true;
        await send("Page.navigate", { url: page("second") });
        throw new Error("Inspected target navigated or closed");
      }
      return send(method, params);
    };
    try {
      await browser.until("document.body?.textContent === 'second'", "the second page");
    } finally {
      browser.send = send;
    }
    assert.ok(cut, "a check was cut short");
  });
});
