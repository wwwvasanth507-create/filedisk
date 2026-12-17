use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VfsConfig {
    pub api_url: String,
    pub mount_point: String,
    pub cache_dir: PathBuf,
    pub auto_mount: bool,
}

impl Default for VfsConfig {
    fn default() -> Self {
        Self {
            api_url: "http://127.0.0.1:3001/v1".to_string(),
            mount_point: "Z:".to_string(),
            cache_dir: PathBuf::from(r"D:\DevCache\clouddisk-cache"),
            auto_mount: true,
        }
    }
}
