//! Standalone entry point: deliberately starts neither hosted auth nor updater.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Mutex, time::Duration};
use tauri::{ipc::Channel, Manager};
use tokio::sync::oneshot;

const MAX_RESPONSE: usize = 16 * 1024 * 1024;
const MAX_REQUEST: usize = 8 * 1024 * 1024;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub system_prompt: String,
    pub stream: bool,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct SavedSettings {
    base_url: String,
    encrypted_key: String,
    model: String,
    system_prompt: String,
    stream: bool,
}

#[derive(Default)]
struct Requests(Mutex<HashMap<String, oneshot::Sender<()>>>);

#[derive(Clone, Serialize)]
#[serde(tag = "kind", content = "data", rename_all = "snake_case")]
enum StreamEvent {
    Start(bool),
    Bytes(Vec<u8>),
    End,
}

fn endpoint(base: &str, operation: &str) -> Result<url::Url, String> {
    let mut url = url::Url::parse(base.trim()).map_err(|_| "Укажи полный API Base URL".to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Base URL должен быть HTTP(S), без пароля, query и fragment".into());
    }
    let mut prefix = url.path().trim_end_matches('/').to_string();
    for suffix in ["/chat/completions", "/models"] {
        if prefix.ends_with(suffix) {
            prefix.truncate(prefix.len() - suffix.len());
            break;
        }
    }
    if prefix.is_empty() {
        prefix.push_str("/v1");
    }
    url.set_path(&format!("{prefix}/{operation}"));
    Ok(url)
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|e| e.to_string())
}

fn request(settings: &Settings, operation: &str) -> Result<reqwest::RequestBuilder, String> {
    let target = endpoint(&settings.base_url, operation)?;
    let builder = if operation == "models" {
        client()?.get(target)
    } else {
        client()?.post(target)
    };
    Ok(if settings.api_key.is_empty() {
        builder
    } else {
        builder.bearer_auth(&settings.api_key)
    })
}

fn redact(text: &str, key: &str) -> String {
    let safe = if key.is_empty() { text.to_string() } else { text.replace(key, "[REDACTED]") };
    safe.chars().take(2000).collect()
}

async fn bounded_body(mut response: reqwest::Response) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
        if bytes.len() + chunk.len() > MAX_RESPONSE {
            return Err("Ответ API превышает 16 МБ".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn checked(response: reqwest::Response, key: &str) -> Result<reqwest::Response, String> {
    if response.status().is_success() {
        return Ok(response);
    }
    let status = response.status();
    let bytes = bounded_body(response).await?;
    Err(format!("HTTP {status}: {}", redact(&String::from_utf8_lossy(&bytes), key)))
}

async fn complete(
    settings: &Settings,
    body: Value,
    mut cancel: oneshot::Receiver<()>,
    mut emit: impl FnMut(StreamEvent) -> Result<(), String>,
) -> Result<(), String> {
    if !body.get("messages").is_some_and(Value::is_array) {
        return Err("В запросе отсутствуют messages".into());
    }
    if serde_json::to_vec(&body).map_err(|e| e.to_string())?.len() > MAX_REQUEST {
        return Err("История превышает 8 МБ: начни новый чат".into());
    }
    let operation = async {
        let response = request(settings, "chat/completions")?
            .json(&body).send().await.map_err(|e| e.to_string())?;
        let mut response = checked(response, &settings.api_key).await?;
        let sse = response.headers().get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()).is_some_and(|s| s.contains("text/event-stream"));
        emit(StreamEvent::Start(sse))?;
        let mut received = 0;
        while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
            received += chunk.len();
            if received > MAX_RESPONSE { return Err("Ответ API превышает 16 МБ".into()); }
            emit(StreamEvent::Bytes(chunk.to_vec()))?;
        }
        emit(StreamEvent::End)?;
        Ok(())
    };
    tokio::select! {
        result = operation => result,
        _ = &mut cancel => Err("Запрос остановлен".into()),
    }
}

#[tauri::command]
async fn byok_models(settings: Settings) -> Result<Vec<String>, String> {
    let response = request(&settings, "models")?.send().await.map_err(|e| e.to_string())?;
    let data: Value = serde_json::from_slice(&bounded_body(checked(response, &settings.api_key).await?).await?)
        .map_err(|_| "API вернул не JSON со списком моделей".to_string())?;
    let list = data.get("data").and_then(Value::as_array).ok_or("В ответе нет массива data")?;
    let mut models: Vec<_> = list.iter().filter_map(|m| m.get("id").and_then(Value::as_str).map(str::to_string)).collect();
    models.sort();
    models.dedup();
    Ok(models)
}

#[tauri::command]
async fn byok_chat(settings: Settings, body: Value, request_id: String,
    on_event: Channel<StreamEvent>, state: tauri::State<'_, Requests>) -> Result<(), String> {
    let (sender, receiver) = oneshot::channel();
    {
        let mut requests = state.0.lock().map_err(|_| "Request lock poisoned")?;
        if !requests.is_empty() { return Err("Предыдущий запрос ещё выполняется".into()); }
        requests.insert(request_id.clone(), sender);
    }
    let result = complete(&settings, body, receiver, |event| on_event.send(event).map_err(|e| e.to_string())).await;
    state.0.lock().map_err(|_| "Request lock poisoned")?.remove(&request_id);
    result.map_err(|e| redact(&e, &settings.api_key))
}

#[tauri::command]
fn byok_cancel(request_id: String, state: tauri::State<'_, Requests>) -> Result<(), String> {
    // Keep the entry until the HTTP future has been dropped and byok_chat exits.
    if let Some(sender) = state.0.lock().map_err(|_| "Request lock poisoned")?.get_mut(&request_id) {
        let (replacement, _) = oneshot::channel();
        let _ = std::mem::replace(sender, replacement).send(());
    }
    Ok(())
}

#[cfg(windows)]
fn protect(bytes: &[u8], encrypt: bool) -> Result<Vec<u8>, String> {
    #[repr(C)]
    struct Blob { len: u32, data: *mut u8 }
    #[link(name = "crypt32")]
    unsafe extern "system" {
        fn CryptProtectData(input: *const Blob, description: *const u16, entropy: *const Blob,
            reserved: *mut std::ffi::c_void, prompt: *mut std::ffi::c_void, flags: u32, output: *mut Blob) -> i32;
        fn CryptUnprotectData(input: *const Blob, description: *mut *mut u16, entropy: *const Blob,
            reserved: *mut std::ffi::c_void, prompt: *mut std::ffi::c_void, flags: u32, output: *mut Blob) -> i32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" { fn LocalFree(pointer: *mut std::ffi::c_void) -> *mut std::ffi::c_void; }
    let input = Blob { len: u32::try_from(bytes.len()).map_err(|_| "Key too large")?, data: bytes.as_ptr() as *mut u8 };
    let mut output = Blob { len: 0, data: std::ptr::null_mut() };
    unsafe {
        let ok = if encrypt {
            CryptProtectData(&input, std::ptr::null(), std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut(), 1, &mut output)
        } else {
            CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut(), 1, &mut output)
        };
        if ok == 0 { return Err(format!("Windows DPAPI: {}", std::io::Error::last_os_error())); }
        let result = std::slice::from_raw_parts(output.data, output.len as usize).to_vec();
        LocalFree(output.data.cast());
        Ok(result)
    }
}

#[cfg(not(windows))]
fn protect(_: &[u8], _: bool) -> Result<Vec<u8>, String> { Err("Хранение ключа поддерживается в Windows-сборке".into()) }

#[tauri::command]
fn byok_load_settings(app: tauri::AppHandle) -> Result<Settings, String> {
    let file = app.path().app_config_dir().map_err(|e| e.to_string())?.join("settings.json");
    if !file.exists() { return Ok(Settings { stream: true, ..Default::default() }); }
    let saved: SavedSettings = serde_json::from_slice(&std::fs::read(file).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let key = if saved.encrypted_key.is_empty() { String::new() } else {
        String::from_utf8(protect(&STANDARD.decode(saved.encrypted_key).map_err(|e| e.to_string())?, false)?).map_err(|e| e.to_string())?
    };
    Ok(Settings { base_url: saved.base_url, api_key: key, model: saved.model, system_prompt: saved.system_prompt, stream: saved.stream })
}

#[tauri::command]
fn byok_save_settings(settings: Settings, app: tauri::AppHandle) -> Result<(), String> {
    endpoint(&settings.base_url, "models")?;
    let folder = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    let saved = SavedSettings {
        base_url: settings.base_url, model: settings.model, system_prompt: settings.system_prompt, stream: settings.stream,
        encrypted_key: if settings.api_key.is_empty() { String::new() } else { STANDARD.encode(protect(settings.api_key.as_bytes(), true)?) },
    };
    let temporary = folder.join("settings.tmp.json");
    std::fs::write(&temporary, serde_json::to_vec_pretty(&saved).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    // Windows rename does not replace an existing destination; MoveFileEx does.
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        unsafe extern "system" { fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32; }
        let from: Vec<u16> = temporary.as_os_str().encode_wide().chain(Some(0)).collect();
        let to: Vec<u16> = folder.join("settings.json").as_os_str().encode_wide().chain(Some(0)).collect();
        if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 1 | 8) } == 0 { return Err(std::io::Error::last_os_error().to_string()); }
    }
    #[cfg(not(windows))]
    std::fs::rename(temporary, folder.join("settings.json")).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .manage(Requests::default())
        .invoke_handler(tauri::generate_handler![byok_load_settings, byok_save_settings, byok_models, byok_chat, byok_cancel])
        .run(tauri::generate_context!())
        .expect("Failed to start HackerAI BYOK");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::{Read, Write}, net::TcpListener};

    #[test]
    fn endpoint_preserves_provider_prefix_and_accepts_full_endpoint() {
        for (base, expected) in [
            ("https://example.invalid", "https://example.invalid/v1/models"),
            ("https://example.invalid/openai/v1/", "https://example.invalid/openai/v1/models"),
            ("http://127.0.0.1:1234/v1/chat/completions", "http://127.0.0.1:1234/v1/models"),
        ] { assert_eq!(endpoint(base, "models").unwrap().as_str(), expected); }
        assert!(endpoint("https://example.invalid/v1?key=secret", "models").is_err());
        assert!(endpoint("file:///tmp/api", "models").is_err());
    }

    fn mock_server(response: &'static str) -> (String, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}/v1", listener.local_addr().unwrap());
        let thread = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = Vec::new();
            let mut buf = [0; 4096];
            loop {
                let count = socket.read(&mut buf).unwrap();
                if count == 0 { break; }
                request.extend_from_slice(&buf[..count]);
                let text = String::from_utf8_lossy(&request);
                if let Some((headers, body)) = text.split_once("\r\n\r\n") {
                    let size: usize = headers.lines().find_map(|line| line.to_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap())).unwrap_or(0);
                    if body.len() >= size { break; }
                }
            }
            socket.write_all(response.as_bytes()).unwrap();
            String::from_utf8(request).unwrap()
        });
        (address, thread)
    }

    #[tokio::test]
    async fn custom_api_receives_key_model_and_messages_and_streams_utf8() {
        let (base, server) = mock_server("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"Привет\"}}]}\n\ndata: [DONE]\n\n");
        let settings = Settings { base_url: base, api_key: "test-only-key".into(), ..Default::default() };
        let body = json!({"model":"my-custom-model","messages":[{"role":"user","content":"hello"}],"stream":true});
        let (_sender, cancel) = oneshot::channel();
        let mut received = Vec::new();
        complete(&settings, body, cancel, |event| { if let StreamEvent::Bytes(bytes) = event { received.extend(bytes); } Ok(()) }).await.unwrap();
        assert!(String::from_utf8(received).unwrap().contains("Привет"));
        let request = server.join().unwrap();
        assert!(request.starts_with("POST /v1/chat/completions HTTP/1.1"));
        assert!(request.to_lowercase().contains("authorization: bearer test-only-key"));
        let body: Value = serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body["model"], "my-custom-model");
        assert_eq!(body["messages"][0]["content"], "hello");
    }

    #[tokio::test]
    async fn http_error_is_returned_and_key_is_redacted() {
        let (base, server) = mock_server("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\ninvalid test-only-key");
        let settings = Settings { base_url: base, api_key: "test-only-key".into(), ..Default::default() };
        let (_sender, cancel) = oneshot::channel();
        let error = complete(&settings, json!({"messages":[]}), cancel, |_| Ok(())).await.unwrap_err();
        assert!(error.contains("401"));
        assert!(!error.contains("test-only-key"));
        server.join().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn saved_key_is_encrypted_and_recovers_for_current_windows_user() {
        let key = b"synthetic-key-for-dpapi-test";
        let cipher = protect(key, true).unwrap();
        assert_ne!(cipher, key);
        assert_eq!(protect(&cipher, false).unwrap(), key);
    }
}
