# CloudDisk — Unified Multi-R2 Virtual Storage Platform

**One Drive. Multiple R2 Accounts.**  
CloudDisk aggregates multiple Cloudflare R2 accounts and buckets into a single unified virtual filesystem accessible from **Windows (`Z:` virtual drive)**, **Web File Manager**, and **Android (Jetpack Compose + SAF `DocumentsProvider`)**.

## Repository Structure

```text
├── apps/
│   ├── web/                # React + TypeScript + Tailwind CSS dashboard & file manager
│   ├── desktop/            # Tauri 2 desktop controller + WinFsp Rust virtual filesystem (clouddisk-vfs)
│   └── android/            # Kotlin + Jetpack Compose + WorkManager + SAF DocumentsProvider
├── services/
│   ├── api/                # NestJS REST + Socket.IO API + Prisma ORM (PostgreSQL)
│   └── worker/             # BullMQ background jobs (reservation reaper, bucket migration)
├── packages/
│   ├── shared-types/       # Shared domain DTOs and constants (9 GiB bucket cap, 256 MiB chunk)
│   ├── chunk-protocol/     # Chunk splitting & arbitrary byte-range -> chunk mapper
│   ├── file-manifest/      # Canonical manifest builder & validator
│   ├── crypto/             # AES-256-GCM R2 credential cipher & SHA-256 helpers
│   ├── validation/         # Zod request schemas
│   ├── storage-engine/     # R2 S3 adapter (AWS SDK v3) + 5 Bucket Allocator policies
│   └── api-client/         # Typed REST client
├── scripts/                # D-drive PostgreSQL/Redis dev scripts, backup/restore, WinFsp installer
└── tests/acceptance/       # Multi-account S3 end-to-end acceptance suite
```

## Quick Start (D-Drive Local Development)

1. Start local PostgreSQL & Redis on `D:\`:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/dev-services.ps1 -Action start
   ```
2. Install dependencies, generate Prisma client, push schema, and build:
   ```powershell
   pnpm install
   pnpm db:generate
   pnpm db:migrate
   pnpm build
   ```
3. Run API, Worker, and Web Dashboard:
   ```powershell
   pnpm dev:api
   pnpm dev:worker
   pnpm dev:web
   ```
4. Windows `Z:` Virtual Drive (requires WinFsp kernel driver via `scripts/install-winfsp-admin.ps1`):
   ```powershell
   cd apps/desktop/clouddisk-vfs
   cargo run --features winfsp-mount -- --api-url http://127.0.0.1:3001/v1 --mount Z:
   ```
5. Android APK:
   ```powershell
   cd apps/android
   gradle assembleDebug
   ```
