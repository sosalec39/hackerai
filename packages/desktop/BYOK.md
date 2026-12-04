# HackerAI BYOK Desktop

Personal standalone Windows build of the upstream HackerAI Tauri package.
It embeds a local Ask interface and calls the OpenAI-compatible API configured
in **Настройки API**. It does not start the hosted website, WorkOS login,
Convex, Trigger.dev, analytics or the upstream updater.

1. Run `HackerAI-BYOK.exe` (portable) or install the NSIS package.
2. Open **Настройки API** and enter your base URL, key and exact model ID.
3. Optionally click **Загрузить модели**, edit/import the system prompt and save.
4. Send a message. **Остановить** cancels the HTTP request. Disable streaming
   for providers that only return ordinary JSON.

The protocol is `/chat/completions` with Bearer authentication, not the Anthropic
Messages or OpenAI Responses protocols. A bare host gets `/v1` appended; existing
provider path prefixes are preserved. A full chat-completions endpoint is also
accepted. API keys are optional for local providers such as Ollama.

The default system prompt reuses the upstream identity, language, response and
evidence sections. Hosted tools/account instructions are omitted because this
edition has no terminal, web-search or agent tools. A custom `.txt` prompt can
be imported. This is a standalone Ask edition, not the complete hosted product:
cloud Agent execution, payments, findings storage and remote computer control
are not included.

Settings live under the `local.hackerai.byok` app-config directory. The API key
is encrypted using Windows DPAPI for the current Windows user. It is not in
the frontend's local storage or chat exports. Chat text is stored unencrypted
in the app's local WebView profile. Text attachments are sent to the configured
API as part of the message. There are no embedded credentials.

The app's only application HTTP destination is the configured API. Redirects
are rejected, so a provider cannot forward the configured key to another host.
Windows/WebView2 can perform their own platform networking independently.
The EXE is unsigned and requires the Windows WebView2 runtime, as upstream does.
The upstream installation and settings are preserved under their original ID.

## Build

The `Build BYOK Windows` GitHub Actions workflow compiles and tests this feature
on `windows-latest` and uploads the portable EXE, NSIS installer and license.
It does not publish an upstream release or use signing/production credentials.

From `packages/desktop` on a Windows machine with Rust/MSVC and the Tauri CLI:

```powershell
node scripts/build-byok.cjs
pnpm tauri build --ci --features standalone --bundles nsis --config src-tauri/tauri.byok.conf.json -- --locked
```

Run frontend protocol tests from the repository root:

```powershell
node --test packages/desktop/byok/api.test.mjs
```

The workflow also tests actual native HTTP requests against a loopback mock
provider and verifies a Windows DPAPI round trip. Provider credentials and a
real paid inference request are not required for these checks.

Rollback: close the BYOK app and return to the original installed HackerAI.
The standalone mode is selected only by the `standalone` Cargo feature and the
BYOK Tauri config; normal upstream builds retain their original entry point.

Modified distribution of HackerAI; retain the repository's LICENSE, copyright
and additional conditions. This personal build is not an official release.
