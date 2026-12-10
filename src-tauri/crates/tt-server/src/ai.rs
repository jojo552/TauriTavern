//! Generation request ownership and operator-approved access checks for one browser session.
//!
//! The shared generation runtime keys streams and cancellations by a process-wide ID. Browser IDs
//! are mapped to server-generated IDs, so one page can never read, close or cancel another page's
//! generation, and two pages using the same client ID cannot collide.

use std::collections::HashMap;
use std::sync::Mutex;

use async_trait::async_trait;
use serde::Serialize;
use serde_json::Value;
use tt_adapter_observability::llm_api_logs::preview_chat_completion_request;
use tt_application::dto::chat_completion_dto::{
    ChatCompletionGenerateRequestDto, ChatCompletionStatusRequestDto,
};
use tt_application::dto::horde_dto::HordeTextGenerationRequestDto;
use tt_application::dto::text_completion_dto::{
    TextCompletionEncodeRequestDto, TextCompletionGenerateRequestDto,
    TextCompletionOllamaDownloadRequestDto, TextCompletionPropsRequestDto,
    TextCompletionStatusRequestDto, TextCompletionTabbyDownloadRequestDto,
};
use tt_application::services::external_import_service::{
    DownloadSources, ImportSourceAccessService,
};
use tt_application::services::user_grants::UserGrants;
use tt_domain::errors::DomainError;
use tt_domain::models::endpoint_url::http_origin;
use tt_runtime::CoreServices;
use url::Url;

use crate::error::CommandError;

const MAX_ACTIVE: usize = 16;

#[derive(Default)]
pub struct AiSession {
    streams: Mutex<HashMap<String, String>>,
    generations: Mutex<HashMap<String, String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GenerationNotificationStateDto {
    enabled: bool,
    background_shows_progress_ui: bool,
}

pub(crate) fn client_id(args: &Value, name: &str) -> Result<String, CommandError> {
    let id = args
        .get(name)
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if id.is_empty()
        || id.len() > 128
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(CommandError::BadRequest(format!("Invalid {name}")));
    }
    Ok(id.to_string())
}

pub(crate) fn arg<T: serde::de::DeserializeOwned>(
    args: &Value,
    name: &str,
) -> Result<T, CommandError> {
    serde_json::from_value(args.get(name).cloned().unwrap_or(Value::Null))
        .map_err(|error| CommandError::BadRequest(format!("Invalid argument {name}: {error}")))
}

fn to_json(value: impl Serialize) -> Result<Value, CommandError> {
    serde_json::to_value(value)
        .map_err(|error| CommandError::InternalServerError(error.to_string()))
}

/// The browser has no trusted confirmation dialog. Endpoints are approved by the operator.
pub async fn ensure_endpoint_granted(
    services: &CoreServices,
    endpoint: Option<&Url>,
) -> Result<(), CommandError> {
    let Some(endpoint) = endpoint else {
        return Ok(());
    };
    let origin = http_origin(endpoint)?;
    if services
        .user_endpoint_access_service
        .is_allowed(&origin)
        .await
    {
        return Ok(());
    }
    Err(CommandError::Unauthorized(format!(
        "Endpoint {origin} is not approved for this server. The operator must start tt-server with --allow-endpoint {origin}"
    )))
}

/// Pre-approved and operator-approved import origins; the browser has no native confirmation dialog.
pub struct ServerImportSources<'a>(pub &'a ImportSourceAccessService);

#[async_trait]
impl DownloadSources for ServerImportSources<'_> {
    async fn allow(&self, url: &Url) -> Result<(), DomainError> {
        let source = http_origin(url)?;
        if self.0.is_allowed(&source).await {
            return Ok(());
        }
        Err(DomainError::AuthenticationError(format!(
            "Import source {source} is not approved for this server. The operator must start tt-server with --allow-import-source {source}"
        )))
    }
}

fn insert(map: &Mutex<HashMap<String, String>>, client: String) -> Result<String, CommandError> {
    let mut map = map.lock().expect("AI session table poisoned");
    if map.contains_key(&client) {
        return Err(CommandError::Conflict(format!(
            "Request already active: {client}"
        )));
    }
    if map.len() >= MAX_ACTIVE {
        return Err(CommandError::TooManyRequests(
            "Too many active AI requests in this page".into(),
        ));
    }
    let server = format!("web-{}", uuid::Uuid::new_v4().simple());
    map.insert(client, server.clone());
    Ok(server)
}

fn lookup(map: &Mutex<HashMap<String, String>>, client: &str) -> Result<String, CommandError> {
    map.lock()
        .expect("AI session table poisoned")
        .get(client)
        .cloned()
        .ok_or_else(|| CommandError::NotFound(format!("Generation stream not found: {client}")))
}

impl AiSession {
    pub async fn dispatch(
        &self,
        services: &CoreServices,
        command: &str,
        args: &Value,
    ) -> Result<Option<Value>, CommandError> {
        let chat = &services.chat_completion_service;
        let text = &services.text_completion_service;
        let horde = &services.horde_service;
        let runtime = &services.generation_runtime;
        let value = match command {
            // Chat completion.
            "get_chat_completions_status" => {
                let dto: ChatCompletionStatusRequestDto = arg(args, "dto")?;
                let endpoint = chat.resolve_status_user_endpoint(&dto)?;
                ensure_endpoint_granted(services, endpoint.as_ref()).await?;
                chat.get_status(dto).await?
            }
            "generate_chat_completion" => {
                let client = client_id(args, "requestId")?;
                let dto: ChatCompletionGenerateRequestDto = arg(args, "dto")?;
                let endpoint = chat.resolve_generate_user_endpoint(&dto)?;
                ensure_endpoint_granted(services, endpoint.as_ref()).await?;
                let server = insert(&self.generations, client.clone())?;
                let result = match runtime.register_request(&server) {
                    Ok(request) => chat.generate_request(request, dto).await,
                    Err(error) => Err(error),
                };
                self.generations
                    .lock()
                    .expect("AI session table poisoned")
                    .remove(&client);
                result?
            }
            "start_chat_completion_stream" => {
                let client = client_id(args, "streamId")?;
                let dto: ChatCompletionGenerateRequestDto = arg(args, "dto")?;
                let endpoint = chat.resolve_generate_user_endpoint(&dto)?;
                ensure_endpoint_granted(services, endpoint.as_ref()).await?;
                let server = insert(&self.streams, client.clone())?;
                if let Err(error) = chat.start_stream(server, dto).await {
                    self.streams
                        .lock()
                        .expect("AI session table poisoned")
                        .remove(&client);
                    return Err(error.into());
                }
                Value::Null
            }
            "preview_chat_completion_request" => {
                let dto: ChatCompletionGenerateRequestDto = arg(args, "dto")?;
                let request = chat.preview_request(dto).await?;
                to_json(preview_chat_completion_request(
                    request.source,
                    &request.base_url,
                    &request.endpoint_path,
                    &request.payload,
                    &request.body,
                    request.http,
                ))?
            }

            // Text completion.
            "get_text_completions_status" => {
                let dto: TextCompletionStatusRequestDto = arg(args, "dto")?;
                let server = text.prepare_status(dto)?;
                ensure_endpoint_granted(services, server.user_endpoint()).await?;
                to_json(text.get_status(server).await?)?
            }
            "get_text_completions_props" => {
                let dto: TextCompletionPropsRequestDto = arg(args, "dto")?;
                let prepared = text.prepare_props(dto)?;
                ensure_endpoint_granted(services, prepared.user_endpoint()).await?;
                text.get_props(prepared).await?
            }
            "generate_text_completion" => {
                let client = client_id(args, "requestId")?;
                let dto: TextCompletionGenerateRequestDto = arg(args, "dto")?;
                let prepared = text.prepare_generation(dto)?;
                ensure_endpoint_granted(services, prepared.user_endpoint()).await?;
                let server = insert(&self.generations, client.clone())?;
                let result = match runtime.register_request(&server) {
                    Ok(request) => text.generate_request(request, prepared).await,
                    Err(error) => Err(error),
                };
                self.generations
                    .lock()
                    .expect("AI session table poisoned")
                    .remove(&client);
                result?
            }
            "start_text_completion_stream" => {
                let client = client_id(args, "streamId")?;
                let dto: TextCompletionGenerateRequestDto = arg(args, "dto")?;
                let prepared = text.prepare_generation(dto)?;
                ensure_endpoint_granted(services, prepared.user_endpoint()).await?;
                let server = insert(&self.streams, client.clone())?;
                if let Err(error) = text.start_stream(server, prepared).await {
                    self.streams
                        .lock()
                        .expect("AI session table poisoned")
                        .remove(&client);
                    return Err(error.into());
                }
                Value::Null
            }
            "encode_text_completion_tokens" => {
                let dto: TextCompletionEncodeRequestDto = arg(args, "dto")?;
                let prepared = text.prepare_encode(dto)?;
                ensure_endpoint_granted(services, prepared.user_endpoint()).await?;
                to_json(text.encode(prepared).await?)?
            }
            "download_ollama_model" => {
                let dto: TextCompletionOllamaDownloadRequestDto = arg(args, "dto")?;
                let prepared = text.prepare_ollama_download(dto)?;
                ensure_endpoint_granted(services, prepared.user_endpoint()).await?;
                text.download(prepared).await?;
                Value::Null
            }
            "download_tabby_model" => {
                let dto: TextCompletionTabbyDownloadRequestDto = arg(args, "dto")?;
                let prepared = text.prepare_tabby_download(dto)?;
                ensure_endpoint_granted(services, prepared.user_endpoint()).await?;
                text.download(prepared).await?;
                Value::Null
            }

            // AI Horde.
            "check_horde_status" => {
                horde.check_status().await?;
                Value::Null
            }
            "get_horde_text_workers" => horde.text_workers(arg(args, "force")?).await?,
            "get_horde_text_models" => horde.text_models(arg(args, "force")?).await?,
            "get_horde_user_info" => to_json(horde.user_info().await?)?,
            "start_horde_text_stream" => {
                let client = client_id(args, "streamId")?;
                let dto: HordeTextGenerationRequestDto = arg(args, "dto")?;
                let server = insert(&self.streams, client.clone())?;
                if let Err(error) = horde.start_text_stream(server, dto).await {
                    self.streams
                        .lock()
                        .expect("AI session table poisoned")
                        .remove(&client);
                    return Err(error.into());
                }
                Value::Null
            }

            // Shared generation stream & cancellation runtime.
            "get_generation_notification_state" => to_json(GenerationNotificationStateDto {
                enabled: runtime.notifications_enabled(),
                background_shows_progress_ui: runtime.background_shows_progress_ui(),
            })?,
            "read_generation_stream" => {
                let server = lookup(&self.streams, &client_id(args, "streamId")?)?;
                to_json(runtime.read_stream(&server, arg(args, "afterSeq")?).await?)?
            }
            "close_generation_stream" => {
                let client = client_id(args, "streamId")?;
                let server = self
                    .streams
                    .lock()
                    .expect("AI session table poisoned")
                    .remove(&client);
                if let Some(server) = server {
                    runtime.close_stream(&server).await;
                }
                Value::Null
            }
            "cancel_generation" => {
                let client = client_id(args, "requestId")?;
                let server = self
                    .generations
                    .lock()
                    .expect("AI session table poisoned")
                    .get(&client)
                    .cloned();
                if let Some(server) = server {
                    runtime.cancel_request(&server);
                }
                Value::Null
            }
            _ => return Ok(None),
        };
        Ok(Some(value))
    }

    /// A closed page cannot read its streams; stop the upstream requests it started.
    pub async fn close_all(&self, services: &CoreServices) {
        let streams: Vec<_> = self
            .streams
            .lock()
            .expect("AI session table poisoned")
            .drain()
            .map(|(_, id)| id)
            .collect();
        let generations: Vec<_> = self
            .generations
            .lock()
            .expect("AI session table poisoned")
            .drain()
            .map(|(_, id)| id)
            .collect();
        for id in streams {
            services.generation_runtime.close_stream(&id).await;
        }
        for id in generations {
            services.generation_runtime.cancel_request(&id);
        }
    }
}
