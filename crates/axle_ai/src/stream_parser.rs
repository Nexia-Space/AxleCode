use crate::provider::EventStream;
use crate::types::{AssistantMessageEvent, ContentPart, UsageStats};
use futures::StreamExt;
use reqwest::Response;
use serde_json::Value;
use tokio_stream::wrappers::UnboundedReceiverStream;

#[derive(Default)]
struct SseDecoder {
    buffer: Vec<u8>,
}

fn token_count(value: &Value, field: &str) -> u32 {
    value[field].as_u64().unwrap_or(0).min(u32::MAX as u64) as u32
}

fn openai_usage(value: &Value) -> Option<UsageStats> {
    let usage = value.get("usage")?;
    if usage.is_null() {
        return None;
    }
    Some(UsageStats {
        prompt_tokens: token_count(usage, "prompt_tokens"),
        completion_tokens: token_count(usage, "completion_tokens"),
        total_tokens: token_count(usage, "total_tokens"),
    })
}

fn anthropic_usage(value: &Value, previous: Option<&UsageStats>) -> Option<UsageStats> {
    let usage = match value["type"].as_str() {
        Some("message_start") => value["message"].get("usage")?,
        Some("message_delta") => value.get("usage")?,
        _ => return previous.cloned(),
    };
    let prompt_tokens = token_count(usage, "input_tokens")
        .max(previous.map(|stats| stats.prompt_tokens).unwrap_or(0));
    let completion_tokens = token_count(usage, "output_tokens")
        .max(previous.map(|stats| stats.completion_tokens).unwrap_or(0));
    Some(UsageStats {
        prompt_tokens,
        completion_tokens,
        total_tokens: prompt_tokens.saturating_add(completion_tokens),
    })
}

fn gemini_usage(value: &Value) -> Option<UsageStats> {
    let usage = value.get("usageMetadata")?;
    Some(UsageStats {
        prompt_tokens: token_count(usage, "promptTokenCount"),
        completion_tokens: token_count(usage, "candidatesTokenCount"),
        total_tokens: token_count(usage, "totalTokenCount"),
    })
}

impl SseDecoder {
    /// Lines are split on bytes, so a character that arrives in two network
    /// chunks is decoded whole. The space after `data:` is optional in SSE.
    fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        self.buffer.extend_from_slice(bytes);
        let mut payloads = Vec::new();
        while let Some(line_end) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=line_end).collect();
            payloads.extend(sse_payload(&line));
        }
        payloads
    }

    /// The last event of a stream that ended without a trailing newline.
    fn finish(&mut self) -> Option<String> {
        sse_payload(&std::mem::take(&mut self.buffer))
    }
}

fn sse_payload(line: &[u8]) -> Option<String> {
    let line = String::from_utf8_lossy(line);
    let data = line.trim().strip_prefix("data:")?.trim_start();
    (!data.is_empty()).then(|| data.to_string())
}

/// Reasoning text a thinking-capable OpenAI-compatible endpoint streams
/// alongside `content`. DeepSeek-style endpoints use `reasoning_content`;
/// OpenRouter-style relays use `reasoning`. Capturing it here is what lets
/// later requests pass the assistant turn's thinking back to such endpoints.
fn openai_reasoning_delta(delta: &Value) -> Option<&str> {
    delta
        .get("reasoning_content")
        .and_then(Value::as_str)
        .or_else(|| delta.get("reasoning").and_then(Value::as_str))
}

/// How much of a reply that is not a stream is kept to explain or salvage it.
const MAX_UNSTREAMED_BYTES: usize = 8 * 1024 * 1024;

#[derive(Default)]
struct OpenAiStreamState {
    tool_calls: Vec<(String, String)>,
    usage: Option<UsageStats>,
    finished: bool,
}

impl OpenAiStreamState {
    /// Handles one chunk, or a whole completion: some endpoints ignore
    /// `stream: true` and answer with `message` where a chunk has `delta`.
    fn apply(&mut self, value: &Value) -> Result<Vec<AssistantMessageEvent>, String> {
        // Routers report failures inside a 200 reply. Skipping these made a
        // rejected key or an empty balance look like a blank answer.
        if let Some(message) = openai_reported_error(value) {
            return Err(message);
        }
        if let Some(usage) = openai_usage(value) {
            self.usage = Some(usage);
        }
        let choice = &value["choices"][0];
        if choice["finish_reason"].is_string() {
            self.finished = true;
        }
        let delta = if choice["delta"].is_object() {
            &choice["delta"]
        } else {
            &choice["message"]
        };
        let mut events = Vec::new();
        if let Some(text) = delta["content"].as_str() {
            events.push(AssistantMessageEvent::TextDelta(text.to_string()));
        }
        if let Some(reasoning) = openai_reasoning_delta(delta) {
            events.push(AssistantMessageEvent::ThinkingDelta(reasoning.to_string()));
        }
        for (position, call) in delta["tool_calls"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            let index = call["index"].as_u64().unwrap_or(position as u64) as usize;
            while self.tool_calls.len() <= index {
                self.tool_calls.push((String::new(), String::new()));
            }
            if let Some(id) = call["id"].as_str() {
                self.tool_calls[index].0 = id.to_string();
            }
            if let Some(name) = call["function"]["name"].as_str() {
                self.tool_calls[index].1 = name.to_string();
            }
            events.push(AssistantMessageEvent::ToolCallDelta {
                id: self.tool_calls[index].0.clone(),
                name: self.tool_calls[index].1.clone(),
                arguments_delta: call["function"]["arguments"]
                    .as_str()
                    .unwrap_or("")
                    .to_string(),
            });
        }
        Ok(events)
    }
}

fn openai_reported_error(value: &Value) -> Option<String> {
    let error = value.get("error").filter(|error| !error.is_null())?;
    let message = error
        .as_str()
        .or_else(|| error["message"].as_str())
        .map(str::trim)
        .filter(|message| !message.is_empty());
    Some(match message {
        Some(message) => format!("The provider reported an error: {message}"),
        None => format!("The provider reported an error: {error}"),
    })
}

/// Explains a successful reply that was neither a stream nor a completion.
fn describe_unexpected_reply(body: &str) -> String {
    let body = body.trim();
    if body.is_empty() {
        return "The provider accepted the request but sent back an empty reply.".to_string();
    }
    if body.starts_with('<') {
        return "The provider sent back a web page instead of an API reply. Check that the base \
                URL is the API address, which usually ends in /v1."
            .to_string();
    }
    let excerpt: String = body.chars().take(300).collect();
    format!("The provider sent back a reply Axle could not read: {excerpt}")
}

pub(crate) fn openai(response: Response) -> EventStream {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let mut byte_stream = response.bytes_stream();

    tokio::spawn(async move {
        let mut decoder = SseDecoder::default();
        let mut state = OpenAiStreamState::default();
        let mut saw_event = false;
        let mut unstreamed = Vec::new();
        loop {
            let (payloads, ended) = match byte_stream.next().await {
                Some(Ok(bytes)) => {
                    if !saw_event && unstreamed.len() < MAX_UNSTREAMED_BYTES {
                        unstreamed.extend_from_slice(&bytes);
                    }
                    (decoder.push(&bytes), false)
                }
                Some(Err(error)) => {
                    let _ = tx.send(AssistantMessageEvent::Error(error.to_string()));
                    return;
                }
                None => (decoder.finish().into_iter().collect(), true),
            };

            for data in payloads {
                saw_event = true;
                unstreamed.clear();
                if data == "[DONE]" {
                    let _ = tx.send(AssistantMessageEvent::Done { usage: state.usage });
                    return;
                }
                let Ok(value) = serde_json::from_str::<Value>(&data) else {
                    let _ = tx.send(AssistantMessageEvent::Error(
                        "The provider returned an invalid streaming event.".to_string(),
                    ));
                    return;
                };
                match state.apply(&value) {
                    Ok(events) => {
                        for event in events {
                            let _ = tx.send(event);
                        }
                    }
                    Err(message) => {
                        let _ = tx.send(AssistantMessageEvent::Error(message));
                        return;
                    }
                }
            }

            if ended {
                break;
            }
        }

        if !saw_event {
            let body = String::from_utf8_lossy(&unstreamed);
            let outcome = match serde_json::from_str::<Value>(body.trim()) {
                Ok(value) if value["choices"][0]["message"].is_object() => state.apply(&value),
                Ok(value) => Err(openai_reported_error(&value)
                    .unwrap_or_else(|| describe_unexpected_reply(&body))),
                Err(_) => Err(describe_unexpected_reply(&body)),
            };
            match outcome {
                Ok(events) => {
                    for event in events {
                        let _ = tx.send(event);
                    }
                    let _ = tx.send(AssistantMessageEvent::Done { usage: state.usage });
                }
                Err(message) => {
                    let _ = tx.send(AssistantMessageEvent::Error(message));
                }
            }
            return;
        }

        // `finish_reason` marks a complete answer even without `[DONE]`.
        let _ = tx.send(if state.finished {
            AssistantMessageEvent::Done { usage: state.usage }
        } else {
            AssistantMessageEvent::Error(
                "The provider closed the response stream before completion.".to_string(),
            )
        });
    });

    Box::pin(UnboundedReceiverStream::new(rx))
}

pub(crate) fn anthropic(response: Response) -> EventStream {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let mut byte_stream = response.bytes_stream();

    tokio::spawn(async move {
        let mut decoder = SseDecoder::default();
        let mut tool_blocks: Vec<(String, String)> = Vec::new();
        let mut usage = None;
        while let Some(chunk) = byte_stream.next().await {
            let bytes = match chunk {
                Ok(bytes) => bytes,
                Err(error) => {
                    let _ = tx.send(AssistantMessageEvent::Error(error.to_string()));
                    return;
                }
            };

            for data in decoder.push(&bytes) {
                let Ok(value) = serde_json::from_str::<Value>(&data) else {
                    let _ = tx.send(AssistantMessageEvent::Error(
                        "Anthropic returned an invalid streaming event.".to_string(),
                    ));
                    return;
                };
                usage = anthropic_usage(&value, usage.as_ref());
                match value["type"].as_str().unwrap_or("") {
                    "content_block_start" if value["content_block"]["type"] == "tool_use" => {
                        let index = value["index"].as_u64().unwrap_or(0) as usize;
                        while tool_blocks.len() <= index {
                            tool_blocks.push((String::new(), String::new()));
                        }
                        tool_blocks[index] = (
                            value["content_block"]["id"]
                                .as_str()
                                .unwrap_or("")
                                .to_string(),
                            value["content_block"]["name"]
                                .as_str()
                                .unwrap_or("")
                                .to_string(),
                        );
                        let _ = tx.send(AssistantMessageEvent::ToolCallDelta {
                            id: tool_blocks[index].0.clone(),
                            name: tool_blocks[index].1.clone(),
                            arguments_delta: String::new(),
                        });
                    }
                    "content_block_delta" => {
                        if let Some(text) = value["delta"]["text"].as_str() {
                            let _ = tx.send(AssistantMessageEvent::TextDelta(text.to_string()));
                        }
                        if let Some(thinking) = value["delta"]["thinking"].as_str() {
                            let _ =
                                tx.send(AssistantMessageEvent::ThinkingDelta(thinking.to_string()));
                        }
                        if let Some(arguments) = value["delta"]["partial_json"].as_str() {
                            let index = value["index"].as_u64().unwrap_or(0) as usize;
                            if let Some((id, name)) = tool_blocks.get(index) {
                                let _ = tx.send(AssistantMessageEvent::ToolCallDelta {
                                    id: id.clone(),
                                    name: name.clone(),
                                    arguments_delta: arguments.to_string(),
                                });
                            }
                        }
                    }
                    "message_stop" => {
                        let _ = tx.send(AssistantMessageEvent::Done { usage });
                        return;
                    }
                    "error" => {
                        let message = value["error"]["message"]
                            .as_str()
                            .unwrap_or("Anthropic streaming error")
                            .to_string();
                        let _ = tx.send(AssistantMessageEvent::Error(message));
                        return;
                    }
                    _ => {}
                }
            }
        }
        let _ = tx.send(AssistantMessageEvent::Error(
            "Anthropic closed the response stream before completion.".to_string(),
        ));
    });

    Box::pin(UnboundedReceiverStream::new(rx))
}

pub(crate) fn gemini(response: Response) -> EventStream {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let mut byte_stream = response.bytes_stream();

    tokio::spawn(async move {
        let mut decoder = SseDecoder::default();
        let mut usage = None;
        while let Some(chunk) = byte_stream.next().await {
            let bytes = match chunk {
                Ok(bytes) => bytes,
                Err(error) => {
                    let _ = tx.send(AssistantMessageEvent::Error(error.to_string()));
                    return;
                }
            };

            for data in decoder.push(&bytes) {
                let Ok(value) = serde_json::from_str::<Value>(&data) else {
                    let _ = tx.send(AssistantMessageEvent::Error(
                        "Gemini returned an invalid streaming event.".to_string(),
                    ));
                    return;
                };
                if let Some(parsed_usage) = gemini_usage(&value) {
                    usage = Some(parsed_usage);
                }
                if let Some(parts) = value["candidates"][0]["content"]["parts"].as_array() {
                    for part in parts {
                        if let Some(text) = part["text"].as_str() {
                            let _ = tx.send(AssistantMessageEvent::TextDelta(text.to_string()));
                        }
                        if let Some(call) = part["functionCall"].as_object() {
                            let name = call
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let arguments = call
                                .get("args")
                                .cloned()
                                .unwrap_or_else(|| serde_json::json!({}));
                            let _ = tx.send(AssistantMessageEvent::ToolCallDelta {
                                id: name.clone(),
                                name,
                                arguments_delta: arguments.to_string(),
                            });
                        }
                    }
                }
                if value["candidates"][0]["finishReason"].is_string() {
                    let _ = tx.send(AssistantMessageEvent::Done { usage });
                    return;
                }
            }
        }
        let _ = tx.send(AssistantMessageEvent::Error(
            "Gemini closed the response stream before completion.".to_string(),
        ));
    });

    Box::pin(UnboundedReceiverStream::new(rx))
}

#[derive(Default)]
struct ResponsesStreamState {
    calls: std::collections::HashMap<u64, (String, String)>,
    arguments_seen: std::collections::HashSet<u64>,
}

enum ResponsesTerminal {
    Done(Option<UsageStats>),
    Failed(String),
}

fn responses_usage(value: &Value) -> Option<UsageStats> {
    let usage = value.get("usage")?;
    if usage.is_null() {
        return None;
    }
    let prompt_tokens = token_count(usage, "input_tokens");
    let completion_tokens = token_count(usage, "output_tokens");
    let total_tokens = usage
        .get("total_tokens")
        .and_then(Value::as_u64)
        .map(|total| total.min(u32::MAX as u64) as u32)
        .unwrap_or_else(|| prompt_tokens.saturating_add(completion_tokens));
    Some(UsageStats {
        prompt_tokens,
        completion_tokens,
        total_tokens,
    })
}

fn responses_error_detail(event: &Value) -> String {
    event["error"]["message"]
        .as_str()
        .or_else(|| event["response"]["error"]["message"].as_str())
        .or_else(|| event["message"].as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| event.to_string().chars().take(2_000).collect())
}

fn responses_call(item: &Value) -> (String, String) {
    let id = item["call_id"]
        .as_str()
        .or_else(|| item["id"].as_str())
        .unwrap_or_default()
        .to_string();
    let name = item["name"].as_str().unwrap_or_default().to_string();
    (id, name)
}

/// Translate one Responses API streaming event into provider events.
///
/// Kept as a pure function so the event shapes can be tested without an HTTP
/// server. `state` carries the function-call index across argument deltas.
fn responses_event(
    event: &Value,
    provider_name: &str,
    state: &mut ResponsesStreamState,
) -> (Vec<AssistantMessageEvent>, Option<ResponsesTerminal>) {
    let mut events = Vec::new();

    match event["type"].as_str().unwrap_or_default() {
        "response.output_text.delta" | "response.refusal.delta" => {
            if let Some(delta) = event["delta"].as_str() {
                events.push(AssistantMessageEvent::TextDelta(delta.to_string()));
            }
        }
        "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
            if let Some(delta) = event["delta"].as_str() {
                events.push(AssistantMessageEvent::ThinkingDelta(delta.to_string()));
            }
        }
        "response.output_item.added" if event["item"]["type"] == "function_call" => {
            let index = event["output_index"].as_u64().unwrap_or(0);
            let (id, name) = responses_call(&event["item"]);
            state.calls.insert(index, (id.clone(), name.clone()));
            events.push(AssistantMessageEvent::ToolCallDelta {
                id,
                name,
                arguments_delta: String::new(),
            });
        }
        "response.function_call_arguments.delta" => {
            let index = event["output_index"].as_u64().unwrap_or(0);
            let item_id = event["item_id"].as_str().unwrap_or_default().to_string();
            state
                .calls
                .entry(index)
                .or_insert_with(|| (item_id, String::new()));
            if let Some((id, name)) = state.calls.get(&index) {
                state.arguments_seen.insert(index);
                events.push(AssistantMessageEvent::ToolCallDelta {
                    id: id.clone(),
                    name: name.clone(),
                    arguments_delta: event["delta"].as_str().unwrap_or_default().to_string(),
                });
            }
        }
        "response.output_item.done" if event["item"]["type"] == "function_call" => {
            let index = event["output_index"].as_u64().unwrap_or(0);
            let (id, name) = responses_call(&event["item"]);
            let stored = state.calls.get(&index).cloned();
            match stored {
                Some((stored_id, stored_name)) => {
                    let mut effective_name = stored_name;
                    if !name.is_empty() && name != effective_name {
                        effective_name = name.clone();
                        state.calls.insert(index, (stored_id.clone(), name));
                        events.push(AssistantMessageEvent::ToolCallDelta {
                            id: stored_id.clone(),
                            name: effective_name.clone(),
                            arguments_delta: String::new(),
                        });
                    }
                    if !state.arguments_seen.contains(&index) {
                        if let Some(arguments) = event["item"]["arguments"]
                            .as_str()
                            .filter(|arguments| !arguments.is_empty())
                        {
                            state.arguments_seen.insert(index);
                            events.push(AssistantMessageEvent::ToolCallDelta {
                                id: stored_id,
                                name: effective_name,
                                arguments_delta: arguments.to_string(),
                            });
                        }
                    }
                }
                None => {
                    state.calls.insert(index, (id.clone(), name.clone()));
                    let arguments = event["item"]["arguments"].as_str().unwrap_or_default();
                    if !arguments.is_empty() {
                        state.arguments_seen.insert(index);
                    }
                    events.push(AssistantMessageEvent::ToolCallDelta {
                        id,
                        name,
                        arguments_delta: arguments.to_string(),
                    });
                }
            }
        }
        "response.output_item.done" if event["item"]["type"] == "reasoning" => {
            if let Some(encrypted_content) = event["item"]["encrypted_content"].as_str() {
                let reasoning_item = serde_json::json!({
                    "type": "reasoning",
                    "id": event["item"]["id"],
                    "encrypted_content": encrypted_content,
                    "summary": event["item"]["summary"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default(),
                });
                events.push(AssistantMessageEvent::ProviderState(
                    ContentPart::ProviderState {
                        provider: provider_name.to_string(),
                        data: reasoning_item,
                    },
                ));
            }
        }
        "response.completed" | "response.incomplete" => {
            return (
                events,
                Some(ResponsesTerminal::Done(responses_usage(&event["response"]))),
            );
        }
        "response.failed" | "error" => {
            return (
                events,
                Some(ResponsesTerminal::Failed(responses_error_detail(event))),
            );
        }
        _ => {}
    }

    (events, None)
}

pub(crate) fn responses(response: Response, provider_name: &'static str) -> EventStream {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let mut byte_stream = response.bytes_stream();

    tokio::spawn(async move {
        let mut decoder = SseDecoder::default();
        let mut state = ResponsesStreamState::default();
        while let Some(chunk) = byte_stream.next().await {
            let bytes = match chunk {
                Ok(bytes) => bytes,
                Err(error) => {
                    let _ = tx.send(AssistantMessageEvent::Error(error.to_string()));
                    return;
                }
            };

            for data in decoder.push(&bytes) {
                let Ok(value) = serde_json::from_str::<Value>(&data) else {
                    let _ = tx.send(AssistantMessageEvent::Error(
                        "The provider returned an invalid streaming event.".to_string(),
                    ));
                    return;
                };
                let (events, terminal) = responses_event(&value, provider_name, &mut state);
                for event in events {
                    let _ = tx.send(event);
                }
                match terminal {
                    Some(ResponsesTerminal::Done(usage)) => {
                        let _ = tx.send(AssistantMessageEvent::Done { usage });
                        return;
                    }
                    Some(ResponsesTerminal::Failed(detail)) => {
                        let _ = tx.send(AssistantMessageEvent::Error(detail));
                        return;
                    }
                    None => {}
                }
            }
        }
        let _ = tx.send(AssistantMessageEvent::Error(
            "The provider closed the response stream before completion.".to_string(),
        ));
    });

    Box::pin(UnboundedReceiverStream::new(rx))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decoder_handles_sse_lines_split_across_chunks() {
        let mut decoder = SseDecoder::default();
        assert!(decoder.push(b"data: {\"part\":").is_empty());
        assert_eq!(
            decoder.push(b"1}\n\ndata: [DONE]\n"),
            vec!["{\"part\":1}", "[DONE]"]
        );
    }

    #[test]
    fn decoder_accepts_missing_spaces_split_characters_and_a_missing_final_newline() {
        let mut decoder = SseDecoder::default();
        let line = "data:{\"t\":\"é\"}".as_bytes();
        let split = line.len() - 3;
        assert!(decoder.push(&line[..split]).is_empty());
        assert!(decoder.push(&line[split..]).is_empty());
        assert_eq!(decoder.finish().as_deref(), Some("{\"t\":\"é\"}"));
        assert_eq!(decoder.finish(), None);
    }

    async fn openai_events(content_type: &str, body: &str) -> Vec<AssistantMessageEvent> {
        let response = Response::from(
            http::Response::builder()
                .header("content-type", content_type)
                .body(body.to_string())
                .unwrap(),
        );
        openai(response).collect().await
    }

    fn outcome(events: &[AssistantMessageEvent]) -> (String, Result<(), String>) {
        let text = events
            .iter()
            .filter_map(|event| match event {
                AssistantMessageEvent::TextDelta(text) => Some(text.as_str()),
                _ => None,
            })
            .collect();
        let end = match events.last() {
            Some(AssistantMessageEvent::Done { .. }) => Ok(()),
            Some(AssistantMessageEvent::Error(message)) => Err(message.clone()),
            _ => panic!("the stream must end with a completion or an error"),
        };
        (text, end)
    }

    #[tokio::test]
    async fn accepts_every_shape_of_a_good_openai_compatible_reply() {
        let chunk = r#"{"choices":[{"delta":{"content":"hi"}}]}"#;
        let stop = r#"{"choices":[{"delta":{},"finish_reason":"stop"}]}"#;
        for body in [
            format!("data: {chunk}\n\ndata: [DONE]\n\n"),
            format!("data:{chunk}\n\ndata:[DONE]"),
            format!("data: {chunk}\n\ndata: {stop}\n\n"),
            r#"{"choices":[{"message":{"role":"assistant","content":"hi"}}]}"#.to_string(),
        ] {
            let events = openai_events("text/event-stream", &body).await;
            assert_eq!(outcome(&events), ("hi".to_string(), Ok(())), "{body}");
        }
    }

    #[tokio::test]
    async fn reports_failures_hidden_in_a_successful_reply() {
        for (body, expected) in [
            (
                "data: {\"error\":{\"message\":\"Insufficient balance\"}}\n\ndata: [DONE]\n\n",
                "Insufficient balance",
            ),
            (
                r#"{"error":{"message":"unauthorized client"}}"#,
                "unauthorized client",
            ),
            (r#"{"error":"bad key"}"#, "bad key"),
            ("<!doctype html><html></html>", "web page"),
            ("", "empty reply"),
            (
                "data: {\"choices\":[{\"delta\":{\"content\":\"h\"}}]}\n\n",
                "before completion",
            ),
        ] {
            let (_, end) = outcome(&openai_events("text/plain", body).await);
            let message = end.expect_err(body);
            assert!(message.contains(expected), "{message}");
        }
    }

    #[test]
    fn parses_usage_for_each_provider_shape() {
        assert_eq!(
            openai_usage(&serde_json::json!({
                "usage": { "prompt_tokens": 10, "completion_tokens": 3, "total_tokens": 13 }
            }))
            .unwrap()
            .total_tokens,
            13
        );

        let anthropic = anthropic_usage(
            &serde_json::json!({
                "type": "message_start",
                "message": { "usage": { "input_tokens": 20, "output_tokens": 1 } }
            }),
            None,
        )
        .unwrap();
        let anthropic = anthropic_usage(
            &serde_json::json!({
                "type": "message_delta",
                "usage": { "output_tokens": 5 }
            }),
            Some(&anthropic),
        )
        .unwrap();
        assert_eq!(anthropic.total_tokens, 25);

        assert_eq!(
            gemini_usage(&serde_json::json!({
                "usageMetadata": {
                    "promptTokenCount": 30,
                    "candidatesTokenCount": 7,
                    "totalTokenCount": 37
                }
            }))
            .unwrap()
            .total_tokens,
            37
        );
    }

    #[test]
    fn openai_reasoning_deltas_cover_deepseek_and_openrouter_field_names() {
        assert_eq!(
            openai_reasoning_delta(&serde_json::json!({ "reasoning_content": "think" })),
            Some("think")
        );
        assert_eq!(
            openai_reasoning_delta(&serde_json::json!({ "reasoning": "plan" })),
            Some("plan")
        );
        assert_eq!(
            openai_reasoning_delta(&serde_json::json!({ "content": "text" })),
            None
        );
        // `reasoning` as a structured object (some relays) is not text and
        // must be ignored rather than coerced.
        assert_eq!(
            openai_reasoning_delta(&serde_json::json!({ "reasoning": { "text": "x" } })),
            None
        );
    }

    fn collect_responses_events(
        payloads: &[Value],
        provider_name: &str,
    ) -> (Vec<AssistantMessageEvent>, Option<ResponsesTerminal>) {
        let mut state = ResponsesStreamState::default();
        let mut events = Vec::new();
        for payload in payloads {
            let (next, terminal) = responses_event(payload, provider_name, &mut state);
            events.extend(next);
            if terminal.is_some() {
                return (events, terminal);
            }
        }
        (events, None)
    }

    #[test]
    fn responses_events_cover_text_reasoning_tools_and_usage() {
        let (events, terminal) = collect_responses_events(
            &[
                serde_json::json!({
                    "type": "response.output_text.delta",
                    "delta": "Hello"
                }),
                serde_json::json!({
                    "type": "response.reasoning_summary_text.delta",
                    "delta": "think"
                }),
                serde_json::json!({
                    "type": "response.output_item.added",
                    "output_index": 0,
                    "item": {
                        "type": "function_call",
                        "call_id": "call-1",
                        "name": "read"
                    }
                }),
                serde_json::json!({
                    "type": "response.function_call_arguments.delta",
                    "output_index": 0,
                    "delta": "{\"path\":\"a\"}"
                }),
                serde_json::json!({
                    "type": "response.output_item.done",
                    "item": {
                        "type": "reasoning",
                        "id": "reasoning-1",
                        "encrypted_content": "opaque-state",
                        "summary": []
                    }
                }),
                serde_json::json!({
                    "type": "response.completed",
                    "response": {
                        "usage": { "input_tokens": 10, "output_tokens": 5 }
                    }
                }),
            ],
            "agent_router",
        );

        assert!(matches!(
            &events[0],
            AssistantMessageEvent::TextDelta(text) if text == "Hello"
        ));
        assert!(matches!(
            &events[1],
            AssistantMessageEvent::ThinkingDelta(text) if text == "think"
        ));
        assert!(matches!(
            &events[2],
            AssistantMessageEvent::ToolCallDelta { id, name, arguments_delta }
                if id == "call-1" && name == "read" && arguments_delta.is_empty()
        ));
        assert!(matches!(
            &events[3],
            AssistantMessageEvent::ToolCallDelta { id, arguments_delta, .. }
                if id == "call-1" && arguments_delta == "{\"path\":\"a\"}"
        ));
        assert!(matches!(
            &events[4],
            AssistantMessageEvent::ProviderState(ContentPart::ProviderState { provider, data })
                if provider == "agent_router" && data["encrypted_content"] == "opaque-state"
        ));
        assert!(matches!(
            terminal,
            Some(ResponsesTerminal::Done(Some(UsageStats {
                prompt_tokens: 10,
                completion_tokens: 5,
                total_tokens: 15,
            })))
        ));
    }

    #[test]
    fn responses_events_emit_full_arguments_when_only_item_done_arrives() {
        let (events, terminal) = collect_responses_events(
            &[
                serde_json::json!({
                    "type": "response.output_item.added",
                    "output_index": 0,
                    "item": {
                        "type": "function_call",
                        "call_id": "call-1",
                        "name": "read"
                    }
                }),
                serde_json::json!({
                    "type": "response.output_item.done",
                    "output_index": 0,
                    "item": {
                        "type": "function_call",
                        "call_id": "call-1",
                        "name": "read",
                        "arguments": "{\"path\":\"b\"}"
                    }
                }),
                serde_json::json!({
                    "type": "response.completed",
                    "response": {}
                }),
            ],
            "agent_router",
        );

        assert!(matches!(
            &events[1],
            AssistantMessageEvent::ToolCallDelta { arguments_delta, .. }
                if arguments_delta == "{\"path\":\"b\"}"
        ));
        assert!(matches!(terminal, Some(ResponsesTerminal::Done(None))));
    }

    #[test]
    fn responses_events_surface_failures() {
        let (events, terminal) = collect_responses_events(
            &[serde_json::json!({
                "type": "response.failed",
                "response": { "error": { "message": "model overloaded" } }
            })],
            "agent_router",
        );

        assert!(events.is_empty());
        assert!(matches!(
            terminal,
            Some(ResponsesTerminal::Failed(message)) if message == "model overloaded"
        ));
    }
}
