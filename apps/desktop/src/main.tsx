import React, { useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';
import { CloudDiskApiClient } from '@clouddisk/api-client';

interface DriveStatus {
  mounted: boolean;
  mountPoint: string;
  apiUrl: string;
  pid: number | null;
}

function DesktopApp() {
  const [apiUrl, setApiUrl] = useState('http://127.0.0.1:3001/v1');
  const [mountPoint, setMountPoint] = useState('Z:');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [status, setStatus] = useState<DriveStatus | null>(null);
  const [message, setMessage] = useState('');

  async function refreshStatus() {
    try {
      const s = await invoke<DriveStatus>('get_drive_status');
      setStatus(s);
    } catch {
      // Running in browser preview without Tauri runtime
    }
  }

  useEffect(() => {
    refreshStatus();
  }, []);

  async function handleMount() {
    try {
      const client = new CloudDiskApiClient(apiUrl);
      const tokens = await client.login(email, password, 'CloudDisk Windows Desktop', 'windows');
      await invoke('save_credential', { account: email, token: tokens.accessToken });
      const res = await invoke<DriveStatus>('mount_drive', {
        apiUrl,
        mountPoint,
        token: tokens.accessToken,
      });
      setStatus(res);
      setMessage(`Mounted CloudDisk at ${res.mountPoint} (PID ${res.pid})`);
    } catch (e) {
      setMessage(String(e));
    }
  }

  async function handleUnmount() {
    await invoke('unmount_drive');
    await refreshStatus();
    setMessage('Unmounted Z: drive');
  }

  return (
    <div style={{ maxWidth: 640, margin: '40px auto', padding: 24, background: '#0f172a', borderRadius: 12, border: '1px solid #1e293b' }}>
      <h1 style={{ margin: '0 0 8px' }}>CloudDisk Windows Drive</h1>
      <p style={{ margin: '0 0 20px', color: '#94a3b8', fontSize: 14 }}>
        WinFsp Virtual Filesystem Controller • Status: {status?.mounted ? `Mounted (${status.mountPoint})` : 'Unmounted'}
      </p>
      <div style={{ display: 'grid', gap: 12 }}>
        <input placeholder="API URL" value={apiUrl} onChange={(e) => setApiUrl(e.target.value)} style={{ padding: 10, borderRadius: 8, background: '#020617', color: '#fff', border: '1px solid #334155' }} />
        <input placeholder="Mount Point (e.g. Z:)" value={mountPoint} onChange={(e) => setMountPoint(e.target.value)} style={{ padding: 10, borderRadius: 8, background: '#020617', color: '#fff', border: '1px solid #334155' }} />
        <input placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} style={{ padding: 10, borderRadius: 8, background: '#020617', color: '#fff', border: '1px solid #334155' }} />
        <input type="password" placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} style={{ padding: 10, borderRadius: 8, background: '#020617', color: '#fff', border: '1px solid #334155' }} />
        <div style={{ display: 'flex', gap: 10 }}>
          <button onClick={handleMount} style={{ padding: '10px 16px', borderRadius: 8, background: '#2563eb', color: '#fff', border: 'none', cursor: 'pointer' }}>Mount Z: Drive</button>
          <button onClick={handleUnmount} style={{ padding: '10px 16px', borderRadius: 8, background: '#334155', color: '#fff', border: 'none', cursor: 'pointer' }}>Unmount</button>
        </div>
        {message && <div style={{ fontSize: 13, color: '#93c5fd' }}>{message}</div>}
      </div>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(<DesktopApp />);
