use anyhow::Result;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;

pub struct DiskCache {
    root: PathBuf,
}

impl DiskCache {
    pub fn new(root: PathBuf) -> Result<Self> {
        fs::create_dir_all(&root)?;
        Ok(Self { root })
    }

    fn path_for(&self, key: &str) -> PathBuf {
        let safe = key.replace(['/', '\\', ':'], "_");
        self.root.join(format!("{safe}.chunk"))
    }

    pub fn write_chunk(&self, key: &str, bytes: &[u8]) -> Result<()> {
        let p = self.path_for(key);
        fs::write(p, bytes)?;
        Ok(())
    }

    pub fn read_range(&self, key: &str, start: u64, end_inclusive: u64) -> Result<Option<Vec<u8>>> {
        let p = self.path_for(key);
        if !p.exists() {
            return Ok(None);
        }
        let mut f = File::open(p)?;
        let len = (end_inclusive - start + 1) as usize;
        f.seek(SeekFrom::Start(start))?;
        let mut buf = vec![0u8; len];
        f.read_exact(&mut buf)?;
        Ok(Some(buf))
    }
}
