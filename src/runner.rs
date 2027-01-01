use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::time::Duration;

/// The runner answered, and said no. The code is for deciding what to do next.
#[derive(Debug)]
pub struct Refusal {
    status: reqwest::StatusCode,
    pub code: String,
    message: String,
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(
            formatter,
            "workspace runtime {}: {}",
            self.status, self.message
        )
    }
}

impl std::error::Error for Refusal {}

/// A runtime request that may take up to `timeout`, e.g. `adm prompt --wait`.
pub fn request_authenticated_within(
    url: &str,
    method: &str,
    path: &str,
    body: Option<&Value>,
    token: &str,
    timeout: Duration,
) -> Result<Value> {
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(timeout)
        .build()?;
    let method = reqwest::Method::from_bytes(method.as_bytes())?;
    let mut request = client
        .request(method, format!("{}{path}", url.trim_end_matches('/')))
        .bearer_auth(token);
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request.send().context("workspace runtime unavailable")?;
    let status = response.status();
    let text = response.text()?;
    let value: Value = if text.is_empty() {
        json!({})
    } else {
        serde_json::from_str(&text).context("workspace runtime returned invalid JSON")?
    };
    if !status.is_success() {
        let error = &value["error"];
        return Err(Refusal {
            status,
            code: error["code"].as_str().unwrap_or_default().to_owned(),
            message: error["message"].as_str().unwrap_or(&text).to_owned(),
        }
        .into());
    }
    Ok(value)
}
