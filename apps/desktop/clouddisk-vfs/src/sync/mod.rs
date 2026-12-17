use anyhow::Result;
use crate::cloud::api_client::CloudApiClient;

/// Polls /sync/events periodically and invalidates the VFS path cache whenever remote devices mutate files.
pub async fn run_sync_loop(api_url: String, access_token: String, on_change: impl Fn() + Send + 'static) -> Result<()> {
    let client = reqwest::Client::new();
    let mut since = "0".to_string();
    loop {
        if let Ok(resp) = client
            .get(format!("{}/sync/events?since={}", api_url.trim_end_matches('/'), since))
            .bearer_auth(&access_token)
            .send()
            .await
        {
            if let Ok(events) = resp.json::<Vec<serde_json::Value>>().await {
                if let Some(last) = events.last() {
                    if let Some(seq) = last.get("sequenceNumber").and_then(|v| v.as_str()) {
                        since = seq.to_string();
                        on_change();
                    }
                }
            }
        }
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    }
}

pub fn refresh_path_index(api: &CloudApiClient) {
    api.invalidate_path_cache();
}
