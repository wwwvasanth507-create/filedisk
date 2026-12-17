use anyhow::{Context, Result};
use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::RwLock;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthTokens {
    pub access_token: String,
    pub refresh_token: String,
    pub device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageSummary {
    pub total_capacity_bytes: String,
    pub total_used_bytes: String,
    pub total_reserved_bytes: String,
    pub total_available_bytes: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileNode {
    pub id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub mime_type: Option<String>,
    pub size_bytes: String,
    pub checksum_sha256: Option<String>,
    pub file_type: String,
    pub status: String,
    pub current_version: u32,
    pub etag: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadChunkUrl {
    pub chunk_index: u32,
    pub bucket_id: String,
    pub object_key: String,
    pub offset_bytes: String,
    pub size_bytes: String,
    pub checksum_sha256: Option<String>,
    pub download_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileManifest {
    pub manifest_version: u32,
    pub file_id: String,
    pub version_number: u32,
    pub file_name: String,
    pub total_size_bytes: String,
    pub chunk_size_bytes: String,
    pub chunks: Vec<ChunkLocation>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkLocation {
    pub chunk_index: u32,
    pub bucket_id: String,
    pub bucket_name: String,
    pub object_key: String,
    pub offset_bytes: String,
    pub size_bytes: String,
    pub checksum_sha256: Option<String>,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadSession {
    pub file: FileNode,
    pub manifest: FileManifest,
    pub chunks: Vec<DownloadChunkUrl>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadInitResponse {
    pub job_id: String,
    pub file_id: String,
    pub chunk_size_bytes: String,
    pub total_bytes: String,
    pub total_chunks: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NextChunkAllocation {
    pub job_id: String,
    pub chunk_index: u32,
    pub bucket_id: String,
    pub reservation_id: String,
    pub object_key: String,
    pub size_bytes: String,
    pub upload_url: String,
}

pub struct CloudApiClient {
    base_url: String,
    http: Client,
    access_token: RwLock<Option<String>>,
    folder_cache: RwLock<HashMap<String, (Instant, Vec<FileNode>)>>,
}

impl CloudApiClient {
    pub fn new(base_url: impl Into<String>, access_token: Option<String>) -> Result<Self> {
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(30))
            .timeout(Duration::from_secs(600))
            .build()?;
        Ok(Self {
            base_url: base_url.into().trim_end_matches('/').to_string(),
            http,
            access_token: RwLock::new(access_token),
            folder_cache: RwLock::new(HashMap::new()),
        })
    }

    pub fn set_access_token(&self, token: String) {
        *self.access_token.write().unwrap() = Some(token);
    }

    pub fn has_token(&self) -> bool {
        self.access_token.read().unwrap().is_some()
    }

    fn auth_header(&self) -> Result<String> {
        let guard = self.access_token.read().unwrap();
        let token = guard.as_ref().context("Not authenticated")?;
        Ok(format!("Bearer {token}"))
    }

    pub fn login(&self, email: &str, password: &str, device_name: &str) -> Result<AuthTokens> {
        let resp: AuthTokens = self
            .http
            .post(format!("{}/auth/login", self.base_url))
            .json(&serde_json::json!({
                "email": email,
                "password": password,
                "deviceName": device_name,
                "platform": "windows"
            }))
            .send()?
            .error_for_status()?
            .json()?;
        self.set_access_token(resp.access_token.clone());
        Ok(resp)
    }

    pub fn get_storage_summary(&self) -> Result<StorageSummary> {
        let res = self
            .http
            .get(format!("{}/storage/summary", self.base_url))
            .header("Authorization", self.auth_header()?)
            .send()?
            .error_for_status()?
            .json()?;
        Ok(res)
    }

    pub fn list_folder(&self, parent_id: Option<&str>) -> Result<Vec<FileNode>> {
        let cache_key = parent_id.unwrap_or("__root__").to_string();
        {
            let guard = self.folder_cache.read().unwrap();
            if let Some((ts, cached)) = guard.get(&cache_key) {
                if ts.elapsed() < Duration::from_millis(1500) {
                    return Ok(cached.clone());
                }
            }
        }

        let mut url = format!("{}/files", self.base_url);
        if let Some(pid) = parent_id {
            url.push_str(&format!("?parentId={pid}"));
        }
        let nodes: Vec<FileNode> = self
            .http
            .get(url)
            .header("Authorization", self.auth_header()?)
            .send()?
            .error_for_status()?
            .json()?;
        self.folder_cache
            .write()
            .unwrap()
            .insert(cache_key, (Instant::now(), nodes.clone()));
        Ok(nodes)
    }

    pub fn resolve_path(&self, virtual_path: &str) -> Result<Option<FileNode>> {
        let clean = virtual_path.replace('/', "\\");
        let trimmed = clean.trim_matches('\\');
        if trimmed.is_empty() {
            return Ok(None);
        }

        let mut parent_id: Option<String> = None;
        let mut current: Option<FileNode> = None;
        for segment in trimmed.split('\\').filter(|s| !s.is_empty()) {
            let children = self.list_folder(parent_id.as_deref())?;
            let found = children.into_iter().find(|c| c.name.eq_ignore_ascii_case(segment));
            match found {
                Some(node) => {
                    parent_id = Some(node.id.clone());
                    current = Some(node);
                }
                None => return Ok(None),
            }
        }
        Ok(current)
    }

    pub fn invalidate_path_cache(&self) {
        self.folder_cache.write().unwrap().clear();
    }

    pub fn create_folder(&self, name: &str, parent_id: Option<&str>) -> Result<FileNode> {
        let node: FileNode = self
            .http
            .post(format!("{}/files/folders", self.base_url))
            .header("Authorization", self.auth_header()?)
            .json(&serde_json::json!({ "name": name, "parentId": parent_id }))
            .send()?
            .error_for_status()?
            .json()?;
        self.invalidate_path_cache();
        Ok(node)
    }

    pub fn rename_or_move(
        &self,
        id: &str,
        name: Option<&str>,
        parent_id: Option<Option<&str>>,
        expected_etag: Option<&str>,
    ) -> Result<FileNode> {
        let mut body = serde_json::Map::new();
        if let Some(n) = name {
            body.insert("name".to_string(), serde_json::Value::String(n.to_string()));
        }
        if let Some(p) = parent_id {
            body.insert(
                "parentId".to_string(),
                p.map(|v| serde_json::Value::String(v.to_string()))
                    .unwrap_or(serde_json::Value::Null),
            );
        }
        if let Some(etag) = expected_etag {
            body.insert("expectedEtag".to_string(), serde_json::Value::String(etag.to_string()));
        }
        let node: FileNode = self
            .http
            .patch(format!("{}/files/{id}", self.base_url))
            .header("Authorization", self.auth_header()?)
            .json(&body)
            .send()?
            .error_for_status()?
            .json()?;
        self.invalidate_path_cache();
        Ok(node)
    }

    pub fn delete_file(&self, id: &str) -> Result<()> {
        self.http
            .delete(format!("{}/files/{id}", self.base_url))
            .header("Authorization", self.auth_header()?)
            .send()?
            .error_for_status()?;
        self.invalidate_path_cache();
        Ok(())
    }

    pub fn get_download_session(&self, id: &str) -> Result<DownloadSession> {
        let session = self
            .http
            .get(format!("{}/files/{id}/download", self.base_url))
            .header("Authorization", self.auth_header()?)
            .send()?
            .error_for_status()?
            .json()?;
        Ok(session)
    }

    pub fn acquire_lock(&self, id: &str) -> Result<()> {
        self.http
            .post(format!("{}/files/{id}/lock", self.base_url))
            .header("Authorization", self.auth_header()?)
            .json(&serde_json::json!({ "ttlSeconds": 120 }))
            .send()?
            .error_for_status()?;
        Ok(())
    }

    pub fn release_lock(&self, id: &str) -> Result<()> {
        let _ = self
            .http
            .delete(format!("{}/files/{id}/lock", self.base_url))
            .header("Authorization", self.auth_header()?)
            .send();
        Ok(())
    }

    pub fn fetch_chunk_range(&self, presigned_url: &str, start: u64, end: u64) -> Result<Vec<u8>> {
        let bytes = self
            .http
            .get(presigned_url)
            .header("Range", format!("bytes={start}-{end}"))
            .send()?
            .error_for_status()?
            .bytes()?;
        Ok(bytes.to_vec())
    }

    pub fn upload_bytes(
        &self,
        parent_id: Option<&str>,
        name: &str,
        data: &[u8],
        overwrite_file_id: Option<&str>,
    ) -> Result<FileNode> {
        let mut init_body = serde_json::Map::new();
        init_body.insert(
            "parentId".to_string(),
            parent_id
                .map(|v| serde_json::Value::String(v.to_string()))
                .unwrap_or(serde_json::Value::Null),
        );
        init_body.insert("name".to_string(), serde_json::Value::String(name.to_string()));
        init_body.insert(
            "sizeBytes".to_string(),
            serde_json::Value::String(data.len().to_string()),
        );
        if let Some(oid) = overwrite_file_id {
            init_body.insert(
                "overwriteFileId".to_string(),
                serde_json::Value::String(oid.to_string()),
            );
        }

        let init_resp = self
            .http
            .post(format!("{}/uploads/init", self.base_url))
            .header("Authorization", self.auth_header()?)
            .json(&init_body)
            .send()?;
        if !init_resp.status().is_success() {
            let status = init_resp.status();
            let err_txt = init_resp.text().unwrap_or_default();
            return Err(anyhow::anyhow!("uploads/init failed ({status}): {err_txt}"));
        }
        let init: UploadInitResponse = init_resp.json()?;

        let chunk_size: usize = init.chunk_size_bytes.parse().unwrap_or(256 * 1024 * 1024);
        let auth = self.auth_header()?;
        let next_idx = std::sync::atomic::AtomicU32::new(0);
        let total_chunks = init.total_chunks;
        let concurrency = total_chunks.min(4).max(1) as usize;
        let first_err: std::sync::Mutex<Option<anyhow::Error>> = std::sync::Mutex::new(None);

        std::thread::scope(|scope| {
            for _ in 0..concurrency {
                scope.spawn(|| {
                    loop {
                        if first_err.lock().unwrap().is_some() {
                            break;
                        }
                        let idx = next_idx.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        if idx >= total_chunks {
                            break;
                        }

                        let start = (idx as usize) * chunk_size;
                        let end = ((idx as usize) + 1) * chunk_size;
                        let slice = if data.is_empty() {
                            &[][..]
                        } else {
                            &data[start..end.min(data.len())]
                        };

                        let res: Result<()> = (|| {
                            let alloc: NextChunkAllocation = self
                                .http
                                .post(format!("{}/uploads/{}/next-chunk", self.base_url, init.job_id))
                                .header("Authorization", &auth)
                                .json(&serde_json::json!({
                                    "chunkIndex": idx,
                                    "sizeBytes": slice.len().to_string(),
                                }))
                                .send()?
                                .error_for_status()?
                                .json()?;

                            self.http
                                .put(&alloc.upload_url)
                                .body(slice.to_vec())
                                .send()?
                                .error_for_status()?;

                            let digest = <sha2::Sha256 as sha2::Digest>::digest(slice);
                            let checksum = hex::encode(digest);

                            self.http
                                .post(format!("{}/uploads/{}/complete-chunk", self.base_url, init.job_id))
                                .header("Authorization", &auth)
                                .json(&serde_json::json!({
                                    "chunkIndex": idx,
                                    "reservationId": alloc.reservation_id,
                                    "checksumSha256": checksum,
                                    "sizeBytes": slice.len().to_string(),
                                }))
                                .send()?
                                .error_for_status()?;
                            Ok(())
                        })();

                        if let Err(e) = res {
                            let mut guard = first_err.lock().unwrap();
                            if guard.is_none() {
                                *guard = Some(e);
                            }
                            break;
                        }
                    }
                });
            }
        });

        if let Some(err) = first_err.into_inner().unwrap() {
            return Err(err);
        }

        let node: FileNode = self
            .http
            .post(format!("{}/uploads/{}/complete", self.base_url, init.job_id))
            .header("Authorization", self.auth_header()?)
            .json(&serde_json::json!({}))
            .send()?
            .error_for_status()?
            .json()?;

        self.invalidate_path_cache();
        Ok(node)
    }
}
