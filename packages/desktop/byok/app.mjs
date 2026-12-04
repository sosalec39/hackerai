import DEFAULT_PROMPT from "./default-prompt.mjs";
import { CompletionStream, requestBody } from "./api.mjs";
const $ = (id) => document.getElementById(id);
const invoke = (...args) => window.__TAURI__.core.invoke(...args);
let settings = {
  base_url: "",
  api_key: "",
  model: "",
  system_prompt: DEFAULT_PROMPT,
  stream: true,
};
let chats = [];
let activeId = null;
let running = null;
let attachment = null;
const welcome = $("welcome");

function saveHistory() {
  try {
    localStorage.setItem("byok-chats-v1", JSON.stringify(chats));
  } catch {
    $("status").textContent =
      "Не удалось сохранить историю: проверь свободное место.";
  }
}
function currentChat() {
  return chats.find((chat) => chat.id === activeId);
}
function safeError(error) {
  let text = String(error?.message || error);
  if (settings.api_key) text = text.split(settings.api_key).join("[REDACTED]");
  return text;
}
function sidebar() {
  $("history").replaceChildren();
  for (const chat of chats) {
    const button = document.createElement("button");
    button.className = `history-item${chat.id === activeId ? " active" : ""}`;
    const title = document.createElement("span");
    title.textContent = chat.title;
    const remove = document.createElement("span");
    remove.className = "delete";
    remove.textContent = "×";
    remove.title = "Удалить чат";
    remove.onclick = (event) => {
      event.stopPropagation();
      if (running) return;
      if (!confirm("Удалить этот чат с компьютера?")) return;
      chats = chats.filter((item) => item.id !== chat.id);
      if (activeId === chat.id) activeId = chats[0]?.id || null;
      saveHistory();
      render();
    };
    button.append(title, remove);
    button.onclick = () => {
      if (!running) {
        activeId = chat.id;
        render();
      }
    };
    $("history").append(button);
  }
}
function formatted(body, text) {
  body.replaceChildren();
  // Use DOM text nodes only: model/user output cannot execute HTML or scripts.
  const parts = text.split(/```[^\n]*\n([\s\S]*?)(?:```|$)/g);
  parts.forEach((part, index) => {
    const node = document.createElement(index % 2 ? "pre" : "span");
    node.textContent = part;
    body.append(node);
  });
}
function messageNode(message) {
  const node = document.createElement("article");
  node.className = `message ${message.role}${message.error ? " error" : ""}`;
  const head = document.createElement("div");
  head.className = "message-head";
  head.textContent =
    message.role === "user"
      ? "ТЫ"
      : message.error
        ? "HACKERAI · ОТВЕТ НЕ ЗАВЕРШЁН"
        : "HACKERAI";
  const copy = document.createElement("button");
  copy.className = "copy";
  copy.textContent = "Копировать";
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      copy.textContent = "Скопировано";
    } catch {
      $("status").textContent = "Буфер обмена недоступен.";
    }
  };
  head.append(copy);
  const body = document.createElement("div");
  body.className = "body";
  formatted(body, message.content);
  node.append(head, body);
  $("messages").append(node);
  return { node, body };
}
function render() {
  sidebar();
  $("messages").replaceChildren();
  const chat = currentChat();
  if (!chat?.messages.length) $("messages").append(welcome);
  else chat.messages.forEach(messageNode);
  $("model-badge").textContent = settings.model || "Модель не выбрана";
  $("messages").scrollTop = $("messages").scrollHeight;
}
function openSettings() {
  $("base-url").value = settings.base_url;
  $("api-key").value = settings.api_key;
  $("model").value = settings.model;
  $("system-prompt").value = settings.system_prompt;
  $("stream").checked = settings.stream;
  $("settings-status").textContent = "";
  $("settings").showModal();
}
function formSettings() {
  return {
    base_url: $("base-url").value.trim(),
    api_key: $("api-key").value.trim(),
    model: $("model").value.trim(),
    system_prompt: $("system-prompt").value,
    stream: $("stream").checked,
  };
}
$("settings-button").onclick = openSettings;
$("connect").onclick = openSettings;
$("close-settings").onclick = () => $("settings").close();
$("default-prompt").onclick = () => {
  $("system-prompt").value = DEFAULT_PROMPT;
};
$("show-key").onclick = () => {
  $("api-key").type = $("api-key").type === "password" ? "text" : "password";
  $("show-key").textContent =
    $("api-key").type === "password" ? "Показать" : "Скрыть";
};
$("load-models").onclick = async () => {
  $("load-models").disabled = true;
  $("settings-status").textContent = "Запрашиваю /models…";
  try {
    const models = await invoke("byok_models", { settings: formSettings() });
    $("models").replaceChildren();
    for (const model of models) {
      const option = document.createElement("option");
      option.value = model;
      $("models").append(option);
    }
    if (!$("model").value && models.length) $("model").value = models[0];
    $("settings-status").textContent =
      `Моделей: ${models.length}. Можно ввести ID вручную.`;
  } catch (error) {
    $("settings-status").textContent = safeError(error);
  } finally {
    $("load-models").disabled = false;
  }
};
$("settings-form").onsubmit = async (event) => {
  event.preventDefault();
  if (running) {
    $("settings-status").textContent = "Сначала останови текущий ответ.";
    return;
  }
  const next = formSettings();
  try {
    await invoke("byok_save_settings", { settings: next });
    settings = next;
    $("settings").close();
    $("status").textContent = "";
    render();
  } catch (error) {
    $("settings-status").textContent = safeError(error);
  }
};
$("prompt-file").onchange = async (event) => {
  const file = event.target.files[0];
  if (file && file.size <= 1024 * 1024)
    $("system-prompt").value = await file.text();
  else if (file)
    $("settings-status").textContent = "Промпт должен быть меньше 1 МБ.";
  event.target.value = "";
};
$("attachment").onchange = async (event) => {
  const file = event.target.files[0];
  if (file && file.size > 2 * 1024 * 1024) {
    $("status").textContent = "Текстовый файл должен быть меньше 2 МБ.";
    return;
  }
  if (file) {
    attachment = { name: file.name, text: await file.text() };
    $("attachment-label").textContent = `${file.name} · нажми, чтобы убрать`;
  }
  event.target.value = "";
};
$("attachment-label").onclick = () => {
  attachment = null;
  $("attachment-label").textContent = "";
};
$("new-chat").onclick = () => {
  if (!running) {
    activeId = null;
    $("status").textContent = "";
    render();
    $("input").focus();
  }
};
$("input").onkeydown = (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $("composer").requestSubmit();
  }
};
$("stop").onclick = async () => {
  if (running) {
    running.stopped = true;
    try {
      await invoke("byok_cancel", { requestId: running.id });
    } catch (error) {
      $("status").textContent = safeError(error);
    }
  }
};
$("export-chat").onclick = () => {
  const chat = currentChat();
  if (!chat) return;
  const text = chat.messages
    .map(
      (m) =>
        `## ${m.role === "user" ? "User" : "HackerAI"}${m.error ? " (incomplete)" : ""}\n\n${m.content}`,
    )
    .join("\n\n");
  const link = document.createElement("a");
  const url = URL.createObjectURL(
    new Blob([text], { type: "text/markdown;charset=utf-8" }),
  );
  link.href = url;
  link.download = `hackerai-${chat.id}.md`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
async function submit(event) {
  event.preventDefault();
  if (running) return;
  let text = $("input").value.trim();
  if (!text && !attachment) return;
  if (!settings.base_url || !settings.model) {
    openSettings();
    return;
  }
  if (attachment)
    text += `\n\n--- file: ${attachment.name} ---\n${attachment.text}\n--- end file ---`;
  let chat = currentChat();
  if (!chat) {
    chat = {
      id: crypto.randomUUID(),
      title: (text.split("\n")[0] || "Файл").slice(0, 60),
      messages: [],
    };
    chats.unshift(chat);
    activeId = chat.id;
  }
  chat.messages.push({ role: "user", content: text });
  let body;
  try {
    body = requestBody(settings, chat.messages);
  } catch (error) {
    $("status").textContent = safeError(error);
    chat.messages.pop();
    return;
  }
  saveHistory();
  const answer = { role: "assistant", content: "" };
  chat.messages.push(answer);
  $("input").value = "";
  attachment = null;
  $("attachment-label").textContent = "";
  $("status").textContent = "";
  running = { id: crypto.randomUUID(), stopped: false };
  const run = running;
  $("send").disabled = true;
  $("stop").hidden = false;
  $("settings-button").disabled = true;
  render();
  const bodyNode = $("messages").lastElementChild.querySelector(".body");
  const parser = new CompletionStream((fullText) => {
    answer.content = fullText;
    bodyNode.textContent = fullText;
    $("messages").scrollTop = $("messages").scrollHeight;
  });
  const channel = new window.__TAURI__.core.Channel();
  let parseError = null;
  let finishDelivery;
  const delivered = new Promise((resolve) => {
    finishDelivery = resolve;
  });
  let deliveryTimer;
  channel.onmessage = (event) => {
    if (event.kind === "end") {
      finishDelivery();
      return;
    }
    if (parseError) return;
    try {
      parser.event(event);
    } catch (error) {
      parseError = error;
      invoke("byok_cancel", { requestId: run.id }).catch(() => {});
    }
  };
  try {
    await invoke("byok_chat", {
      settings: { ...settings },
      body,
      requestId: run.id,
      onEvent: channel,
    });
    // Large Tauri channel payloads can be fetched asynchronously after invoke
    // resolves. Wait for the ordered end marker before parsing final EOF.
    await Promise.race([
      delivered,
      new Promise((_, reject) => {
        deliveryTimer = setTimeout(
          () => reject(new Error("Не доставлен конец ответа API")),
          10000,
        );
      }),
    ]);
    if (parseError) throw parseError;
    if (run.stopped) throw new Error("Запрос остановлен");
    parser.end();
  } catch (error) {
    answer.error = true;
    $("status").textContent = run.stopped
      ? "Ответ остановлен. Неполный ответ не отправляется в следующие запросы."
      : safeError(parseError || error);
    if (!answer.content)
      answer.content = run.stopped
        ? "Ответ остановлен."
        : "Ответ не получен. Проверь настройки API и повтори сообщение.";
  } finally {
    clearTimeout(deliveryTimer);
    running = null;
    $("send").disabled = false;
    $("stop").hidden = true;
    $("settings-button").disabled = false;
    saveHistory();
    render();
    $("input").focus();
  }
}
$("composer").onsubmit = submit;
window.addEventListener("beforeunload", () => {
  if (running) invoke("byok_cancel", { requestId: running.id }).catch(() => {});
});
try {
  const data = JSON.parse(localStorage.getItem("byok-chats-v1") || "[]");
  if (Array.isArray(data))
    chats = data.filter(
      (c) =>
        typeof c.id === "string" &&
        typeof c.title === "string" &&
        Array.isArray(c.messages),
    );
} catch {
  $("status").textContent =
    "Сохранённая история повреждена; можно начать новый чат.";
}
try {
  const saved = await invoke("byok_load_settings");
  settings = {
    ...settings,
    ...saved,
    system_prompt: saved.system_prompt || DEFAULT_PROMPT,
  };
} catch (error) {
  $("status").textContent = safeError(error);
}
activeId = chats[0]?.id || null;
render();
