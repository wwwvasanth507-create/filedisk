import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Cloud,
  Database,
  Download,
  Eye,
  File as FileIcon,
  Folder,
  FolderPlus,
  HardDrive,
  Laptop,
  Link2,
  LogOut,
  Pause,
  Play,
  RefreshCw,
  Search,
  Settings as SettingsIcon,
  Shield,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { io } from 'socket.io-client';
import {
  AllocationPolicy,
  BucketDto,
  BucketStatus,
  DEFAULT_BUCKET_CAPACITY_BYTES,
  FileManifestDto,
  FileNodeDto,
  GIB,
  MIB,
  R2AccountDto,
  StorageSummaryDto,
  UserProfile,
} from '@clouddisk/shared-types';
import { Badge, Button, Card, Input, ProgressBar } from './components/ui';
import { api, clearSession, formatBytes, loadSavedSession, saveSession } from './lib/api';
import { ActiveUploadItem, uploadFileDirectToR2 } from './lib/uploader';

type NavTab =
  | 'dashboard'
  | 'files'
  | 'uploads'
  | 'accounts'
  | 'buckets'
  | 'devices'
  | 'shares'
  | 'settings'
  | 'security';

export default function App() {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [tab, setTab] = useState<NavTab>('dashboard');

  const [summary, setSummary] = useState<StorageSummaryDto | null>(null);
  const [accounts, setAccounts] = useState<R2AccountDto[]>([]);
  const [buckets, setBuckets] = useState<BucketDto[]>([]);
  const [files, setFiles] = useState<FileNodeDto[]>([]);
  const [breadcrumbs, setBreadcrumbs] = useState<Array<{ id: string | null; name: string }>>([
    { id: null, name: 'My CloudDisk' },
  ]);
  const [showTrash, setShowTrash] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  const [uploads, setUploads] = useState<ActiveUploadItem[]>([]);
  const uploadControlRef = useRef<Record<string, { paused: boolean; cancelled: boolean }>>({});

  const [devices, setDevices] = useState<Array<{ id: string; deviceName: string; platform: string; lastSeen: string; revokedAt: string | null }>>([]);
  const [shares, setShares] = useState<Array<{ id: string; fileId: string; fileName?: string; token: string; expiresAt: string | null; hasPassword: boolean; downloadCount: number }>>([]);
  const [auditLogs, setAuditLogs] = useState<Array<{ id: string; action: string; resourceType: string | null; resourceId: string | null; createdAt: string }>>([]);

  // Modals / forms
  const [newFolderName, setNewFolderName] = useState('');
  const [manifestModal, setManifestModal] = useState<{ file: FileNodeDto; manifest: FileManifestDto } | null>(null);
  const [previewModal, setPreviewModal] = useState<{ file: FileNodeDto; url: string } | null>(null);

  // Account form
  const [accName, setAccName] = useState('');
  const [accId, setAccId] = useState('');
  const [accEndpoint, setAccEndpoint] = useState('');
  const [accKey, setAccKey] = useState('');
  const [accSecret, setAccSecret] = useState('');

  // Bucket form
  const [bucketAccountId, setBucketAccountId] = useState('');
  const [bucketName, setBucketName] = useState('');
  const [bucketCapGb, setBucketCapGb] = useState('9');
  const [bucketPriority, setBucketPriority] = useState('100');

  const [toast, setToast] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const currentFolderId = breadcrumbs[breadcrumbs.length - 1]?.id ?? null;

  function notify(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(null), 4000);
  }

  async function refreshAll(folderId = currentFolderId, trash = showTrash, search = searchQuery) {
    const [me, sum, accs, bkts, fls] = await Promise.all([
      api.me(),
      api.getStorageSummary(),
      api.listAccounts(),
      api.listBuckets(),
      api.listFiles(folderId, trash, search || undefined),
    ]);
    setUser(me);
    setSummary(sum);
    setAccounts(accs);
    setBuckets(bkts);
    setFiles(fls);
    if (!bucketAccountId && accs.length > 0) setBucketAccountId(accs[0].id);
  }

  useEffect(() => {
    const saved = loadSavedSession();
    if (saved) {
      refreshAll(null, false, '').catch(() => clearSession());
    }
  }, []);

  useEffect(() => {
    if (!user) return;
    const token = api.getAccessToken();
    if (!token) return;
    const socket = io('/sync', { auth: { token } });
    socket.on('sync:event', () => {
      refreshAll().catch(() => undefined);
    });
    return () => {
      socket.disconnect();
    };
  }, [user?.id, currentFolderId, showTrash, searchQuery]);

  async function handleAuth(e: React.FormEvent) {
    e.preventDefault();
    setAuthError(null);
    try {
      const tokens =
        authMode === 'login'
          ? await api.login(email, password, 'CloudDisk Web Console', 'web')
          : await api.register(email, password, 'CloudDisk Web Console', 'web');
      saveSession(tokens.accessToken, tokens.refreshToken, tokens.deviceId);
      setUser(tokens.user);
      await refreshAll(null, false, '');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Authentication failed');
    }
  }

  async function handleLogout() {
    await api.logout().catch(() => undefined);
    clearSession();
    setUser(null);
  }

  async function handleFilesSelected(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    setTab('uploads');

    for (const file of Array.from(fileList)) {
      const localId = crypto.randomUUID();
      uploadControlRef.current[localId] = { paused: false, cancelled: false };
      setUploads((prev) => [
        {
          localId,
          fileName: file.name,
          totalBytes: file.size,
          uploadedBytes: 0,
          completedChunks: 0,
          totalChunks: 1,
          status: 'preparing',
        },
        ...prev,
      ]);

      uploadFileDirectToR2({
        file,
        parentId: currentFolderId,
        onProgress: (patch) => {
          setUploads((prev) =>
            prev.map((u) => (u.localId === localId ? { ...u, ...patch } : u)),
          );
        },
        shouldPause: () => uploadControlRef.current[localId]?.paused ?? false,
        shouldCancel: () => uploadControlRef.current[localId]?.cancelled ?? false,
      })
        .then(() => {
          notify(`Uploaded ${file.name}`);
          refreshAll().catch(() => undefined);
        })
        .catch((err) => {
          notify(`Upload failed: ${err instanceof Error ? err.message : 'error'}`);
        });
    }
  }

  async function downloadFile(file: FileNodeDto) {
    try {
      let blob: Blob;
      try {
        const session = await api.getDownloadSession(file.id);
        const parts: BlobPart[] = [];
        for (const ch of session.chunks) {
          const res = await fetch(ch.downloadUrl);
          if (!res.ok) throw new Error(`Failed to fetch chunk ${ch.chunkIndex}`);
          parts.push(await res.arrayBuffer());
        }
        blob = new Blob(parts, { type: file.mimeType ?? 'application/octet-stream' });
      } catch {
        const token = api.getAccessToken();
        const streamRes = await fetch(`/v1/files/${file.id}/stream`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!streamRes.ok) throw new Error(`Download failed (${streamRes.status})`);
        blob = await streamRes.blob();
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.name;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Download failed');
    }
  }

  async function openPreview(file: FileNodeDto) {
    try {
      const token = api.getAccessToken();
      const res = await fetch(`/v1/files/${file.id}/stream`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error('Preview stream failed');
      const blob = await res.blob();
      setPreviewModal({ file, url: URL.createObjectURL(blob) });
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Preview unavailable');
    }
  }

  if (!user) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 p-4">
        <Card className="w-full max-w-md space-y-6">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-blue-600/20 text-blue-400">
              <Cloud className="h-6 w-6" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-white">CloudDisk</h1>
              <p className="text-xs text-slate-400">One Drive. Multiple R2 Accounts.</p>
            </div>
          </div>

          <form onSubmit={handleAuth} className="space-y-4">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">Email</label>
              <Input
                type="email"
                required
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">Password</label>
              <Input
                type="password"
                required
                minLength={8}
                placeholder="Minimum 8 characters"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            {authError && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-2.5 text-xs text-rose-300">
                {authError}
              </div>
            )}
            <Button type="submit" className="w-full">
              {authMode === 'login' ? 'Sign In' : 'Create CloudDisk Account'}
            </Button>
          </form>

          <div className="text-center text-xs text-slate-400">
            {authMode === 'login' ? (
              <button className="text-blue-400 hover:underline" onClick={() => setAuthMode('register')}>
                Need an account? Register
              </button>
            ) : (
              <button className="text-blue-400 hover:underline" onClick={() => setAuthMode('login')}>
                Already have an account? Sign in
              </button>
            )}
          </div>
        </Card>
      </div>
    );
  }

  const navItems: Array<{ id: NavTab; label: string; icon: React.ReactNode }> = [
    { id: 'dashboard', label: 'Dashboard', icon: <HardDrive className="h-4 w-4" /> },
    { id: 'files', label: 'My Files', icon: <Folder className="h-4 w-4" /> },
    { id: 'uploads', label: 'Uploads', icon: <Upload className="h-4 w-4" /> },
    { id: 'accounts', label: 'R2 Accounts', icon: <Cloud className="h-4 w-4" /> },
    { id: 'buckets', label: 'Buckets', icon: <Database className="h-4 w-4" /> },
    { id: 'devices', label: 'Devices', icon: <Laptop className="h-4 w-4" /> },
    { id: 'shares', label: 'Shared Files', icon: <Link2 className="h-4 w-4" /> },
    { id: 'settings', label: 'Settings', icon: <SettingsIcon className="h-4 w-4" /> },
    { id: 'security', label: 'Security', icon: <Shield className="h-4 w-4" /> },
  ];

  return (
    <div className="flex min-h-screen bg-slate-950 text-slate-100">
      {/* Sidebar */}
      <aside className="flex w-64 flex-col border-r border-slate-800 bg-slate-900/60 p-4">
        <div className="mb-6 flex items-center gap-3 px-2">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-600/20 text-blue-400">
            <Cloud className="h-5 w-5" />
          </div>
          <div>
            <div className="font-bold text-white">CloudDisk</div>
            <div className="text-[11px] text-slate-400">Unified Virtual Drive</div>
          </div>
        </div>

        <nav className="flex-1 space-y-1">
          {navItems.map((item) => (
            <button
              key={item.id}
              onClick={async () => {
                setTab(item.id);
                if (item.id === 'devices') setDevices(await api.listDevices());
                if (item.id === 'shares') setShares(await api.listShares());
                if (item.id === 'security') setAuditLogs(await api.listAuditLogs());
              }}
              className={`flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm transition ${
                tab === item.id
                  ? 'bg-blue-600/20 font-medium text-blue-300'
                  : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-200'
              }`}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
        </nav>

        <div className="mt-4 border-t border-slate-800 pt-4">
          <div className="mb-2 truncate px-2 text-xs text-slate-400">{user.email}</div>
          <Button variant="ghost" size="sm" className="w-full justify-start" onClick={handleLogout}>
            <LogOut className="h-4 w-4" /> Sign Out
          </Button>
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 overflow-y-auto p-6">
        {toast && (
          <div className="fixed bottom-5 right-5 z-50 rounded-lg border border-blue-500/40 bg-slate-900 px-4 py-2.5 text-sm text-blue-200 shadow-lg">
            {toast}
          </div>
        )}

        {/* DASHBOARD */}
        {tab === 'dashboard' && summary && (
          <div className="space-y-6">
            <div className="flex items-center justify-between">
              <h2 className="text-2xl font-bold text-white">Unified Storage Overview</h2>
              <Button variant="secondary" size="sm" onClick={() => refreshAll()}>
                <RefreshCw className="h-3.5 w-3.5" /> Refresh
              </Button>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
              <Card>
                <div className="text-xs text-slate-400">Logical Total Capacity</div>
                <div className="mt-1 text-2xl font-bold text-white">
                  {formatBytes(summary.totalCapacityBytes)}
                </div>
                <div className="mt-1 text-xs text-slate-400">
                  {summary.activeBucketCount}/{summary.bucketCount} buckets active
                </div>
              </Card>
              <Card>
                <div className="text-xs text-slate-400">Used Storage</div>
                <div className="mt-1 text-2xl font-bold text-blue-400">
                  {formatBytes(summary.totalUsedBytes)}
                </div>
                <div className="mt-1 text-xs text-slate-400">
                  Reserved: {formatBytes(summary.totalReservedBytes)}
                </div>
              </Card>
              <Card>
                <div className="text-xs text-slate-400">Available Capacity</div>
                <div className="mt-1 text-2xl font-bold text-emerald-400">
                  {formatBytes(summary.totalAvailableBytes)}
                </div>
                <div className="mt-1 text-xs text-slate-400">
                  Policy: {user.allocationPolicy.replace('_', ' ')}
                </div>
              </Card>
              <Card>
                <div className="text-xs text-slate-400">Connected Infrastructure</div>
                <div className="mt-1 text-2xl font-bold text-white">{summary.accountCount} Accounts</div>
                <div className="mt-1 text-xs text-slate-400">{summary.fileCount} active files</div>
              </Card>
            </div>

            <Card>
              <h3 className="mb-4 text-sm font-semibold text-slate-200">Bucket Allocation Pool</h3>
              {buckets.length === 0 ? (
                <p className="text-sm text-slate-400">
                  No buckets registered yet. Add an R2 Account and register a bucket (default 9 GiB limit).
                </p>
              ) : (
                <div className="space-y-4">
                  {buckets.map((b) => (
                    <div key={b.id} className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-white">{b.bucketName}</span>
                          <span className="text-slate-400">({b.accountName})</span>
                          <Badge color={b.overCapacity ? 'rose' : b.enabled && b.status === 'active' ? 'emerald' : 'amber'}>
                            {b.overCapacity ? 'over-capacity' : b.status}
                          </Badge>
                        </div>
                        <span className="text-slate-300">
                          {formatBytes(b.usedBytes)} / {formatBytes(b.capacityBytes)}
                        </span>
                      </div>
                      <ProgressBar
                        value={Number(b.usedBytes) + Number(b.reservedBytes)}
                        max={Number(b.capacityBytes)}
                        colorClass={b.overCapacity ? 'bg-rose-500' : 'bg-blue-500'}
                      />
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </div>
        )}

        {/* MY FILES */}
        {tab === 'files' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-sm">
                {breadcrumbs.map((bc, idx) => (
                  <React.Fragment key={bc.id ?? 'root'}>
                    {idx > 0 && <span className="text-slate-500">/</span>}
                    <button
                      onClick={() => {
                        const next = breadcrumbs.slice(0, idx + 1);
                        setBreadcrumbs(next);
                        refreshAll(bc.id, showTrash, searchQuery);
                      }}
                      className="font-medium text-blue-400 hover:underline"
                    >
                      {bc.name}
                    </button>
                  </React.Fragment>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <div className="relative">
                  <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
                  <Input
                    className="w-56 pl-8 py-1.5 text-xs"
                    placeholder="Search files..."
                    value={searchQuery}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      refreshAll(currentFolderId, showTrash, e.target.value);
                    }}
                  />
                </div>
                <Button
                  variant={showTrash ? 'primary' : 'secondary'}
                  size="sm"
                  onClick={() => {
                    const next = !showTrash;
                    setShowTrash(next);
                    refreshAll(currentFolderId, next, searchQuery);
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5" /> {showTrash ? 'Hide Trash' : 'Trash'}
                </Button>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => handleFilesSelected(e.target.files)}
                />
                <Button size="sm" onClick={() => fileInputRef.current?.click()}>
                  <Upload className="h-3.5 w-3.5" /> Upload Files
                </Button>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <Input
                className="max-w-xs"
                placeholder="New folder name..."
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
              />
              <Button
                variant="secondary"
                size="sm"
                onClick={async () => {
                  if (!newFolderName.trim()) return;
                  try {
                    await api.createFolder(newFolderName.trim(), currentFolderId);
                    setNewFolderName('');
                    notify('Folder created');
                    await refreshAll();
                  } catch (err) {
                    notify(err instanceof Error ? err.message : 'Create folder failed');
                  }
                }}
              >
                <FolderPlus className="h-3.5 w-3.5" /> Create Folder
              </Button>
            </div>

            <Card className="p-0 overflow-hidden">
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  handleFilesSelected(e.dataTransfer.files);
                }}
              >
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-slate-800 bg-slate-900 text-xs text-slate-400">
                    <tr>
                      <th className="px-4 py-3">Name</th>
                      <th className="px-4 py-3">Size</th>
                      <th className="px-4 py-3">Version</th>
                      <th className="px-4 py-3">Status</th>
                      <th className="px-4 py-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {files.map((f) => (
                      <tr key={f.id} className="hover:bg-slate-800/40">
                        <td className="px-4 py-3">
                          <button
                            className="flex items-center gap-2.5 text-left font-medium text-slate-100 hover:text-blue-400"
                            onClick={() => {
                              if (f.fileType === 'folder') {
                                const next = [...breadcrumbs, { id: f.id, name: f.name }];
                                setBreadcrumbs(next);
                                refreshAll(f.id, showTrash, '');
                              } else {
                                openPreview(f);
                              }
                            }}
                          >
                            {f.fileType === 'folder' ? (
                              <Folder className="h-4 w-4 text-amber-400" />
                            ) : (
                              <FileIcon className="h-4 w-4 text-blue-400" />
                            )}
                            {f.name}
                          </button>
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-400">
                          {f.fileType === 'folder' ? '—' : formatBytes(f.sizeBytes)}
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-400">v{f.currentVersion}</td>
                        <td className="px-4 py-3">
                          <Badge color={f.status === 'active' ? 'emerald' : 'rose'}>{f.status}</Badge>
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            {f.fileType === 'file' && f.status === 'active' && (
                              <>
                                <Button size="sm" variant="ghost" title="Preview" onClick={() => openPreview(f)}>
                                  <Eye className="h-3.5 w-3.5" />
                                </Button>
                                <Button size="sm" variant="ghost" title="Download" onClick={() => downloadFile(f)}>
                                  <Download className="h-3.5 w-3.5" />
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  title="Chunk Manifest"
                                  onClick={async () => setManifestModal(await api.getFileMetadata(f.id))}
                                >
                                  <Activity className="h-3.5 w-3.5" />
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  title="Share Link"
                                  onClick={async () => {
                                    const s = await api.createShare(f.id, { expiresInHours: 72 });
                                    notify(`Share token created: ${s.token}`);
                                  }}
                                >
                                  <Link2 className="h-3.5 w-3.5" />
                                </Button>
                              </>
                            )}
                            {f.status === 'deleted' ? (
                              <Button
                                size="sm"
                                variant="secondary"
                                onClick={async () => {
                                  try {
                                    await api.restoreFile(f.id);
                                    notify(`Restored ${f.name}`);
                                    await refreshAll();
                                  } catch (err) {
                                    notify(err instanceof Error ? err.message : 'Restore failed');
                                  }
                                }}
                              >
                                Restore
                              </Button>
                            ) : (
                              <>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  title="Rename"
                                  onClick={async () => {
                                    const nextName = prompt('Rename to:', f.name);
                                    if (!nextName || nextName.trim() === f.name) return;
                                    try {
                                      await api.updateFile(f.id, {
                                        name: nextName.trim(),
                                        expectedEtag: f.etag,
                                      });
                                      notify(`Renamed to ${nextName.trim()}`);
                                      await refreshAll();
                                    } catch (err) {
                                      notify(err instanceof Error ? err.message : 'Rename failed');
                                    }
                                  }}
                                >
                                  Rename
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  title="Delete"
                                  onClick={async () => {
                                    try {
                                      await api.deleteFile(f.id);
                                      notify(`Deleted ${f.name}`);
                                      await refreshAll();
                                    } catch (err) {
                                      notify(err instanceof Error ? err.message : 'Delete failed');
                                    }
                                  }}
                                >
                                  <Trash2 className="h-3.5 w-3.5 text-rose-400" />
                                </Button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                    {files.length === 0 && (
                      <tr>
                        <td colSpan={5} className="px-4 py-10 text-center text-sm text-slate-500">
                          Drop files here or click "Upload Files" to distribute across your R2 buckets.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>
        )}

        {/* UPLOADS */}
        {tab === 'uploads' && (
          <div className="space-y-4">
            <h2 className="text-2xl font-bold text-white">Chunked Direct-to-R2 Uploads</h2>
            {uploads.length === 0 ? (
              <Card className="text-sm text-slate-400">No uploads in this browser session yet.</Card>
            ) : (
              uploads.map((u) => (
                <Card key={u.localId} className="space-y-2">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="font-medium text-white">{u.fileName}</div>
                      <div className="text-xs text-slate-400">
                        {formatBytes(u.uploadedBytes)} / {formatBytes(u.totalBytes)} • Chunks {u.completedChunks}/{u.totalChunks}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge color={u.status === 'completed' ? 'emerald' : u.status === 'failed' ? 'rose' : 'blue'}>
                        {u.status}
                      </Badge>
                      {u.status === 'uploading' && (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            uploadControlRef.current[u.localId].paused = true;
                          }}
                        >
                          <Pause className="h-3.5 w-3.5" />
                        </Button>
                      )}
                      {u.status === 'paused' && (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            uploadControlRef.current[u.localId].paused = false;
                          }}
                        >
                          <Play className="h-3.5 w-3.5" />
                        </Button>
                      )}
                      {(u.status === 'uploading' || u.status === 'paused') && (
                        <Button
                          size="sm"
                          variant="danger"
                          onClick={() => {
                            uploadControlRef.current[u.localId].cancelled = true;
                          }}
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>
                  </div>
                  <ProgressBar value={u.uploadedBytes} max={u.totalBytes || 1} />
                  {u.error && <div className="text-xs text-rose-400">{u.error}</div>}
                </Card>
              ))
            )}
          </div>
        )}

        {/* STORAGE ACCOUNTS */}
        {tab === 'accounts' && (
          <div className="space-y-6">
            <h2 className="text-2xl font-bold text-white">Cloudflare R2 Accounts</h2>
            <Card>
              <h3 className="mb-3 text-sm font-semibold text-white">Connect New R2 Account</h3>
              <form
                className="grid grid-cols-1 gap-3 md:grid-cols-2"
                onSubmit={async (e) => {
                  e.preventDefault();
                  await api.createAccount({
                    name: accName,
                    accountId: accId,
                    endpoint: accEndpoint,
                    accessKeyId: accKey,
                    secretAccessKey: accSecret,
                  });
                  setAccName('');
                  setAccId('');
                  setAccEndpoint('');
                  setAccKey('');
                  setAccSecret('');
                  notify('R2 account encrypted & saved');
                  await refreshAll();
                }}
              >
                <Input placeholder="Label (e.g., R2 Account A)" required value={accName} onChange={(e) => setAccName(e.target.value)} />
                <Input placeholder="Cloudflare Account ID" required value={accId} onChange={(e) => setAccId(e.target.value)} />
                <Input placeholder="S3 Endpoint (https://<id>.r2.cloudflarestorage.com)" required value={accEndpoint} onChange={(e) => setAccEndpoint(e.target.value)} />
                <Input placeholder="Access Key ID" required value={accKey} onChange={(e) => setAccKey(e.target.value)} />
                <Input type="password" placeholder="Secret Access Key (encrypted server-side)" required value={accSecret} onChange={(e) => setAccSecret(e.target.value)} />
                <Button type="submit">Add R2 Account</Button>
              </form>
            </Card>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {accounts.map((a) => (
                <Card key={a.id} className="space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="font-semibold text-white">{a.name}</div>
                    <Badge color={a.status === 'active' ? 'emerald' : 'rose'}>{a.status}</Badge>
                  </div>
                  <div className="text-xs text-slate-400">{a.endpoint}</div>
                  <div className="flex gap-2 pt-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={async () => {
                        try {
                          const r = await api.testAccount(a.id);
                          notify(`Connection OK (${r.buckets.length} buckets)`);
                          await refreshAll();
                        } catch (err) {
                          notify(err instanceof Error ? err.message : 'Test failed');
                        }
                      }}
                    >
                      Test Connection
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={async () => {
                        await api.deleteAccount(a.id);
                        await refreshAll();
                      }}
                    >
                      Disconnect
                    </Button>
                  </div>
                </Card>
              ))}
            </div>
          </div>
        )}

        {/* BUCKETS */}
        {tab === 'buckets' && (
          <div className="space-y-6">
            <h2 className="text-2xl font-bold text-white">Buckets & Custom Capacity Limits</h2>
            <Card>
              <h3 className="mb-3 text-sm font-semibold text-white">Register Bucket (Default 9 GiB)</h3>
              <form
                className="grid grid-cols-1 gap-3 md:grid-cols-4"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const capBytes = BigInt(Math.round(Number(bucketCapGb || '9') * GIB));
                  await api.createBucket({
                    r2AccountId: bucketAccountId,
                    bucketName,
                    capacityBytes: capBytes.toString(),
                    priority: Number(bucketPriority || '100'),
                  });
                  setBucketName('');
                  notify('Bucket registered');
                  await refreshAll();
                }}
              >
                <select
                  className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
                  required
                  value={bucketAccountId}
                  onChange={(e) => setBucketAccountId(e.target.value)}
                >
                  <option value="">Select R2 Account</option>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>{a.name}</option>
                  ))}
                </select>
                <Input placeholder="Bucket name" required value={bucketName} onChange={(e) => setBucketName(e.target.value)} />
                <Input type="number" step="0.1" min="0.01" placeholder="Capacity (GiB)" value={bucketCapGb} onChange={(e) => setBucketCapGb(e.target.value)} />
                <Button type="submit">Register Bucket</Button>
              </form>
            </Card>

            <div className="space-y-3">
              {buckets.map((b) => (
                <Card key={b.id} className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="font-semibold text-white">{b.bucketName}</span>
                      <span className="ml-2 text-xs text-slate-400">Priority {b.priority}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={async () => {
                          const input = prompt('New logical capacity in GiB:', String((Number(b.capacityBytes) / GIB).toFixed(2)));
                          if (!input) return;
                          const bytes = BigInt(Math.round(Number(input) * GIB));
                          await api.updateBucket(b.id, { capacityBytes: bytes.toString() });
                          await refreshAll();
                        }}
                      >
                        Resize Cap
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={async () => {
                          await api.updateBucket(b.id, { enabled: !b.enabled });
                          await refreshAll();
                        }}
                      >
                        {b.enabled ? 'Disable Auto-Alloc' : 'Enable Auto-Alloc'}
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={async () => {
                          const next: BucketStatus = b.status === 'active' ? 'read_only' : 'active';
                          await api.updateBucket(b.id, { status: next });
                          await refreshAll();
                        }}
                      >
                        {b.status === 'active' ? 'Mark Read-Only' : 'Activate'}
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={async () => {
                          await api.migrateBucket(b.id);
                          notify(`Migration queued for ${b.bucketName}`);
                        }}
                      >
                        Migrate Off
                      </Button>
                    </div>
                  </div>
                  <ProgressBar value={Number(b.usedBytes)} max={Number(b.capacityBytes)} />
                  <div className="flex justify-between text-xs text-slate-400">
                    <span>Used: {formatBytes(b.usedBytes)} • Reserved: {formatBytes(b.reservedBytes)}</span>
                    <span>Limit: {formatBytes(b.capacityBytes)} • Available: {formatBytes(b.availableBytes)}</span>
                  </div>
                </Card>
              ))}
            </div>
          </div>
        )}

        {/* DEVICES */}
        {tab === 'devices' && (
          <div className="space-y-4">
            <h2 className="text-2xl font-bold text-white">Connected Devices</h2>
            {devices.map((d) => (
              <Card key={d.id} className="flex items-center justify-between">
                <div>
                  <div className="font-medium text-white">{d.deviceName}</div>
                  <div className="text-xs text-slate-400">Platform: {d.platform} • Last seen: {new Date(d.lastSeen).toLocaleString()}</div>
                </div>
                {d.revokedAt ? (
                  <Badge color="rose">Revoked</Badge>
                ) : (
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={async () => {
                      await api.revokeDevice(d.id);
                      setDevices(await api.listDevices());
                    }}
                  >
                    Revoke Session
                  </Button>
                )}
              </Card>
            ))}
          </div>
        )}

        {/* SHARES */}
        {tab === 'shares' && (
          <div className="space-y-4">
            <h2 className="text-2xl font-bold text-white">Shared Files</h2>
            {shares.map((s) => (
              <Card key={s.id} className="flex items-center justify-between">
                <div>
                  <div className="font-medium text-white">{s.fileName ?? s.fileId}</div>
                  <div className="text-xs text-slate-400">Token: {s.token} • Downloads: {s.downloadCount}</div>
                </div>
                <Button
                  size="sm"
                  variant="danger"
                  onClick={async () => {
                    await api.deleteShare(s.id);
                    setShares(await api.listShares());
                  }}
                >
                  Revoke Link
                </Button>
              </Card>
            ))}
          </div>
        )}

        {/* SETTINGS */}
        {tab === 'settings' && (
          <div className="space-y-4 max-w-xl">
            <h2 className="text-2xl font-bold text-white">Storage Engine Settings</h2>
            <Card className="space-y-4">
              <div>
                <label className="mb-1 block text-xs text-slate-400">Allocation Strategy</label>
                <select
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
                  value={user.allocationPolicy}
                  onChange={async (e) => {
                    const updated = await api.updateSettings({
                      allocationPolicy: e.target.value as AllocationPolicy,
                    });
                    setUser(updated);
                    notify('Allocation policy updated');
                  }}
                >
                  <option value="fill_first">Fill First (Default)</option>
                  <option value="best_fit">Best Fit</option>
                  <option value="round_robin">Round Robin</option>
                  <option value="priority">Priority</option>
                  <option value="balanced">Balanced</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Default Chunk Size (MiB)</label>
                <div className="flex gap-2">
                  <Input
                    type="number"
                    min="1"
                    defaultValue={Math.round(Number(user.defaultChunkSizeBytes) / MIB)}
                    id="chunk-mib-input"
                  />
                  <Button
                    onClick={async () => {
                      const el = document.getElementById('chunk-mib-input') as HTMLInputElement;
                      const mib = Number(el?.value || 256);
                      const updated = await api.updateSettings({
                        defaultChunkSizeBytes: String(BigInt(mib) * BigInt(MIB)),
                      });
                      setUser(updated);
                      notify(`Chunk size set to ${mib} MiB`);
                    }}
                  >
                    Save
                  </Button>
                </div>
              </div>
            </Card>
          </div>
        )}

        {/* SECURITY / AUDIT */}
        {tab === 'security' && (
          <div className="space-y-4">
            <h2 className="text-2xl font-bold text-white">Security Audit Log</h2>
            <Card className="p-0 overflow-hidden">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 bg-slate-900 text-slate-400">
                  <tr>
                    <th className="px-4 py-2.5">Action</th>
                    <th className="px-4 py-2.5">Resource</th>
                    <th className="px-4 py-2.5">Timestamp</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {auditLogs.map((l) => (
                    <tr key={l.id}>
                      <td className="px-4 py-2.5 font-mono text-blue-300">{l.action}</td>
                      <td className="px-4 py-2.5 text-slate-400">{l.resourceType} {l.resourceId}</td>
                      <td className="px-4 py-2.5 text-slate-400">{new Date(l.createdAt).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          </div>
        )}
      </main>

      {/* Chunk Manifest Modal */}
      {manifestModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <Card className="max-h-[80vh] w-full max-w-2xl overflow-y-auto space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-white">Chunk Manifest: {manifestModal.file.name}</h3>
              <Button size="sm" variant="ghost" onClick={() => setManifestModal(null)}>
                <X className="h-4 w-4" />
              </Button>
            </div>
            <div className="text-xs text-slate-400">
              Total Size: {formatBytes(manifestModal.manifest.totalSizeBytes)} • Chunks: {manifestModal.manifest.chunks.length}
            </div>
            <div className="space-y-2">
              {manifestModal.manifest.chunks.map((c) => (
                <div key={c.chunkIndex} className="rounded-lg border border-slate-800 bg-slate-950 p-2.5 text-xs">
                  <div className="flex justify-between font-medium text-slate-200">
                    <span>Chunk #{c.chunkIndex} → Bucket: {c.bucketName}</span>
                    <span>{formatBytes(c.sizeBytes)}</span>
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-slate-500 truncate">{c.objectKey}</div>
                </div>
              ))}
            </div>
          </Card>
        </div>
      )}

      {/* Preview Modal */}
      {previewModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
          <Card className="max-h-[85vh] w-full max-w-3xl overflow-y-auto space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-white">{previewModal.file.name}</h3>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  URL.revokeObjectURL(previewModal.url);
                  setPreviewModal(null);
                }}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
            {previewModal.file.mimeType?.startsWith('image/') ? (
              <img src={previewModal.url} alt={previewModal.file.name} className="max-h-[70vh] mx-auto rounded" />
            ) : previewModal.file.mimeType?.startsWith('video/') ? (
              <video src={previewModal.url} controls className="max-h-[70vh] w-full rounded" />
            ) : (
              <iframe src={previewModal.url} title={previewModal.file.name} className="h-[65vh] w-full rounded bg-white" />
            )}
          </Card>
        </div>
      )}
    </div>
  );
}
