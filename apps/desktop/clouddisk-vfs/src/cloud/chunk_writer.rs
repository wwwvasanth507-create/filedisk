/// Stages random writes in memory / temp pages before flushing committed chunks to CloudDisk.
#[derive(Debug, Default)]
pub struct StagedWriteBuffer {
    pub total_len: u64,
    pub dirty: bool,
    dense: Vec<u8>,
}

impl StagedWriteBuffer {
    pub fn from_existing(bytes: Vec<u8>) -> Self {
        let len = bytes.len() as u64;
        Self {
            total_len: len,
            dirty: false,
            dense: bytes,
        }
    }

    pub fn write_at(&mut self, offset: u64, buf: &[u8]) {
        let end = offset as usize + buf.len();
        if end > self.dense.len() {
            self.dense.resize(end, 0);
        }
        self.dense[offset as usize..end].copy_from_slice(buf);
        self.total_len = self.dense.len() as u64;
        self.dirty = true;
    }

    pub fn truncate(&mut self, new_size: u64) {
        self.dense.resize(new_size as usize, 0);
        self.total_len = new_size;
        self.dirty = true;
    }

    pub fn as_slice(&self) -> &[u8] {
        &self.dense
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supports_random_writes_and_truncate() {
        let mut buf = StagedWriteBuffer::default();
        buf.write_at(5, b"world");
        buf.write_at(0, b"hello");
        assert_eq!(buf.as_slice(), b"helloworld");
        buf.truncate(5);
        assert_eq!(buf.as_slice(), b"hello");
    }
}
