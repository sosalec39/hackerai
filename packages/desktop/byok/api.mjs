export function contentText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value))
    return value.map((part) => part.text || "").join("");
  return "";
}

// Handles split UTF-8 bytes, CRLF, multiple data lines and usage-only frames.
export class CompletionStream {
  constructor(onText) {
    this.onText = onText;
    this.decoder = new TextDecoder();
    this.buffer = "";
    this.json = "";
    this.data = [];
    this.sse = false;
    this.finished = false;
    this.text = "";
    this.sawContent = false;
  }
  emit(text) {
    this.text += text;
    this.sawContent ||= !!text;
    if (text) this.onText(this.text);
  }
  frame() {
    if (!this.data.length) return;
    const text = this.data.join("\n");
    this.data = [];
    if (text.trim() === "[DONE]") {
      this.finished = true;
      return;
    }
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error("API вернул повреждённый SSE JSON");
    }
    if (value.error) throw new Error(value.error.message || "Ошибка API");
    for (const choice of value.choices || []) {
      if (choice.index && choice.index !== 0) continue;
      this.emit(contentText(choice.delta?.content));
      if (choice.finish_reason === "length")
        throw new Error("Ответ обрезан лимитом токенов API");
      if (choice.finish_reason === "content_filter")
        throw new Error("Провайдер остановил ответ фильтром");
      if (choice.finish_reason) this.finished = true;
    }
  }
  feed(value) {
    if (!this.sse) {
      this.json += value;
      return;
    }
    this.buffer += value;
    let newline;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) this.frame();
      else if (line.startsWith("data:"))
        this.data.push(line.slice(5).replace(/^ /, ""));
    }
  }
  event(event) {
    if (event.kind === "start") this.sse = event.data;
    else if (event.kind === "bytes")
      this.feed(
        this.decoder.decode(new Uint8Array(event.data), { stream: true }),
      );
  }
  end() {
    this.feed(this.decoder.decode());
    if (this.sse) {
      if (this.buffer) this.feed("\n");
      this.frame();
      if (!this.finished)
        throw new Error("Соединение оборвалось до завершения ответа");
    } else {
      let value;
      try {
        value = JSON.parse(this.json);
      } catch {
        throw new Error("API вернул не JSON: проверь Base URL");
      }
      if (value.error) throw new Error(value.error.message || "Ошибка API");
      if (!Array.isArray(value.choices))
        throw new Error("В ответе API отсутствует choices");
      const choice = value.choices[0];
      this.emit(contentText(choice?.message?.content));
      if (choice?.finish_reason === "length")
        throw new Error("Ответ обрезан лимитом токенов API");
    }
    if (!this.sawContent) throw new Error("API вернул пустой текстовый ответ");
    return this.text;
  }
}

export function requestBody(settings, messages) {
  if (!settings.model.trim()) throw new Error("Укажи ID модели в настройках");
  const history = messages
    .filter((message) => !message.error && message.content)
    .map(({ role, content }) => ({ role, content }));
  return {
    model: settings.model.trim(),
    messages: [
      ...(settings.system_prompt.trim()
        ? [{ role: "system", content: settings.system_prompt }]
        : []),
      ...history,
    ],
    stream: settings.stream,
  };
}
