import { pathToFileURL } from "node:url";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
const root = import.meta.dirname;
await fs.mkdir(".artifacts", { recursive: true });
const server = http.createServer(async (req, res) => {
  try {
    const name = new URL(req.url, "http://localhost").pathname;
    const file = path.join(root, name === "/" ? "index.html" : name.slice(1));
    if (!file.startsWith(root + path.sep)) throw Error();
    const data = await fs.readFile(file);
    res.setHeader(
      "content-type",
      file.endsWith(".mjs")
        ? "text/javascript"
        : file.endsWith(".css")
          ? "text/css"
          : "text/html",
    );
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
let stored = {};
try {
  browser = await chromium.launch({
    ...(process.env.BYOK_TEST_BROWSER
      ? { executablePath: process.env.BYOK_TEST_BROWSER }
      : { channel: "chrome" }),
    args: [
      "--disk-cache-size=1",
      "--media-cache-size=1",
      "--disable-gpu-shader-disk-cache",
    ],
  });
  const page = await browser.newPage({
    viewport: { width: 1280, height: 840 },
  });
  const errors = [];
  const network = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("request", (r) => network.push(r.url()));
  await page.exposeFunction("testSettings", async (command, args) => {
    if (command === "byok_load_settings") return stored;
    if (command === "byok_save_settings") {
      stored = { ...args.settings };
      return null;
    }
  });
  await page.addInitScript(() => {
    const pending = new Map();
    class Channel {
      onmessage = () => {};
    }
    window.__TAURI__ = {
      core: {
        Channel,
        invoke: async (command, args = {}) => {
          if (
            command === "byok_load_settings" ||
            command === "byok_save_settings"
          )
            return window.testSettings(command, args);
          if (command === "byok_models") return ["qa-model"];
          if (command === "byok_cancel") {
            pending.get(args.requestId)?.(new Error("stopped"));
            return;
          }
          if (command === "byok_chat") {
            const text = args.body.messages.at(-1).content;
            if (text === "fail") throw new Error("HTTP 401 Unauthorized");
            const c = args.onEvent;
            c.onmessage({ kind: "start", data: true });
            const send = (content, finish) =>
              c.onmessage({
                kind: "bytes",
                data: [
                  ...new TextEncoder().encode(
                    `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finish }] })}\n\n`,
                  ),
                ],
              });
            if (text === "slow") {
              send("partial", null);
              return new Promise((resolve, reject) =>
                pending.set(args.requestId, reject),
              );
            }
            setTimeout(() => {
              send("Привет из тестового API.", "stop");
              c.onmessage({
                kind: "bytes",
                data: [...new TextEncoder().encode("data: [DONE]\n\n")],
              });
              c.onmessage({ kind: "end" });
            }, 0);
            return;
          }
          throw Error(command);
        },
      },
    };
  });
  await page.goto(origin);
  await page.getByRole("button", { name: "Подключить свой API" }).click();
  await page
    .getByLabel("API Base URL", { exact: true })
    .fill("https://example.invalid/v1");
  await page.getByLabel("API-ключ", { exact: true }).fill("synthetic-secret");
  await page.getByRole("button", { name: "Загрузить модели" }).click();
  await page.getByText("Моделей: 1. Можно ввести ID вручную.").waitFor();
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await page.getByLabel("Сообщение", { exact: true }).fill("Привет");
  await page.getByRole("button", { name: "Отправить ↑" }).click();
  await page.getByText("Привет из тестового API.", { exact: true }).waitFor();
  await page.waitForFunction(() =>
    localStorage.getItem("byok-chats-v1")?.includes("Привет из тестового API."),
  );
  assert.ok(
    !(
      await page.evaluate(() => localStorage.getItem("byok-chats-v1"))
    ).includes("synthetic-secret"),
  );
  await page.screenshot({ path: ".artifacts/byok-desktop.png" });
  await page.reload();
  await page.getByText("Привет из тестового API.", { exact: true }).waitFor();
  await page.getByLabel("Сообщение", { exact: true }).fill("slow");
  await page.getByRole("button", { name: "Отправить ↑" }).click();
  await page.getByText("partial", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Остановить", exact: true }).click();
  await page
    .getByRole("status")
    .filter({ hasText: "Ответ остановлен." })
    .waitFor();
  await page.getByLabel("Сообщение", { exact: true }).fill("fail");
  await page.getByRole("button", { name: "Отправить ↑" }).click();
  await page.getByRole("status").filter({ hasText: "401" }).waitFor();
  await page.getByLabel("Сообщение", { exact: true }).fill("retry");
  await page.getByRole("button", { name: "Отправить ↑" }).click();
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".message.assistant:not(.error)").length === 2,
  );
  await page.setViewportSize({ width: 760, height: 700 });
  await page.screenshot({ path: ".artifacts/byok-narrow.png" });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
    false,
  );
  assert.deepEqual(errors, []);
  assert.ok(network.every((u) => u.startsWith(origin)));
  console.log(
    JSON.stringify(
      {
        result: "PASS",
        checks: [
          "settings and models",
          "streaming chat",
          "no key in history",
          "reload history",
          "cancellation",
          "401 and retry",
          "narrow layout",
        ],
        networkOrigins: [...new Set(network.map((u) => new URL(u).origin))],
        nativeBridge: "MOCKED (browser UI check only)",
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  await new Promise((r) => server.close(r));
}
