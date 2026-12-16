import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useAppStore } from '../store';
import type { HostConfig, HostKind, SshConfigHostEntry } from '../types';
import { ResponsiveSheet } from './ui/ResponsiveSheet';
import {
  IconClose,
  IconEdit,
  IconPlus,
  IconQr,
  IconRestart,
  IconTrash,
} from './Icons';

const HOST_KIND_LABELS: Record<HostKind, string> = {
  local: '本机 DSH',
  'dsh-direct': 'DSH 直连',
  'dsh-relay': 'DSH Relay',
  'dsh-peer': 'DSH Peer',
  'ssh-tunnel': 'SSH 隧道',
  ssh: 'SSH 宿主',
};

const PLATFORM_LABELS: Record<string, string> = {
  darwin: 'macOS',
  linux: 'Linux',
};

const DSH_AUTH_STATE_LABELS: Record<string, string> = {
  ready: '已就绪',
  token_required: '需要 Token',
  cookie_expired: 'Cookie 已过期',
  relay_unpaired: 'Relay 未配对',
  auth_required: '需要认证',
  offline: '离线',
  unknown: '未知',
  error: '异常',
};

export const HostsSheet: React.FC = () => {
  const {
    hosts,
    hostStates,
    sessions,
    setOverlay,
    setRestartHostId,
    probeHosts,
    addHost,
    updateHost,
    deleteHost,
    pairDshHost,
    showToast,
  } = useAppStore();

  const [formOpen, setFormOpen] = useState(false);
  const [editingHost, setEditingHost] = useState<HostConfig | null>(null);
  const autoProbedRef = useRef(false);

  // Quick DSH pairing bar
  const [pairInput, setPairInput] = useState('');
  const [pairName, setPairName] = useState('');
  const [pairing, setPairing] = useState(false);
  const [pairError, setPairError] = useState('');

  // Host Form Fields
  const [name, setName] = useState('');
  const [kind, setKind] = useState<HostKind>('dsh-direct');
  const [platform, setPlatform] = useState<'linux' | 'darwin'>('linux');
  const [dshUrl, setDshUrl] = useState('');
  const [authMode, setAuthMode] = useState<NonNullable<HostConfig['authMode']>>('direct');
  const [launchToken, setLaunchToken] = useState('');
  const [relayToken, setRelayToken] = useState('');
  const [sshHost, setSshHost] = useState('');
  const [fallbackSshHost, setFallbackSshHost] = useState('');
  const [sshUser, setSshUser] = useState('');
  const [sshPort, setSshPort] = useState('');
  const [sshIdentityFile, setSshIdentityFile] = useState('');
  const [peerHostId, setPeerHostId] = useState('');
  const [spkiPin, setSpkiPin] = useState('');
  const [remoteHome, setRemoteHome] = useState('');
  const [workspaces, setWorkspaces] = useState<string[]>([]);
  const [workspaceInput, setWorkspaceInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [sshConfigHosts, setSshConfigHosts] = useState<SshConfigHostEntry[]>([]);

  useEffect(() => {
    if (!autoProbedRef.current) {
      autoProbedRef.current = true;
      void probeHosts();
    }
  }, [probeHosts]);

  useEffect(() => {
    void api
      .listSshConfigHosts()
      .then(setSshConfigHosts)
      .catch(() => undefined);
  }, [hosts]);

  const handleQuickPair = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pairInput.trim()) return;
    setPairing(true);
    setPairError('');
    try {
      const res = await pairDshHost({
        input: pairInput.trim(),
        ...(pairName.trim() ? { name: pairName.trim() } : {}),
      });
      if (res?.ok) {
        setPairInput('');
        setPairName('');
      } else {
        setPairError(
          res?.state?.lastError || '配对失败，请检查链接是否过期或目标 DSH 宿主是否在线',
        );
      }
    } catch (err) {
      setPairError(err instanceof Error ? err.message : '配对失败，请检查链接与服务端状态');
    } finally {
      setPairing(false);
    }
  };

  const openCreateForm = () => {
    setEditingHost(null);
    setKind('dsh-direct');
    setName('');
    setPlatform('linux');
    setDshUrl('');
    setAuthMode('direct');
    setLaunchToken('');
    setRelayToken('');
    setSshHost('');
    setFallbackSshHost('');
    setSshUser('');
    setSshPort('');
    setSshIdentityFile('');
    setPeerHostId('');
    setSpkiPin('');
    setRemoteHome('');
    setWorkspaces([]);
    setWorkspaceInput('');
    setFormError('');
    setFormOpen(true);
  };

  const openEditHostForm = (h: HostConfig) => {
    setEditingHost(h);
    setKind(h.kind);
    setName(h.name);
    setPlatform(h.platform);
    setDshUrl(h.dshUrl || '');
    setAuthMode(h.authMode || 'direct');
    setLaunchToken(h.launchToken || '');
    setRelayToken(h.relayToken || '');
    setSshHost(h.sshHost || '');
    setFallbackSshHost(h.fallbackSshHost || '');
    setSshUser(h.sshUser || '');
    setSshPort(h.sshPort ? String(h.sshPort) : '');
    setSshIdentityFile(h.sshIdentityFile || '');
    setPeerHostId(h.peerHostId || '');
    setSpkiPin(h.spkiPin || '');
    setRemoteHome(h.remoteHome || '');
    setWorkspaces(h.defaultWorkspaces || []);
    setWorkspaceInput('');
    setFormError('');
    setFormOpen(true);
  };

  const applySshConfigEntry = (entry: SshConfigHostEntry) => {
    setName((curr) => curr || entry.alias);
    setSshHost(entry.alias);
    // Clear stale SSH fields when switching to a new ~/.ssh/config entry
    setSshUser(entry.user || '');
    setSshPort(entry.port ? String(entry.port) : '');
    setSshIdentityFile(entry.identityFile || '');
    setFallbackSshHost('');
  };

  const addWorkspaceChip = () => {
    const trimmed = workspaceInput.trim();
    if (!trimmed) return;
    if (!workspaces.includes(trimmed)) {
      setWorkspaces((prev) => [...prev, trimmed]);
    }
    setWorkspaceInput('');
  };

  const handleSaveHost = async (e: React.FormEvent) => {
    e.preventDefault();
    const portRaw = sshPort.trim();
    const portNum = portRaw ? Number.parseInt(portRaw, 10) : undefined;
    let validationError = '';
    if (!name.trim()) {
      validationError = '请输入宿主显示名称';
    } else if (
      (kind === 'dsh-direct' || kind === 'dsh-relay' || kind === 'dsh-peer' || kind === 'ssh-tunnel') &&
      !dshUrl.trim()
    ) {
      validationError = '该宿主类型需要填写 DSH Base URL';
    } else if (dshUrl.trim() && !/^https?:\/\//i.test(dshUrl.trim())) {
      validationError = 'DSH Base URL 需以 http:// 或 https:// 开头';
    } else if ((kind === 'ssh' || kind === 'ssh-tunnel') && !sshHost.trim()) {
      validationError = 'SSH 宿主需要填写 SSH 主机别名或 user@host';
    } else if (portRaw && (portNum === undefined || Number.isNaN(portNum) || portNum < 1 || portNum > 65535)) {
      validationError = 'SSH 端口需为 1–65535 之间的整数';
    }
    if (validationError) {
      setFormError(validationError);
      return;
    }
    setFormError('');
    const pendingWs = workspaceInput.trim();
    const finalWorkspaces =
      pendingWs && !workspaces.includes(pendingWs) ? [...workspaces, pendingWs] : workspaces;

    const patch: Partial<HostConfig> & { name: string } = {
      name: name.trim(),
      kind,
      platform,
      defaultWorkspaces: finalWorkspaces,
      dshUrl: dshUrl.trim() || undefined,
      authMode,
      launchToken: launchToken.trim() || undefined,
      relayToken: relayToken.trim() || undefined,
      sshHost: sshHost.trim() || undefined,
      fallbackSshHost: fallbackSshHost.trim() || undefined,
      sshUser: sshUser.trim() || undefined,
      sshPort: portNum && !Number.isNaN(portNum) ? portNum : undefined,
      sshIdentityFile: sshIdentityFile.trim() || undefined,
      peerHostId: peerHostId.trim() || undefined,
      spkiPin: spkiPin.trim() || undefined,
      remoteHome: remoteHome.trim() || undefined,
    };

    setSaving(true);
    try {
      const ok = editingHost ? await updateHost(editingHost.id, patch) : await addHost(patch);
      if (ok) {
        setFormOpen(false);
        setEditingHost(null);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <ResponsiveSheet
      open
      onClose={() => setOverlay(null)}
      detent="tall"
      desktopVariant="modal"
      maxWidthClass="lg:max-w-[760px]"
      stripe="band"
      ariaLabel="DSH 宿主与远程节点管理"
    >
      <div className="prts-halftone px-4 py-2.5 border-b g-rule flex items-center justify-between shrink-0">
        <div className="relative z-10">
          <div className="flex items-center gap-2">
            <span className="prts-inv">DSH NODES</span>
            <span className="text-[14px] font-semibold tracking-[-0.01em] g-ink-1">
              DSH 宿主与多端节点管理
            </span>
          </div>
          <div className="text-[11px] g-ink-3 mt-0.5 font-mono">
            本机直连 · dsh-peer:// 配对 · Relay 中继 · SSH 隧道
          </div>
        </div>
        <div className="flex items-center gap-1 relative z-10">
          <button
            type="button"
            onClick={() => void probeHosts().then(() => showToast('已刷新全部宿主连通性'))}
            className="g-ghost px-2 h-8 text-[11px] font-mono g-cyan"
          >
            探测
          </button>
          <button
            type="button"
            onClick={() => setOverlay(null)}
            aria-label="关闭主机管理"
            className="g-ghost w-8 h-8 flex items-center justify-center"
          >
            <IconClose />
          </button>
        </div>
      </div>

      {/* Quick DSH Pairing Bar */}
      <form onSubmit={(e) => void handleQuickPair(e)} className="px-4 py-2.5 border-b g-rule g-card-2 space-y-2 shrink-0">
        <div className="text-[10.5px] font-mono g-cyan">
          一键接入 DSH 宿主（粘贴 Launch URL、dsh-peer:// 配对链接或 Relay URL）
        </div>
        <div className="flex flex-wrap gap-1.5">
          <input
            value={pairInput}
            onChange={(e) => setPairInput(e.target.value)}
            placeholder="http://127.0.0.1:3080/?token=... 或 dsh-peer://... (配对入口 :58942)"
            className="flex-1 min-w-[200px] px-2.5 py-1.5 r-sm g-card text-[11.5px] font-mono g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
          />
          <input
            value={pairName}
            onChange={(e) => setPairName(e.target.value)}
            placeholder="别名 (可选)"
            className="w-28 px-2 py-1.5 r-sm g-card text-[11.5px] g-ink-1 outline-none"
          />
          <button
            type="submit"
            disabled={pairing || !pairInput.trim()}
            className="g-cta px-3 h-8 text-[11.5px] font-medium shrink-0"
          >
            {pairing ? '配对中...' : '立即接入'}
          </button>
          <button
            type="button"
            onClick={() => setOverlay('qr')}
            className="g-ghost border g-rule px-2.5 h-8 text-[11.5px] font-medium g-cyan shrink-0"
          >
            扫码接入
          </button>
        </div>
        {pairError && (
          <div className="text-[10.5px] font-mono text-rose-400 break-words">{pairError}</div>
        )}
      </form>

      <div className="overflow-y-auto phone-scroll divide-y divide-[var(--g-rule)]">
        {hosts.map((h) => {
          const st = hostStates[h.id];
          const online = st?.reachability === 'online';
          const hostSessionCount = sessions.filter((s) => s.hostId === h.id && !s.archived).length;

          return (
            <div key={h.id} className="px-4 py-2.5 space-y-1.5">
              <div className="flex items-center gap-3">
                <span
                  className="w-1.5 h-1.5 rotate-45 shrink-0"
                  style={{
                    background: online
                      ? 'var(--g-online)'
                      : st?.reachability === 'offline'
                        ? 'var(--g-red)'
                        : 'var(--g-ink-4)',
                    boxShadow: online ? '0 0 7px var(--g-online-glow)' : 'none',
                  }}
                />
                <div className="flex-1 min-w-0">
                  <div className="text-[13px] font-medium g-ink-1 flex items-center gap-2 flex-wrap">
                    <span className="truncate">{h.name}</span>
                    <span className="prts-native-tag">{HOST_KIND_LABELS[h.kind] || h.kind}</span>
                    {st?.muxConnected && <span className="prts-native-tag">MUX LIVE</span>}
                    {st?.latencyMs !== null && st?.latencyMs !== undefined && (
                      <span className="text-[11px] font-mono tabular-nums g-ink-3">{st.latencyMs}ms</span>
                    )}
                    <span className="text-[10px] font-mono g-ink-4 tabular-nums">{hostSessionCount} 会话</span>
                  </div>
                  <div className="text-[11px] font-mono g-ink-3 truncate">
                    {h.dshUrl || h.sshHost || '本地自动发现'} · {PLATFORM_LABELS[h.platform] || h.platform}
                    {st?.harnessVersion ? ` · DSH ${st.harnessVersion}` : ''}
                    {st?.dshAuthState && st.dshAuthState !== 'ready'
                      ? ` · 认证:${DSH_AUTH_STATE_LABELS[st.dshAuthState] || st.dshAuthState}`
                      : ''}
                    {st && !st.muxConnected ? ' · MUX 未连接' : ''}
                  </div>
                  {st?.lastError && (
                    <div className="text-[10.5px] font-mono text-rose-400 truncate mt-0.5">{st.lastError}</div>
                  )}
                  {h.defaultWorkspaces.length > 0 && (
                    <div className="flex flex-wrap gap-1 mt-1">
                      {h.defaultWorkspaces.map((ws) => (
                        <span
                          key={ws}
                          className="px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)] text-[9.5px] font-mono g-ink-2 truncate max-w-[210px]"
                        >
                          {ws}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    aria-label={`编辑主机 ${h.name}`}
                    onClick={() => openEditHostForm(h)}
                    className="g-ghost w-7 h-7 flex items-center justify-center g-ink-2"
                    title="编辑宿主配置"
                  >
                    <IconEdit />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRestartHostId(h.id);
                      setOverlay('restart');
                    }}
                    className="g-ghost px-2 h-7 flex items-center gap-1 text-[11.5px] g-ink-2"
                  >
                    <IconRestart />
                    <span>重连</span>
                  </button>
                  {confirmDeleteId === h.id ? (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmDeleteId(null);
                          void deleteHost(h.id);
                        }}
                        className="px-2 h-7 r-xs text-[11px] font-mono text-white"
                        style={{ background: 'var(--g-red)' }}
                      >
                        确认移除
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="g-ghost px-1.5 h-7 text-[11px]"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(h.id)}
                      title="移除宿主"
                      aria-label={`移除宿主 ${h.name}`}
                      className="g-ghost w-8 h-8 flex items-center justify-center"
                      style={{ color: 'var(--g-red)' }}
                    >
                      <IconTrash />
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}

        {formOpen && (
          <form onSubmit={(e) => void handleSaveHost(e)} className="p-4 space-y-2.5 g-card-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-mono g-cyan">
                {editingHost ? `编辑宿主 · ${editingHost.name}` : '手动添加 DSH / SSH 宿主'}
              </span>
              {sshConfigHosts.length > 0 && (
                <select
                  aria-label="从 ~/.ssh/config 导入主机"
                  defaultValue=""
                  onChange={(e) => {
                    const found = sshConfigHosts.find((x) => x.alias === e.target.value);
                    if (found) applySshConfigEntry(found);
                  }}
                  className="h-6 px-1.5 rounded g-card border g-rule text-[10.5px] font-mono g-cyan max-w-[190px]"
                >
                  <option value="">从 ~/.ssh/config 导入...</option>
                  {sshConfigHosts.map((entry) => (
                    <option key={entry.alias} value={entry.alias}>
                      {entry.alias} {entry.hostname ? `(${entry.hostname})` : ''}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="grid grid-cols-3 gap-2">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="显示名称 (如 Mac / Linux)"
                required
                className="px-2.5 py-1.5 r-sm g-card text-[12px] g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
              />
              <select
                value={kind}
                onChange={(e) => setKind(e.target.value as HostKind)}
                className="px-2.5 py-1.5 r-sm g-card text-[12px] g-ink-1 outline-none"
              >
                <option value="dsh-direct">DSH 直连 (HTTP/WS)</option>
                <option value="dsh-relay">DSH Relay 中继</option>
                <option value="dsh-peer">DSH Peer</option>
                <option value="ssh-tunnel">SSH 隧道 + DSH</option>
                <option value="ssh">仅 SSH 工作区</option>
                {editingHost?.kind === 'local' && <option value="local">本机 DSH</option>}
              </select>
              <select
                value={platform}
                onChange={(e) => setPlatform(e.target.value as 'linux' | 'darwin')}
                className="px-2.5 py-1.5 r-sm g-card text-[12px] g-ink-1 outline-none"
              >
                <option value="linux">Linux</option>
                <option value="darwin">macOS</option>
              </select>
            </div>

            <input
              value={dshUrl}
              onChange={(e) => setDshUrl(e.target.value)}
              placeholder="DSH Base URL (如 http://127.0.0.1:3080 或 https://<host>.ts.net:58942)"
              className="w-full px-2.5 py-1.5 r-sm g-card text-[12px] font-mono g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
            />

            <div className="grid grid-cols-2 gap-2">
              <select
                value={authMode}
                onChange={(e) => setAuthMode(e.target.value as NonNullable<HostConfig['authMode']>)}
                className="px-2.5 py-1.5 r-sm g-card text-[11.5px] font-mono g-ink-1 outline-none"
              >
                <option value="direct">直连 (Launch Token 换 Cookie)</option>
                <option value="relay">Relay 中继 (Relay Token)</option>
                <option value="peer">DSH Peer 配对</option>
                <option value="ssh-tunnel">SSH 隧道直连</option>
              </select>
              <input
                type="password"
                value={authMode === 'relay' ? relayToken : launchToken}
                onChange={(e) =>
                  authMode === 'relay' ? setRelayToken(e.target.value) : setLaunchToken(e.target.value)
                }
                placeholder={authMode === 'relay' ? 'Relay Token (可选)' : 'DSH Launch Token (可选)'}
                className="px-2.5 py-1.5 r-sm g-card text-[11.5px] font-mono g-ink-1 outline-none"
              />
            </div>

            {(kind === 'dsh-peer' || kind === 'dsh-relay') && (
              <div className="grid grid-cols-2 gap-2">
                <input
                  value={peerHostId}
                  onChange={(e) => setPeerHostId(e.target.value)}
                  placeholder="Peer Host ID (DSH PeerMesh, 可选)"
                  className="px-2.5 py-1.5 r-sm g-card text-[11.5px] font-mono g-ink-1 outline-none"
                />
                <input
                  value={spkiPin}
                  onChange={(e) => setSpkiPin(e.target.value)}
                  placeholder="SPKI SHA-256 Pin (Relay, 可选)"
                  className="px-2.5 py-1.5 r-sm g-card text-[11.5px] font-mono g-ink-1 outline-none"
                />
              </div>
            )}

            {(kind === 'ssh' || kind === 'ssh-tunnel' || sshHost) && (
              <>
                <input
                  value={sshHost}
                  onChange={(e) => setSshHost(e.target.value)}
                  placeholder="SSH 主机别名或 user@host (用于文件/Git/终端辅助)"
                  className="w-full px-2.5 py-1.5 r-sm g-card text-[12px] font-mono g-ink-1 outline-none"
                />
                <div className="grid grid-cols-3 gap-2">
                  <input
                    value={fallbackSshHost}
                    onChange={(e) => setFallbackSshHost(e.target.value)}
                    placeholder="备用 SSH 主机 (可选)"
                    className="px-2 py-1.5 r-sm g-card text-[11.5px] font-mono g-ink-1 outline-none"
                  />
                  <input
                    value={sshUser}
                    onChange={(e) => setSshUser(e.target.value)}
                    placeholder="SSH User"
                    className="px-2 py-1.5 r-sm g-card text-[11.5px] font-mono g-ink-1 outline-none"
                  />
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={sshPort}
                    onChange={(e) => setSshPort(e.target.value)}
                    placeholder="Port (22)"
                    className="px-2 py-1.5 r-sm g-card text-[11.5px] font-mono g-ink-1 outline-none"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    value={sshIdentityFile}
                    onChange={(e) => setSshIdentityFile(e.target.value)}
                    placeholder="SSH Identity File (如 ~/.ssh/id_ed25519, 可选)"
                    className="px-2 py-1.5 r-sm g-card text-[11.5px] font-mono g-ink-1 outline-none"
                  />
                  <input
                    value={remoteHome}
                    onChange={(e) => setRemoteHome(e.target.value)}
                    placeholder="远端 Home 目录 (如 /home/user, 可选)"
                    className="px-2 py-1.5 r-sm g-card text-[11.5px] font-mono g-ink-1 outline-none"
                  />
                </div>
              </>
            )}

            <div className="space-y-1.5">
              <div className="text-[10.5px] font-mono g-ink-3">默认工作区目录列表 (defaultWorkspaces):</div>
              {workspaces.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {workspaces.map((ws) => (
                    <span
                      key={ws}
                      className="px-2 py-0.5 rounded g-card border g-rule text-[11px] font-mono g-ink-1 flex items-center gap-1"
                    >
                      <span>{ws}</span>
                      <button
                        type="button"
                        onClick={() => setWorkspaces((prev) => prev.filter((x) => x !== ws))}
                        className="g-ink-3 hover:text-rose-400"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div className="flex items-center gap-1.5">
                <input
                  value={workspaceInput}
                  onChange={(e) => setWorkspaceInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addWorkspaceChip();
                    }
                  }}
                  placeholder="输入目录路径后按 Enter 或点击 + 添加"
                  className="flex-1 px-2.5 py-1.5 r-sm g-card text-[12px] font-mono g-ink-1 outline-none"
                />
                <button
                  type="button"
                  onClick={addWorkspaceChip}
                  className="g-card px-2.5 h-8 r-sm text-[11.5px] font-mono g-cyan"
                >
                  + 添加
                </button>
              </div>
            </div>

            {formError && (
              <div className="px-2.5 py-1.5 r-sm text-[11px] font-mono text-rose-400 border border-[var(--g-red)] bg-[var(--g-red-soft)]">
                {formError}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  setFormOpen(false);
                  setEditingHost(null);
                }}
                className="g-ghost h-8 px-3 text-[12px]"
              >
                取消
              </button>
              <button type="submit" disabled={saving} className="g-cta h-8 px-3.5 text-[12px] font-medium">
                {saving ? '保存中...' : '保存宿主'}
              </button>
            </div>
          </form>
        )}
      </div>

      <div className="p-3.5 border-t g-rule flex gap-2 shrink-0">
        <button
          type="button"
          onClick={() => (formOpen && !editingHost ? setFormOpen(false) : openCreateForm())}
          className="g-card g-press h-9 px-3 text-[12px] font-medium g-ink-1 flex items-center justify-center gap-1.5 shrink-0"
        >
          <IconPlus />
          <span>手动添加</span>
        </button>
        <button
          type="button"
          onClick={() => setOverlay('qr')}
          className="g-cta flex-1 h-9 text-[12.5px] font-medium flex items-center justify-center gap-2"
        >
          <IconQr />
          <span>扫码配对 / 切换服务端</span>
        </button>
      </div>
    </ResponsiveSheet>
  );
};

export const RestartConfirmDialog: React.FC = () => {
  const { hosts, screen, restartHostId, setRestartHostId, setOverlay, restartHostAcp } = useAppStore();
  const [busy, setBusy] = useState(false);
  const host = hosts.find((h) => h.id === restartHostId);

  const dismiss = () => {
    setRestartHostId(null);
    setOverlay(screen === 'settings' ? null : 'hosts');
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setRestartHostId(null);
        setOverlay(screen === 'settings' ? null : 'hosts');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [screen, setOverlay, setRestartHostId]);

  const handleConfirm = async () => {
    if (!host) return;
    setBusy(true);
    try {
      await restartHostAcp(host.id);
      dismiss();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      onClick={dismiss}
      className="fixed inset-0 z-50 flex items-center justify-center p-5 anim-fade"
      style={{ background: 'var(--g-backdrop)', backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)' }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="重连 DSH 宿主确认"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm g-sheet r-md border g-rule-2 overflow-hidden anim-sheet"
      >
        <div className="prts-stripe-band" />
        <div className="p-4 space-y-3">
          <div className="flex items-center gap-2">
            <span className="prts-warn-tag">RECONNECT</span>
            <span className="text-[14px] font-semibold g-ink-1">重连 {host?.name || 'DSH 宿主'}？</span>
          </div>
          <div className="text-[12.5px] g-ink-2 leading-relaxed">
            将刷新认证会话并重建与该 DSH 宿主的 <code className="font-mono">/api/mux</code> 实时通道，不会中断正在执行的远端任务。
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={dismiss} className="g-ghost h-8 px-3 text-[12px]">
              取消
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleConfirm()}
              className="g-cta h-8 px-3.5 text-[12px] font-medium"
            >
              {busy ? '重连中...' : '确认重连'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
