use anyhow::Result;
use crate::cache::disk_cache::DiskCache;
use crate::cloud::api_client::{CloudApiClient, DownloadSession};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChunkSlice {
    pub chunk_index: u32,
    pub local_start: u64,
    pub local_end: u64,
}

/// Maps an arbitrary file-offset read [offset, offset + len) to exact chunk indices and local byte ranges.
/// Ensures seeking to the end of a 100GB video downloads only the required chunks.
pub fn plan_read_slices(total_size: u64, chunk_size: u64, offset: u64, len: u64) -> Vec<ChunkSlice> {
    if total_size == 0 || len == 0 || offset >= total_size || chunk_size == 0 {
        return Vec::new();
    }
    let clamped_end = (offset.saturating_add(len)).min(total_size) - 1;
    let first_chunk = (offset / chunk_size) as u32;
    let last_chunk = (clamped_end / chunk_size) as u32;

    let mut slices = Vec::new();
    for idx in first_chunk..=last_chunk {
        let chunk_start = (idx as u64) * chunk_size;
        let remaining = total_size - chunk_start;
        let chunk_len = remaining.min(chunk_size);
        let chunk_end = chunk_start + chunk_len - 1;

        let global_start = offset.max(chunk_start);
        let global_end = clamped_end.min(chunk_end);
        slices.push(ChunkSlice {
            chunk_index: idx,
            local_start: global_start - chunk_start,
            local_end: global_end - chunk_start,
        });
    }
    slices
}

pub fn read_file_range(
    api: &CloudApiClient,
    cache: &DiskCache,
    session: &DownloadSession,
    offset: u64,
    len: usize,
) -> Result<Vec<u8>> {
    let total_size: u64 = session.file.size_bytes.parse().unwrap_or(0);
    let chunk_size: u64 = session.manifest.chunk_size_bytes.parse().unwrap_or(256 * 1024 * 1024);
    let slices = plan_read_slices(total_size, chunk_size, offset, len as u64);

    let mut out = Vec::with_capacity(len);
    for s in slices {
        let chunk = session
            .chunks
            .iter()
            .find(|c| c.chunk_index == s.chunk_index)
            .ok_or_else(|| anyhow::anyhow!("Missing chunk {}", s.chunk_index))?;

        let cache_key = format!("{}-v{}-c{}", session.file.id, session.file.current_version, s.chunk_index);
        if let Some(cached) = cache.read_range(&cache_key, s.local_start, s.local_end)? {
            out.extend_from_slice(&cached);
        } else {
            let chunk_bytes = api.fetch_chunk_range(&chunk.download_url, s.local_start, s.local_end)?;
            out.extend_from_slice(&chunk_bytes);
            // If full chunk was requested or small chunk, store in disk cache
            let full_len: u64 = chunk.size_bytes.parse().unwrap_or(0);
            if s.local_start == 0 && s.local_end + 1 == full_len {
                let _ = cache.write_chunk(&cache_key, &chunk_bytes);
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_seek_near_end_of_100gb_file_to_single_chunk() {
        let total = 100 * 1024 * 1024 * 1024_u64;
        let chunk = 256 * 1024 * 1024_u64;
        let slices = plan_read_slices(total, chunk, total - 4096, 4096);
        assert_eq!(slices.len(), 1);
        assert_eq!(slices[0].chunk_index, 399);
        assert_eq!(slices[0].local_end - slices[0].local_start + 1, 4096);
    }

    #[test]
    fn splits_cross_chunk_random_read() {
        let slices = plan_read_slices(1000, 400, 350, 500);
        assert_eq!(
            slices,
            vec![
                ChunkSlice { chunk_index: 0, local_start: 350, local_end: 399 },
                ChunkSlice { chunk_index: 1, local_start: 0, local_end: 399 },
                ChunkSlice { chunk_index: 2, local_start: 0, local_end: 49 },
            ]
        );
    }
}
