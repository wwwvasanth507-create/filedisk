use anyhow::Result;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::Arc;
use crate::cache::disk_cache::DiskCache;
use crate::cloud::api_client::{CloudApiClient, DownloadSession, FileNode};
use crate::cloud::chunk_reader::read_file_range;
use crate::cloud::chunk_writer::StagedWriteBuffer;

/// Shared state for a file currently being created/modified/downloaded across one or more open handles.
/// Ensures Windows Explorer (Thumbnails/Shell/Defender) and Chrome (.crdownload -> final rename)
/// see consistent metadata and bytes before the final handle closes and commits to R2.
pub struct StagedFile {
    pub virtual_path: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub existing_node: Option<FileNode>,
    pub is_directory: bool,
    pub download_session: Option<DownloadSession>,
    pub write_buffer: Option<StagedWriteBuffer>,
    pub delete_on_close: bool,
    pub uploading: bool,
    pub open_handles_count: usize,
}

pub struct OpenFileHandle {
    pub staged: Arc<Mutex<StagedFile>>,
    #[cfg(feature = "winfsp-mount")]
    pub dir_buffer: winfsp::filesystem::DirBuffer,
}

/// Core virtual filesystem engine shared by both the WinFsp kernel driver adapter and unit tests.
pub struct CloudDiskVfsCore {
    pub api: Arc<CloudApiClient>,
    pub cache: Arc<DiskCache>,
    pub open_handles: Mutex<HashMap<u64, OpenFileHandle>>,
    pub staged_by_path: Arc<Mutex<HashMap<String, Arc<Mutex<StagedFile>>>>>,
    pub pending_uploads: Arc<std::sync::atomic::AtomicUsize>,
    next_handle: Mutex<u64>,
}

impl CloudDiskVfsCore {
    pub fn new(api: Arc<CloudApiClient>, cache: Arc<DiskCache>) -> Self {
        Self {
            api,
            cache,
            open_handles: Mutex::new(HashMap::new()),
            staged_by_path: Arc::new(Mutex::new(HashMap::new())),
            pending_uploads: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            next_handle: Mutex::new(1),
        }
    }

    pub fn wait_for_pending_uploads(&self) {
        while self.pending_uploads.load(std::sync::atomic::Ordering::SeqCst) > 0 {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }

    pub fn normalize_key(path: &str) -> String {
        let clean = path.replace('/', "\\");
        let trimmed = clean.trim_matches('\\');
        if trimmed.is_empty() {
            "\\".to_string()
        } else {
            format!("\\{}", trimmed.to_lowercase())
        }
    }

    pub fn is_alternate_data_stream(path: &str) -> bool {
        path.contains(':')
    }

    pub fn volume_capacity(&self) -> Result<(u64, u64)> {
        let sum = self.api.get_storage_summary()?;
        let total = sum.total_capacity_bytes.parse::<u64>().unwrap_or(0);
        let free = sum.total_available_bytes.parse::<u64>().unwrap_or(0);
        Ok((total, free))
    }

    pub fn split_parent_and_name(path: &str) -> (String, String) {
        let clean = path.replace('/', "\\");
        let trimmed = clean.trim_matches('\\');
        match trimmed.rsplit_once('\\') {
            Some((parent, name)) => (format!("\\{parent}"), name.to_string()),
            None => ("\\".to_string(), trimmed.to_string()),
        }
    }

    fn alloc_handle(&self, staged: Arc<Mutex<StagedFile>>) -> u64 {
        {
            staged.lock().open_handles_count += 1;
        }
        let mut id = self.next_handle.lock();
        let handle = *id;
        *id += 1;
        self.open_handles.lock().insert(
            handle,
            OpenFileHandle {
                staged,
                #[cfg(feature = "winfsp-mount")]
                dir_buffer: winfsp::filesystem::DirBuffer::new(),
            },
        );
        handle
    }

    pub fn lookup_metadata(&self, path: &str) -> Result<Option<(bool, u64)>> {
        if Self::is_alternate_data_stream(path) {
            return Ok(None);
        }
        let key = Self::normalize_key(path);
        if key == "\\" {
            return Ok(Some((true, 0)));
        }
        let staged_opt = self.staged_by_path.lock().get(&key).cloned();
        if let Some(staged) = staged_opt {
            let s = staged.lock();
            if s.delete_on_close {
                return Ok(None);
            }
            let size = s
                .write_buffer
                .as_ref()
                .map(|wb| wb.total_len)
                .or_else(|| {
                    s.existing_node
                        .as_ref()
                        .and_then(|n| n.size_bytes.parse::<u64>().ok())
                })
                .unwrap_or(0);
            return Ok(Some((s.is_directory, size)));
        }
        if !self.api.has_token() {
            return Ok(None);
        }
        match self.api.resolve_path(path)? {
            Some(node) => {
                let is_dir = node.file_type == "folder";
                let size = node.size_bytes.parse::<u64>().unwrap_or(0);
                Ok(Some((is_dir, size)))
            }
            None => Ok(None),
        }
    }

    pub fn open_existing(&self, path: &str) -> Result<u64> {
        if Self::is_alternate_data_stream(path) {
            return Err(anyhow::anyhow!("ADS not supported: {path}"));
        }
        let key = Self::normalize_key(path);
        if key == "\\" {
            let staged = Arc::new(Mutex::new(StagedFile {
                virtual_path: "\\".to_string(),
                parent_id: None,
                name: String::new(),
                existing_node: None,
                is_directory: true,
                download_session: None,
                write_buffer: None,
                delete_on_close: false,
                uploading: false,
                open_handles_count: 0,
            }));
            return Ok(self.alloc_handle(staged));
        }

        // Reuse active staged file if another handle already opened/created it
        let existing_staged = self.staged_by_path.lock().get(&key).cloned();
        if let Some(staged) = existing_staged {
            return Ok(self.alloc_handle(staged));
        }

        let node = self
            .api
            .resolve_path(path)?
            .ok_or_else(|| anyhow::anyhow!("ENOENT: {path}"))?;

        let is_dir = node.file_type == "folder";
        let (_, name) = Self::split_parent_and_name(path);
        let staged = Arc::new(Mutex::new(StagedFile {
            virtual_path: path.to_string(),
            parent_id: node.parent_id.clone(),
            name,
            existing_node: Some(node),
            is_directory: is_dir,
            download_session: None,
            write_buffer: None,
            delete_on_close: false,
            uploading: false,
            open_handles_count: 0,
        }));
        self.staged_by_path.lock().insert(key, staged.clone());
        Ok(self.alloc_handle(staged))
    }

    pub fn create_entry(&self, path: &str, is_directory: bool) -> Result<u64> {
        if Self::is_alternate_data_stream(path) {
            return Err(anyhow::anyhow!("ADS not supported: {path}"));
        }
        let key = Self::normalize_key(path);

        let existing_staged = self.staged_by_path.lock().get(&key).cloned();
        if let Some(staged) = existing_staged {
            return Ok(self.alloc_handle(staged));
        }

        if let Ok(Some(existing)) = self.api.resolve_path(path) {
            let is_dir = existing.file_type == "folder";
            let (_, name) = Self::split_parent_and_name(path);
            let staged = Arc::new(Mutex::new(StagedFile {
                virtual_path: path.to_string(),
                parent_id: existing.parent_id.clone(),
                name,
                existing_node: Some(existing),
                is_directory: is_dir,
                download_session: None,
                write_buffer: None,
                delete_on_close: false,
                uploading: false,
                open_handles_count: 0,
            }));
            self.staged_by_path.lock().insert(key, staged.clone());
            return Ok(self.alloc_handle(staged));
        }

        let (parent_path, name) = Self::split_parent_and_name(path);
        let parent_id = if parent_path == "\\" {
            None
        } else {
            self.api.resolve_path(&parent_path)?.map(|n| n.id)
        };

        if is_directory {
            let node = self.api.create_folder(&name, parent_id.as_deref())?;
            let staged = Arc::new(Mutex::new(StagedFile {
                virtual_path: path.to_string(),
                parent_id,
                name,
                existing_node: Some(node),
                is_directory: true,
                download_session: None,
                write_buffer: None,
                delete_on_close: false,
                uploading: false,
                open_handles_count: 0,
            }));
            self.staged_by_path.lock().insert(key, staged.clone());
            return Ok(self.alloc_handle(staged));
        }

        let staged = Arc::new(Mutex::new(StagedFile {
            virtual_path: path.to_string(),
            parent_id,
            name,
            existing_node: None,
            is_directory: false,
            download_session: None,
            write_buffer: Some(StagedWriteBuffer::default()),
            delete_on_close: false,
            uploading: false,
            open_handles_count: 0,
        }));
        self.staged_by_path.lock().insert(key, staged.clone());
        Ok(self.alloc_handle(staged))
    }

    fn get_staged(&self, handle: u64) -> Result<Arc<Mutex<StagedFile>>> {
        self.open_handles
            .lock()
            .get(&handle)
            .map(|h| h.staged.clone())
            .ok_or_else(|| anyhow::anyhow!("Invalid handle"))
    }

    fn ensure_download_session(&self, staged: &Arc<Mutex<StagedFile>>) -> Result<DownloadSession> {
        let (existing_sess, node_id) = {
            let s = staged.lock();
            if let Some(ref sess) = s.download_session {
                return Ok(sess.clone());
            }
            let id = s
                .existing_node
                .as_ref()
                .map(|n| n.id.clone())
                .ok_or_else(|| anyhow::anyhow!("No download session for directory or uncommitted file"))?;
            (None::<DownloadSession>, id)
        };
        let _ = existing_sess;
        let sess = self.api.get_download_session(&node_id)?;
        staged.lock().download_session = Some(sess.clone());
        Ok(sess)
    }

    pub fn read_at(&self, handle: u64, offset: u64, len: usize) -> Result<Vec<u8>> {
        let staged = self.get_staged(handle)?;
        {
            let s = staged.lock();
            if let Some(ref wb) = s.write_buffer {
                let slice = wb.as_slice();
                if (offset as usize) >= slice.len() {
                    return Ok(Vec::new());
                }
                let end = (offset as usize + len).min(slice.len());
                return Ok(slice[offset as usize..end].to_vec());
            }
        }
        let session = self.ensure_download_session(&staged)?;
        read_file_range(&self.api, &self.cache, &session, offset, len)
    }

    pub fn write_at(&self, handle: u64, offset: u64, data: &[u8]) -> Result<usize> {
        let staged = self.get_staged(handle)?;
        let existing_id = {
            let mut s = staged.lock();
            if let Some(ref mut wb) = s.write_buffer {
                wb.write_at(offset, data);
                return Ok(data.len());
            }
            s.existing_node.as_ref().map(|n| n.id.clone())
        };

        let existing_bytes = if let Some(id) = existing_id {
            let _ = self.api.acquire_lock(&id);
            let sess = self.ensure_download_session(&staged)?;
            let total: usize = sess.file.size_bytes.parse().unwrap_or(0);
            if total > 0 {
                read_file_range(&self.api, &self.cache, &sess, 0, total)?
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        let mut s = staged.lock();
        let mut wb = StagedWriteBuffer::from_existing(existing_bytes);
        wb.write_at(offset, data);
        s.write_buffer = Some(wb);
        Ok(data.len())
    }

    pub fn set_size(&self, handle: u64, new_size: u64, allocation_only: bool) -> Result<u64> {
        let staged = self.get_staged(handle)?;
        if allocation_only {
            let s = staged.lock();
            if let Some(ref wb) = s.write_buffer {
                return Ok(wb.total_len);
            }
            return Ok(s
                .existing_node
                .as_ref()
                .and_then(|n| n.size_bytes.parse::<u64>().ok())
                .unwrap_or(0));
        }

        let existing_id = {
            let mut s = staged.lock();
            if let Some(ref mut wb) = s.write_buffer {
                wb.truncate(new_size);
                return Ok(wb.total_len);
            }
            s.existing_node.as_ref().map(|n| n.id.clone())
        };

        let existing_bytes = if let Some(id) = existing_id {
            let sess = self.ensure_download_session(&staged)?;
            let total: usize = sess.file.size_bytes.parse().unwrap_or(0);
            if total > 0 && new_size > 0 {
                read_file_range(&self.api, &self.cache, &sess, 0, total.min(new_size as usize))?
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        let mut s = staged.lock();
        let mut wb = StagedWriteBuffer::from_existing(existing_bytes);
        wb.truncate(new_size);
        s.write_buffer = Some(wb);
        Ok(new_size)
    }

    pub fn overwrite_handle(&self, handle: u64) -> Result<()> {
        let staged = self.get_staged(handle)?;
        let mut s = staged.lock();
        let mut wb = StagedWriteBuffer::default();
        wb.dirty = true;
        s.write_buffer = Some(wb);
        Ok(())
    }

    pub fn flush_staged(&self, staged: &Arc<Mutex<StagedFile>>, force_delete: bool) -> Result<Option<FileNode>> {
        enum PendingAction {
            Delete(String),
            Upload {
                parent_id: Option<String>,
                name: String,
                data: Vec<u8>,
                overwrite_id: Option<String>,
            },
            None,
        }

        let (key, action) = {
            let mut guard = staged.lock();
            let s = &mut *guard;
            let key = Self::normalize_key(&s.virtual_path);
            let act = if force_delete || s.delete_on_close {
                s.delete_on_close = true;
                if let Some(ref node) = s.existing_node {
                    PendingAction::Delete(node.id.clone())
                } else {
                    PendingAction::None
                }
            } else {
                let needs_upload = s
                    .write_buffer
                    .as_ref()
                    .map(|wb| wb.dirty || (!s.is_directory && s.existing_node.is_none()))
                    .unwrap_or(false);
                if needs_upload {
                    let data = if let Some(ref mut wb) = s.write_buffer {
                        wb.dirty = false;
                        wb.as_slice().to_vec()
                    } else {
                        Vec::new()
                    };
                    PendingAction::Upload {
                        parent_id: s.parent_id.clone(),
                        name: s.name.clone(),
                        data,
                        overwrite_id: s.existing_node.as_ref().map(|n| n.id.clone()),
                    }
                } else {
                    PendingAction::None
                }
            };
            (key, act)
        };

        match action {
            PendingAction::Delete(id) => {
                self.api.delete_file(&id)?;
                staged.lock().existing_node = None;
                self.staged_by_path.lock().remove(&key);
                Ok(None)
            }
            PendingAction::Upload {
                parent_id,
                name,
                data,
                overwrite_id,
            } => {
                match self.api.upload_bytes(
                    parent_id.as_deref(),
                    &name,
                    &data,
                    overwrite_id.as_deref(),
                ) {
                    Ok(uploaded) => {
                        staged.lock().existing_node = Some(uploaded.clone());
                        Ok(Some(uploaded))
                    }
                    Err(err) => {
                        if let Some(ref mut wb) = staged.lock().write_buffer {
                            wb.dirty = true;
                        }
                        Err(err)
                    }
                }
            }
            PendingAction::None => {
                if force_delete {
                    self.staged_by_path.lock().remove(&key);
                }
                Ok(None)
            }
        }
    }

    pub fn flush_staged_background(&self, staged: &Arc<Mutex<StagedFile>>) {
        let upload_job = {
            let mut guard = staged.lock();
            let s = &mut *guard;
            if s.uploading || s.delete_on_close || s.is_directory {
                None
            } else {
                let needs_upload = s
                    .write_buffer
                    .as_ref()
                    .map(|wb| wb.dirty || s.existing_node.is_none())
                    .unwrap_or(false);
                if needs_upload {
                    s.uploading = true;
                    let data = if let Some(ref mut wb) = s.write_buffer {
                        wb.dirty = false;
                        wb.as_slice().to_vec()
                    } else {
                        Vec::new()
                    };
                    Some((
                        Self::normalize_key(&s.virtual_path),
                        s.parent_id.clone(),
                        s.name.clone(),
                        data,
                        s.existing_node.as_ref().map(|n| n.id.clone()),
                    ))
                } else {
                    None
                }
            }
        };

        let Some((key, parent_id, name, data, overwrite_id)) = upload_job else {
            return;
        };

        let api = self.api.clone();
        let staged_ref = staged.clone();
        let staged_map = self.staged_by_path.clone();
        let pending = self.pending_uploads.clone();
        pending.fetch_add(1, std::sync::atomic::Ordering::SeqCst);

        std::thread::spawn(move || {
            match api.upload_bytes(parent_id.as_deref(), &name, &data, overwrite_id.as_deref()) {
                Ok(uploaded) => {
                    let should_remove = {
                        let mut s = staged_ref.lock();
                        s.existing_node = Some(uploaded);
                        s.uploading = false;
                        s.open_handles_count == 0
                            && !s.write_buffer.as_ref().map(|w| w.dirty).unwrap_or(false)
                    };
                    if should_remove {
                        staged_map.lock().remove(&key);
                    }
                }
                Err(err) => {
                    tracing::error!("Background upload failed for {name}: {err}");
                    let mut s = staged_ref.lock();
                    s.uploading = false;
                    if let Some(ref mut wb) = s.write_buffer {
                        wb.dirty = true;
                    }
                }
            }
            pending.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        });
    }

    pub fn cleanup_handle(&self, handle: u64, delete: bool) -> Result<()> {
        if let Ok(staged) = self.get_staged(handle) {
            if delete {
                while staged.lock().uploading {
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
                self.flush_staged(&staged, true)?;
            } else if staged.lock().open_handles_count <= 1 {
                self.flush_staged_background(&staged);
            }
        }
        Ok(())
    }

    pub fn flush_and_close(&self, handle: u64) -> Result<()> {
        if let Some(h) = self.open_handles.lock().remove(&handle) {
            let should_evict = {
                let mut s = h.staged.lock();
                if s.open_handles_count > 0 {
                    s.open_handles_count -= 1;
                }
                s.open_handles_count == 0
            };
            if should_evict {
                let (key, node_id, uploading, delete_on_close) = {
                    let s = h.staged.lock();
                    (
                        Self::normalize_key(&s.virtual_path),
                        s.existing_node.as_ref().map(|n| n.id.clone()),
                        s.uploading,
                        s.delete_on_close,
                    )
                };
                if delete_on_close {
                    while h.staged.lock().uploading {
                        std::thread::sleep(std::time::Duration::from_millis(25));
                    }
                    let _ = self.flush_staged(&h.staged, true);
                } else if !uploading {
                    self.flush_staged_background(&h.staged);
                    if !h.staged.lock().uploading {
                        self.staged_by_path.lock().remove(&key);
                    }
                }
                if let Some(id) = node_id {
                    let _ = self.api.release_lock(&id);
                }
            }
        }
        Ok(())
    }

    pub fn list_dir(&self, path: &str) -> Result<Vec<FileNode>> {
        let clean = path.replace('/', "\\");
        let trimmed = clean.trim_matches('\\');
        let parent_key = Self::normalize_key(path);

        let mut nodes = if trimmed.is_empty() {
            self.api.list_folder(None)?
        } else {
            let dir = self
                .api
                .resolve_path(path)?
                .ok_or_else(|| anyhow::anyhow!("Directory not found"))?;
            self.api.list_folder(Some(&dir.id))?
        };

        // Merge active staged files (e.g., Chrome .crdownload or open writes) in this directory
        let staged_snapshot: Vec<Arc<Mutex<StagedFile>>> =
            self.staged_by_path.lock().values().cloned().collect();
        for st in staged_snapshot {
            let s = st.lock();
            if s.delete_on_close || s.virtual_path == "\\" {
                continue;
            }
            let (st_parent, _) = Self::split_parent_and_name(&s.virtual_path);
            if Self::normalize_key(&st_parent) == parent_key {
                let size = s
                    .write_buffer
                    .as_ref()
                    .map(|wb| wb.total_len)
                    .or_else(|| {
                        s.existing_node
                            .as_ref()
                            .and_then(|n| n.size_bytes.parse::<u64>().ok())
                    })
                    .unwrap_or(0);
                if let Some(existing) = nodes.iter_mut().find(|n| n.name.eq_ignore_ascii_case(&s.name)) {
                    existing.size_bytes = size.to_string();
                } else {
                    nodes.push(FileNode {
                        id: s
                            .existing_node
                            .as_ref()
                            .map(|n| n.id.clone())
                            .unwrap_or_else(|| format!("staged:{}", s.name)),
                        parent_id: s.parent_id.clone(),
                        name: s.name.clone(),
                        mime_type: None,
                        size_bytes: size.to_string(),
                        checksum_sha256: None,
                        file_type: if s.is_directory {
                            "folder".to_string()
                        } else {
                            "file".to_string()
                        },
                        status: "active".to_string(),
                        current_version: 1,
                        etag: String::new(),
                    });
                }
            }
        }
        Ok(nodes)
    }

    pub fn rename(&self, old_path: &str, new_path: &str, replace_if_exists: bool) -> Result<()> {
        let old_key = Self::normalize_key(old_path);
        let new_key = Self::normalize_key(new_path);
        let (new_parent_path, new_name) = Self::split_parent_and_name(new_path);
        let new_parent_id = if new_parent_path == "\\" {
            None
        } else {
            self.api.resolve_path(&new_parent_path)?.map(|n| n.id)
        };

        // If replacing an existing target file (Chrome .crdownload -> final), delete old target first
        if replace_if_exists && old_key != new_key {
            if let Ok(Some(target)) = self.api.resolve_path(new_path) {
                self.api.delete_file(&target.id)?;
            }
            self.staged_by_path.lock().remove(&new_key);
        }

        // Case 1: File is currently staged in-memory / open (Chrome rename before close)
        let staged_opt = self.staged_by_path.lock().remove(&old_key);
        if let Some(staged) = staged_opt {
            while staged.lock().uploading {
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            let existing_id = {
                let mut s = staged.lock();
                s.virtual_path = new_path.to_string();
                s.parent_id = new_parent_id.clone();
                s.name = new_name.clone();
                s.existing_node.as_ref().map(|n| n.id.clone())
            };
            self.staged_by_path.lock().insert(new_key, staged.clone());

            if let Some(id) = existing_id {
                let updated = self.api.rename_or_move(
                    &id,
                    Some(&new_name),
                    Some(new_parent_id.as_deref()),
                    None,
                )?;
                staged.lock().existing_node = Some(updated);
            }
            return Ok(());
        }

        // Case 2: File lives in backend metadata
        let node = self
            .api
            .resolve_path(old_path)?
            .ok_or_else(|| anyhow::anyhow!("Source path not found"))?;
        self.api.rename_or_move(
            &node.id,
            Some(&new_name),
            Some(new_parent_id.as_deref()),
            Some(&node.etag),
        )?;
        Ok(())
    }
}

#[cfg(feature = "winfsp-mount")]
pub mod native_winfsp {
    use super::CloudDiskVfsCore;
    use std::ffi::c_void;
    use std::sync::Arc;
    use std::time::{SystemTime, UNIX_EPOCH};
    use winfsp::filesystem::{
        DirInfo, DirMarker, FileInfo, FileSecurity, FileSystemContext, OpenFileInfo, VolumeInfo,
        WideNameInfo,
    };
    use winfsp::{FspError, Result as FspResult, U16CStr};

    const FSP_CLEANUP_DELETE: u32 = 0x01;
    const FILE_DIRECTORY_FILE: u32 = 0x00000001;
    const FILE_DELETE_ON_CLOSE: u32 = 0x00001000;

    fn now_filetime() -> u64 {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        (secs + 11_644_473_600) * 10_000_000
    }

    fn populate_file_info(fi: &mut FileInfo, is_dir: bool, size: u64) {
        let ts = now_filetime();
        fi.file_attributes = if is_dir { 0x10 } else { 0x80 };
        fi.file_size = if is_dir { 0 } else { size };
        fi.allocation_size = if is_dir {
            0
        } else {
            ((size + 4095) / 4096) * 4096
        };
        fi.creation_time = ts;
        fi.last_access_time = ts;
        fi.last_write_time = ts;
        fi.change_time = ts;
    }

    pub struct WinFspAdapter {
        pub core: Arc<CloudDiskVfsCore>,
    }

    impl FileSystemContext for WinFspAdapter {
        type FileContext = u64;

        fn get_security_by_name(
            &self,
            file_name: &U16CStr,
            _security_descriptor: Option<&mut [c_void]>,
            _reparse_point_resolver: impl FnOnce(&U16CStr) -> Option<FileSecurity>,
        ) -> FspResult<FileSecurity> {
            let path = file_name.to_string_lossy();
            if CloudDiskVfsCore::is_alternate_data_stream(&path) {
                return Err(FspError::NTSTATUS(-1073741772)); // STATUS_OBJECT_NAME_NOT_FOUND
            }
            let (is_dir, _) = self
                .core
                .lookup_metadata(&path)
                .map_err(|_| FspError::NTSTATUS(-1073741772))?
                .ok_or(FspError::NTSTATUS(-1073741772))?;
            Ok(FileSecurity {
                attributes: if is_dir { 0x10 } else { 0x80 },
                reparse: false,
                sz_security_descriptor: 0,
            })
        }

        fn open(
            &self,
            file_name: &U16CStr,
            create_options: u32,
            _granted_access: u32,
            file_info: &mut OpenFileInfo,
        ) -> FspResult<Self::FileContext> {
            let path = file_name.to_string_lossy();
            let handle = self
                .core
                .open_existing(&path)
                .map_err(|_| FspError::NTSTATUS(-1073741772))?;
            if let Ok(staged) = self.core.get_staged(handle) {
                let mut s = staged.lock();
                if (create_options & FILE_DELETE_ON_CLOSE) != 0 {
                    s.delete_on_close = true;
                }
                let size = s
                    .write_buffer
                    .as_ref()
                    .map(|wb| wb.total_len)
                    .or_else(|| {
                        s.existing_node
                            .as_ref()
                            .and_then(|n| n.size_bytes.parse::<u64>().ok())
                    })
                    .unwrap_or(0);
                populate_file_info(file_info.as_mut(), s.is_directory, size);
            }
            Ok(handle)
        }

        fn create(
            &self,
            file_name: &U16CStr,
            create_options: u32,
            _granted_access: u32,
            _file_attributes: u32,
            _security_descriptor: Option<&[c_void]>,
            _allocation_size: u64,
            _extra_buffer: Option<&[u8]>,
            _extra_buffer_is_reparse_point: bool,
            file_info: &mut OpenFileInfo,
        ) -> FspResult<Self::FileContext> {
            let path = file_name.to_string_lossy();
            if CloudDiskVfsCore::is_alternate_data_stream(&path) {
                return Err(FspError::NTSTATUS(-1073741773)); // STATUS_OBJECT_NAME_INVALID
            }
            let is_dir = (create_options & FILE_DIRECTORY_FILE) != 0;
            let handle = self
                .core
                .create_entry(&path, is_dir)
                .map_err(|e| {
                    tracing::error!("create failed for {path}: {e}");
                    FspError::NTSTATUS(-1073741823)
                })?;
            if let Ok(staged) = self.core.get_staged(handle) {
                if (create_options & FILE_DELETE_ON_CLOSE) != 0 {
                    staged.lock().delete_on_close = true;
                }
            }
            populate_file_info(file_info.as_mut(), is_dir, 0);
            Ok(handle)
        }

        fn cleanup(&self, context: &Self::FileContext, _file_name: Option<&U16CStr>, flags: u32) {
            let delete = (flags & FSP_CLEANUP_DELETE) != 0;
            if let Err(e) = self.core.cleanup_handle(*context, delete) {
                tracing::error!("cleanup flush/delete error on handle {}: {e}", context);
            }
        }

        fn close(&self, context: Self::FileContext) {
            if let Err(e) = self.core.flush_and_close(context) {
                tracing::error!("close error on handle {}: {e}", context);
            }
        }

        fn get_file_info(&self, context: &Self::FileContext, file_info: &mut FileInfo) -> FspResult<()> {
            if let Ok(staged) = self.core.get_staged(*context) {
                let s = staged.lock();
                let size = s
                    .write_buffer
                    .as_ref()
                    .map(|wb| wb.total_len)
                    .or_else(|| {
                        s.existing_node
                            .as_ref()
                            .and_then(|n| n.size_bytes.parse::<u64>().ok())
                    })
                    .unwrap_or(0);
                populate_file_info(file_info, s.is_directory, size);
            }
            Ok(())
        }

        fn get_security(
            &self,
            _context: &Self::FileContext,
            _security_descriptor: Option<&mut [c_void]>,
        ) -> FspResult<u64> {
            Ok(0)
        }

        fn set_security(
            &self,
            _context: &Self::FileContext,
            _security_information: u32,
            _modification_descriptor: winfsp::filesystem::ModificationDescriptor,
        ) -> FspResult<()> {
            // ACLs are not enforced on the virtual drive; accept NTFS security copy cleanly
            Ok(())
        }

        fn set_basic_info(
            &self,
            context: &Self::FileContext,
            _file_attributes: u32,
            _creation_time: u64,
            _last_access_time: u64,
            _last_write_time: u64,
            _last_change_time: u64,
            file_info: &mut FileInfo,
        ) -> FspResult<()> {
            self.get_file_info(context, file_info)
        }

        fn set_file_size(
            &self,
            context: &Self::FileContext,
            new_size: u64,
            set_allocation_size: bool,
            file_info: &mut FileInfo,
        ) -> FspResult<()> {
            let size = self
                .core
                .set_size(*context, new_size, set_allocation_size)
                .map_err(|e| {
                    tracing::error!("set_file_size error: {e}");
                    FspError::NTSTATUS(-1073741823)
                })?;
            populate_file_info(file_info, false, size);
            Ok(())
        }

        fn overwrite(
            &self,
            context: &Self::FileContext,
            _file_attributes: u32,
            _replace_file_attributes: bool,
            _allocation_size: u64,
            _extra_buffer: Option<&[u8]>,
            file_info: &mut FileInfo,
        ) -> FspResult<()> {
            self.core
                .overwrite_handle(*context)
                .map_err(|_| FspError::NTSTATUS(-1073741823))?;
            populate_file_info(file_info, false, 0);
            Ok(())
        }

        fn flush(&self, context: Option<&Self::FileContext>, file_info: &mut FileInfo) -> FspResult<()> {
            if let Some(ctx) = context {
                if let Ok(staged) = self.core.get_staged(*ctx) {
                    self.core.flush_staged(&staged, false).map_err(|e| {
                        tracing::error!("flush upload error: {e}");
                        FspError::NTSTATUS(-1073741823)
                    })?;
                }
                self.get_file_info(ctx, file_info)?;
            }
            Ok(())
        }

        fn read(&self, context: &Self::FileContext, buffer: &mut [u8], offset: u64) -> FspResult<u32> {
            let data = self
                .core
                .read_at(*context, offset, buffer.len())
                .map_err(|_| FspError::NTSTATUS(-1073741823))?;
            let n = data.len().min(buffer.len());
            buffer[..n].copy_from_slice(&data[..n]);
            Ok(n as u32)
        }

        fn write(
            &self,
            context: &Self::FileContext,
            buffer: &[u8],
            offset: u64,
            write_to_eof: bool,
            _constrained_io: bool,
            file_info: &mut FileInfo,
        ) -> FspResult<u32> {
            let actual_offset = if write_to_eof {
                self.core
                    .get_staged(*context)
                    .ok()
                    .and_then(|st| st.lock().write_buffer.as_ref().map(|wb| wb.total_len))
                    .unwrap_or(offset)
            } else {
                offset
            };
            let n = self
                .core
                .write_at(*context, actual_offset, buffer)
                .map_err(|e| {
                    tracing::error!("write_at error: {e}");
                    FspError::NTSTATUS(-1073741823)
                })?;
            let size = self
                .core
                .get_staged(*context)
                .ok()
                .and_then(|st| st.lock().write_buffer.as_ref().map(|wb| wb.total_len))
                .unwrap_or(0);
            populate_file_info(file_info, false, size);
            Ok(n as u32)
        }

        fn read_directory(
            &self,
            context: &Self::FileContext,
            _pattern: Option<&U16CStr>,
            marker: DirMarker,
            buffer: &mut [u8],
        ) -> FspResult<u32> {
            let path = self
                .core
                .get_staged(*context)
                .map(|st| st.lock().virtual_path.clone())
                .unwrap_or_else(|_| "\\".to_string());

            if marker.is_none() {
                let nodes = self
                    .core
                    .list_dir(&path)
                    .map_err(|_| FspError::NTSTATUS(-1073741823))?;

                let guard = self.core.open_handles.lock();
                if let Some(h) = guard.get(context) {
                    if let Ok(lock) = h.dir_buffer.acquire(true, None) {
                        if path != "\\" {
                            for special in [".", ".."] {
                                let mut entry = DirInfo::<255>::new();
                                let _ = entry.set_name(special);
                                populate_file_info(entry.file_info_mut(), true, 0);
                                let _ = lock.write(&mut entry);
                            }
                        }
                        for node in nodes {
                            let mut entry = DirInfo::<255>::new();
                            if entry.set_name(&node.name).is_ok() {
                                let is_dir = node.file_type == "folder";
                                let size = node.size_bytes.parse::<u64>().unwrap_or(0);
                                populate_file_info(entry.file_info_mut(), is_dir, size);
                                let _ = lock.write(&mut entry);
                            }
                        }
                    }
                }
            }

            let guard = self.core.open_handles.lock();
            if let Some(h) = guard.get(context) {
                Ok(h.dir_buffer.read(marker, buffer))
            } else {
                Ok(0)
            }
        }

        fn rename(
            &self,
            _context: &Self::FileContext,
            file_name: &U16CStr,
            new_file_name: &U16CStr,
            replace_if_exists: bool,
        ) -> FspResult<()> {
            self.core
                .rename(
                    &file_name.to_string_lossy(),
                    &new_file_name.to_string_lossy(),
                    replace_if_exists,
                )
                .map_err(|e| {
                    tracing::error!("rename error: {e}");
                    FspError::NTSTATUS(-1073741823)
                })
        }

        fn set_delete(
            &self,
            context: &Self::FileContext,
            _file_name: &U16CStr,
            delete_file: bool,
        ) -> FspResult<()> {
            if let Ok(staged) = self.core.get_staged(*context) {
                staged.lock().delete_on_close = delete_file;
            }
            Ok(())
        }

        fn get_volume_info(&self, volume_info: &mut VolumeInfo) -> FspResult<()> {
            let (total, free) = self.core.volume_capacity().unwrap_or((0, 0));
            volume_info.total_size = total;
            volume_info.free_size = free;
            volume_info.set_volume_label("CloudDisk");
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn staged_file_is_visible_across_handles_and_renamable_before_close() {
        let api = Arc::new(CloudApiClient::new("http://127.0.0.1:1/v1", None).unwrap());
        let cache = Arc::new(DiskCache::new(PathBuf::from(r"D:\DevCache\clouddisk-test-cache")).unwrap());
        let core = CloudDiskVfsCore::new(api, cache);

        let h1 = core.create_entry(r"\Unconfirmed 100.crdownload", false).unwrap();
        core.write_at(h1, 0, b"chrome-partial").unwrap();

        // Second handle (e.g. Explorer/Defender/Chrome) sees staged file immediately
        let meta = core.lookup_metadata(r"\Unconfirmed 100.crdownload").unwrap();
        assert_eq!(meta, Some((false, 14)));

        // Chrome renames .crdownload -> final.bin before closing handle
        core.rename(r"\Unconfirmed 100.crdownload", r"\final.bin", true).unwrap();
        assert_eq!(core.lookup_metadata(r"\Unconfirmed 100.crdownload").unwrap(), None);
        assert_eq!(core.lookup_metadata(r"\final.bin").unwrap(), Some((false, 14)));

        // Alternate Data Stream (:Zone.Identifier) is rejected cleanly
        assert!(CloudDiskVfsCore::is_alternate_data_stream(r"\final.bin:Zone.Identifier"));
        assert!(core.create_entry(r"\final.bin:Zone.Identifier", false).is_err());
    }
}
