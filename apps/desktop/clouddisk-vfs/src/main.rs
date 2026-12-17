use anyhow::Result;
use clap::Parser;
use std::path::PathBuf;
use std::sync::Arc;
use clouddisk_vfs::cache::disk_cache::DiskCache;
use clouddisk_vfs::cloud::api_client::CloudApiClient;
use clouddisk_vfs::filesystem::winfsp_vfs::CloudDiskVfsCore;

#[derive(Parser, Debug)]
#[command(name = "clouddisk-vfs", about = "CloudDisk WinFsp Z: Virtual Drive Service")]
struct Args {
    #[arg(long, default_value = "http://127.0.0.1:3001/v1")]
    api_url: String,
    #[arg(long, default_value = "Z:")]
    mount: String,
    #[arg(long, default_value = r"D:\DevCache\clouddisk-cache")]
    cache_dir: PathBuf,
    #[arg(long)]
    email: Option<String>,
    #[arg(long)]
    password: Option<String>,
    #[arg(long)]
    token: Option<String>,
}

fn main() -> Result<()> {
    tracing_subscriber::fmt::init();
    let args = Args::parse();

    let api = Arc::new(CloudApiClient::new(&args.api_url, args.token.clone())?);
    if args.token.is_none() {
        if let (Some(email), Some(password)) = (args.email.as_deref(), args.password.as_deref()) {
            api.login(email, password, "Windows Z: Drive Service")?;
        }
    }

    let cache = Arc::new(DiskCache::new(args.cache_dir.clone())?);
    let _core = Arc::new(CloudDiskVfsCore::new(api, cache));

    #[cfg(feature = "winfsp-mount")]
    {
        use winfsp::host::{FileSystemHost, VolumeParams};
        use clouddisk_vfs::filesystem::winfsp_vfs::native_winfsp::WinFspAdapter;
        winfsp::winfsp_init_or_die();
        let mut params = VolumeParams::new();
        params
            .sector_size(4096)
            .sectors_per_allocation_unit(1)
            .volume_creation_time(0)
            .volume_serial_number(0xCD15_0001)
            .file_info_timeout(1000)
            .case_sensitive_search(false)
            .case_preserved_names(true)
            .unicode_on_disk(true)
            .persistent_acls(false)
            .flush_and_purge_on_cleanup(true)
            .filesystem_name("CloudDisk");
        let mut host = FileSystemHost::new(params, WinFspAdapter { core: _core.clone() })?;
        host.mount(&args.mount)?;
        host.start()?;
        tracing::info!("CloudDisk mounted at {}", args.mount);
        tokio::runtime::Runtime::new()?.block_on(tokio::signal::ctrl_c())?;
        tracing::info!("Waiting for pending background uploads before unmounting...");
        _core.wait_for_pending_uploads();
        host.stop();
        host.unmount();
    }

    #[cfg(not(feature = "winfsp-mount"))]
    {
        tracing::info!(
            "CloudDisk VFS core initialized (mount target {}). Build with `--features winfsp-mount` after installing WinFsp kernel driver.",
            args.mount
        );
    }

    Ok(())
}
