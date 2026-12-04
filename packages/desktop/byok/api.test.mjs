import test from "node:test";
import assert from "node:assert/strict";
import { CompletionStream, requestBody } from "./api.mjs";

test("SSE survives individual UTF-8 byte chunks and CRLF, with usage-only frame", () => {
  let visible = "";
  const parser = new CompletionStream((text) => {
    visible = text;
  });
  parser.event({ kind: "start", data: true });
  const wire =
    'data: {"choices":[{"index":0,"delta":{"content":"Привет 🦍"}}]}\r\n\r\ndata: {"choices":[],"usage":{"total_tokens":3}}\r\n\r\ndata: [DONE]\r\n\r\n';
  for (const byte of new TextEncoder().encode(wire))
    parser.event({ kind: "bytes", data: [byte] });
  assert.equal(parser.end(), "Привет 🦍");
  assert.equal(visible, "Привет 🦍");
});

test("partial disconnect preserves visible text but reports incomplete response", () => {
  const parser = new CompletionStream(() => {});
  parser.event({ kind: "start", data: true });
  parser.event({
    kind: "bytes",
    data: new TextEncoder().encode(
      'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
    ),
  });
  assert.throws(() => parser.end(), /оборвалось/);
  assert.equal(parser.text, "partial");
});

test("non-streaming JSON, empty response and provider error are distinguished", () => {
  const parser = new CompletionStream(() => {});
  parser.event({
    kind: "bytes",
    data: new TextEncoder().encode(
      '{"choices":[{"message":{"content":"OK"}}]}',
    ),
  });
  assert.equal(parser.end(), "OK");
  const empty = new CompletionStream(() => {});
  empty.json = '{"choices":[]}';
  assert.throws(() => empty.end(), /пустой/);
  const error = new CompletionStream(() => {});
  error.json = '{"error":{"message":"invalid key"}}';
  assert.throws(() => error.end(), /invalid key/);
});

test("API payload contains selected model and prompt, excludes failed partial responses and key", () => {
  const body = requestBody(
    {
      model: "custom-model",
      api_key: "secret",
      system_prompt: "my prompt",
      stream: true,
    },
    [
      { role: "user", content: "hello" },
      { role: "assistant", content: "incomplete", error: true },
      { role: "user", content: "retry" },
    ],
  );
  assert.deepEqual(body, {
    model: "custom-model",
    messages: [
      { role: "system", content: "my prompt" },
      { role: "user", content: "hello" },
      { role: "user", content: "retry" },
    ],
    stream: true,
  });
  assert.ok(!JSON.stringify(body).includes("secret"));
});
