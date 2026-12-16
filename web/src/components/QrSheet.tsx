import React, { useEffect, useMemo, useRef, useState } from 'react';
import jsQR from 'jsqr';
import QRCode from 'qrcode';
import { api } from '../api';
import { isNativePlatform } from '../native';
import { useAppStore } from '../store';
import { copyToClipboard, encodeBase64Url, parsePairingPayload } from '../utils';
import { IconCheck, IconClose, IconCopy, IconQr } from './Icons';

type QrTab = 'scan' | 'manual' | 'show';

export const QrSheet: React.FC<{ forceModal?: boolean }> = ({ forceModal = false }) => {
  const { conn, pairInfo, saveConnection, pairDshHost, setOverlay, refreshPairInfo, showToast } = useAppStore();
  const nativeApp = isNativePlatform();
  const isDshPeerUri = (raw: string) => /^dsh-peer:\/\//i.test(raw.trim());

  const canUseCamera =
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function');
  const [tab, setTab] = useState<QrTab>(forceModal && (nativeApp || !canUseCamera) ? 'manual' : 'scan');
  const [serverUrl, setServerUrl] = useState(conn.serverUrl || '');
  const [token, setToken] = useState(conn.token || '');
  const [showToken, setShowToken] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [pendingPeerUri, setPendingPeerUri] = useState<string>(() => {
    try {
      return sessionStorage.getItem('endlink_pending_peer_uri') || '';
    } catch {
      return '';
    }
  });
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState('');

  // Camera scanner state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastScanRef = useRef(0);
  const applyPairRef = useRef<(parsed: { url?: string; token?: string }) => Promise<void>>(async () => {});
  const handleScannedPeerRef = useRef<(rawUri: string) => Promise<void>>(async () => {});
  const [cameraState, setCameraState] = useState<'idle' | 'starting' | 'active' | 'error'>('idle');
  const [cameraError, setCameraError] = useState('');

  // Show-QR canvas
  const qrCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  useEffect(() => {
    if (!pairInfo && conn.token) {
      void refreshPairInfo();
    }
  }, [pairInfo, conn.token, refreshPairInfo]);

  useEffect(() => {
    if (forceModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOverlay(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [forceModal, setOverlay]);

  const stopCamera = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraState('idle');
  };

  // Start / Stop camera when switching to scan tab
  useEffect(() => {
    if (tab !== 'scan') {
      stopCamera();
      return;
    }

    let cancelled = false;
    const startCamera = async () => {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setCameraState('error');
        setCameraError('当前浏览器不支持摄像头扫码（需 HTTPS / Tailscale HTTPS 或切到「手动输入」）');
        return;
      }
      setCameraState('starting');
      setCameraError('');
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 720 }, height: { ideal: 720 } },
          audio: false,
        });
        if (cancelled) {
          for (const t of stream.getTracks()) t.stop();
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (!video) {
          for (const t of stream.getTracks()) t.stop();
          streamRef.current = null;
          if (!cancelled) {
            setCameraState('error');
            setCameraError('无法初始化摄像头预览，请改用「手动输入」');
          }
          return;
        }
        video.srcObject = stream;
        try {
          await video.play();
        } catch (playErr) {
          stopCamera();
          if (!cancelled) {
            setCameraState('error');
            setCameraError(
              playErr instanceof Error
                ? `摄像头预览启动失败：${playErr.message}`
                : '摄像头预览启动失败，请改用「手动输入」',
            );
          }
          return;
        }
        setCameraState('active');

        const tick = (now: number) => {
          if (cancelled || !videoRef.current || !canvasRef.current) return;
          if (now - lastScanRef.current >= 150) {
            lastScanRef.current = now;
            const v = videoRef.current;
            const c = canvasRef.current;
            if (v.readyState === v.HAVE_ENOUGH_DATA && v.videoWidth > 0 && v.videoHeight > 0) {
              const scale = Math.min(1, 480 / Math.max(v.videoWidth, v.videoHeight));
              c.width = Math.round(v.videoWidth * scale);
              c.height = Math.round(v.videoHeight * scale);
              const ctx = c.getContext('2d', { willReadFrequently: true });
              if (ctx) {
                ctx.drawImage(v, 0, 0, c.width, c.height);
                const imgData = ctx.getImageData(0, 0, c.width, c.height);
                const code = jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: 'attemptBoth' });
                if (code?.data) {
                  if (isDshPeerUri(code.data)) {
                    stopCamera();
                    void handleScannedPeerRef.current(code.data.trim());
                    return;
                  }
                  const parsed = parsePairingPayload(code.data);
                  if (parsed && (parsed.token || parsed.url)) {
                    stopCamera();
                    void applyPairRef.current(parsed);
                    return;
                  }
                }
              }
            }
          }
          rafRef.current = requestAnimationFrame(tick);
        };
        rafRef.current = requestAnimationFrame(tick);
      } catch (err) {
        stopCamera();
        if (!cancelled) {
          setCameraState('error');
          setCameraError(
            err instanceof Error
              ? `摄像头未启动：${err.message}`
              : '摄像头访问被拒绝，请改用「手动输入」或通过 HTTPS 访问',
          );
        }
      }
    };

    void startCamera();
    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [tab]);

  const stashPendingPeer = (rawUri: string) => {
    setPendingPeerUri(rawUri);
    try {
      if (rawUri) sessionStorage.setItem('endlink_pending_peer_uri', rawUri);
      else sessionStorage.removeItem('endlink_pending_peer_uri');
    } catch {
      // ignore
    }
  };

  const handleScannedPeer = async (rawUri: string) => {
    const clean = rawUri.trim();
    setConnecting(true);
    setConnectError('');
    try {
      stashPendingPeer(clean);
      if (!forceModal && conn.token) {
        const res = await pairDshHost({ input: clean });
        if (res?.ok) {
          stashPendingPeer('');
          setPasteText('');
          setOverlay(null);
        } else {
          setConnectError(res?.state?.lastError || 'DSH 宿主配对失败，请确认二维码未过期后重试');
          setTab('manual');
        }
        return;
      }

      // Not yet logged into ENDLINK: try one-step Tailscale-authenticated peer pairing + login
      try {
        const res = await api.pairPeerWithAutoAuth({ input: clean });
        if (res?.token) {
          const connected = await saveConnection({ serverUrl: conn.serverUrl || '', token: res.token }, true);
          if (connected) {
            stashPendingPeer('');
            setPasteText('');
            showToast(
              res.ok ? `已直连 ${res.host.name}，正在同步会话` : `已保存宿主 ${res.host.name}，正在连接`,
              res.ok ? 'info' : 'warning',
            );
            setOverlay(null);
            return;
          }
        }
        setConnectError(res?.state?.lastError || res?.error || 'DSH 宿主配对失败，请刷新电脑端二维码后重试');
        setTab('manual');
      } catch (err) {
        const status = (err as { status?: number })?.status;
        if (status === 401) {
          stashPendingPeer(clean);
          setPasteText('');
          setConnectError('');
          setTab('manual');
          showToast('已暂存 DSH 宿主配对码，请先完成 ENDLINK 服务端登录', 'warning');
          return;
        }
        setConnectError(err instanceof Error ? err.message : 'DSH 宿主配对失败，请刷新二维码后重试');
        setTab('manual');
      }
    } finally {
      setConnecting(false);
    }
  };
  handleScannedPeerRef.current = handleScannedPeer;

  const applyParsedPair = async (parsed: { url?: string; token?: string }) => {
    setConnecting(true);
    setConnectError('');
    try {
      const nextUrl = parsed.url !== undefined ? parsed.url : serverUrl;
      const nextToken = parsed.token !== undefined ? parsed.token : token;
      setServerUrl(nextUrl);
      setToken(nextToken);
      const ok = await saveConnection({ serverUrl: nextUrl, token: nextToken }, true);
      if (ok) {
        if (pendingPeerUri) {
          const uri = pendingPeerUri;
          const res = await pairDshHost({ input: uri });
          if (res?.ok) {
            stashPendingPeer('');
            setPasteText('');
            setOverlay(null);
          } else {
            stashPendingPeer(uri);
            setConnectError(
              res?.state?.lastError || 'DSH 宿主配对失败，请确认配对码未过期后重试',
            );
            setTab('manual');
          }
        } else {
          showToast('扫码配对成功，正在同步会话');
          setOverlay(null);
        }
      } else {
        setConnectError('连接验证失败，请确认服务端在线且 Token 正确');
        setTab('manual');
      }
    } finally {
      setConnecting(false);
    }
  };
  applyPairRef.current = applyParsedPair;

  const handleManualConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    const pastedPeerUri = isDshPeerUri(pasteText) ? pasteText.trim() : '';
    if (isDshPeerUri(pasteText)) {
      stashPendingPeer(pastedPeerUri);
      // If the manual form has no ENDLINK credential yet, try the one-step peer auto-auth flow
      if (!token.trim() && !conn.token) {
        await handleScannedPeer(pasteText);
        return;
      }
    }
    setConnecting(true);
    setConnectError('');
    try {
      let nextUrl = serverUrl.trim();
      let nextToken = token.trim();
      if (pasteText.trim() && !pastedPeerUri) {
        const parsed = parsePairingPayload(pasteText);
        if (parsed) {
          if (parsed.url) nextUrl = parsed.url;
          if (parsed.token) nextToken = parsed.token;
        }
      }
      if (!nextToken) nextToken = conn.token;
      if (!nextUrl) nextUrl = conn.serverUrl;
      const ok = await saveConnection({ serverUrl: nextUrl, token: nextToken }, true);
      if (ok) {
        const peerUri = pastedPeerUri || pendingPeerUri;
        if (peerUri) {
          const res = await pairDshHost({ input: peerUri });
          if (res?.ok) {
            stashPendingPeer('');
            setPasteText('');
            setOverlay(null);
          } else {
            stashPendingPeer(peerUri);
            setConnectError(
              res?.state?.lastError || 'DSH 宿主配对失败，请确认配对码未过期后重试',
            );
            setTab('manual');
          }
        } else {
          showToast('服务端连接成功，正在同步会话');
          setOverlay(null);
        }
      } else {
        setConnectError('无法验证连接，请检查服务端地址与 Token 是否正确');
      }
    } finally {
      setConnecting(false);
    }
  };

  // Build pairing URL for "show" tab (displayed base matches encoded QR target)
  const pairingInfo = useMemo(() => {
    const base =
      pairInfo?.tailscaleHttpsUrl ||
      pairInfo?.tailscaleUrls?.[0] ||
      pairInfo?.lanUrls?.[0] ||
      conn.serverUrl ||
      window.location.origin;
    const tok = pairInfo?.token || conn.token;
    if (!tok) return { url: '', base };
    const payload = encodeBase64Url(JSON.stringify({ url: base, token: tok }));
    return { url: `${base.replace(/\/+$/, '')}/#pair=${payload}`, base };
  }, [pairInfo, conn.serverUrl, conn.token]);
  const pairingUrl = pairingInfo.url;

  useEffect(() => {
    if (tab !== 'show' || !pairingUrl || !qrCanvasRef.current) return;
    QRCode.toCanvas(qrCanvasRef.current, pairingUrl, {
      width: 210,
      margin: 2,
      color: { dark: '#07090d', light: '#f4f7fb' },
    }).catch(() => undefined);
  }, [tab, pairingUrl]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={forceModal ? '连接 ENDLINK 服务端' : '战术扫码与配对'}
      className="fixed inset-0 z-50 flex flex-col justify-end"
      style={{ background: 'var(--g-backdrop)', backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)' }}
    >
      {!forceModal && <div onClick={() => setOverlay(null)} className="flex-1 anim-fade" />}
      {forceModal && <div className="flex-1" />}

      <div className="g-sheet g-cyan-beam-top border-t g-rule-2 anim-sheet max-h-[calc(var(--app-height,100dvh)-56px)] flex flex-col safe-bottom safe-x">
        <div className="prts-stripe-cyan shrink-0" />
        <div className="prts-halftone px-4 py-2.5 border-b g-rule flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2 relative z-10">
            <span className="prts-inv">SCAN</span>
            <span className="text-[14px] font-semibold g-ink-1">
              {forceModal ? '连接 ENDLINK 服务端' : '战术扫码与配对'}
            </span>
          </div>
          {!forceModal && (
            <button
              type="button"
              onClick={() => setOverlay(null)}
              aria-label="关闭配对面板"
              className="g-ghost w-8 h-8 flex items-center justify-center relative z-10"
            >
              <IconClose />
            </button>
          )}
        </div>

        {/* Mode Switcher */}
        <div className="px-4 pt-3 shrink-0">
          <div className="grid grid-cols-3 gap-1 p-0.5 r-sm g-card text-[11.5px]">
            {(
              [
                ['scan', '摄像头扫码'],
                ['manual', '手动输入'],
                ['show', '本机配对码'],
              ] as Array<[QrTab, string]>
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => setTab(k)}
                className={`relative h-8 whitespace-nowrap text-center r-xs transition ${
                  tab === k ? 'g-card-2 font-medium g-cyan' : 'g-ink-3'
                }`}
              >
                {lbl}
                {tab === k && <span className="g-tab-glow" />}
              </button>
            ))}
          </div>
        </div>

        <div className="p-4 overflow-y-auto phone-scroll space-y-3">
          {tab === 'scan' && (
            <>
              <div
                className="g-qr-grid r-md relative h-56 border g-rule-2 flex flex-col items-center justify-center overflow-hidden"
                style={{ backgroundColor: 'var(--g-glass-card-2)' }}
              >
                <video
                  ref={videoRef}
                  playsInline
                  muted
                  className={`absolute inset-0 w-full h-full object-cover ${cameraState === 'active' ? 'opacity-85' : 'opacity-0'}`}
                />
                <canvas ref={canvasRef} className="hidden" />

                <span className="prts-cross absolute top-2.5 left-2.5 z-10" />
                <span className="prts-cross absolute top-2.5 right-2.5 z-10" />
                <span className="prts-cross absolute bottom-2.5 left-2.5 z-10" />
                <span className="prts-cross absolute bottom-2.5 right-2.5 z-10" />
                <span className="absolute top-2.5 left-6 text-[9.5px] font-mono tracking-[0.1em] g-cyan opacity-85 z-10">
                  DSH:{pairInfo?.port || 47910}
                </span>

                <div className="w-40 h-40 relative overflow-hidden z-10">
                  <span
                    className="absolute top-0 left-0 w-4 h-4 border-t-[1.5px] border-l-[1.5px]"
                    style={{ borderColor: 'var(--g-cyan-bright)', boxShadow: '-2px -2px 8px var(--g-cyan-glow-soft)' }}
                  />
                  <span
                    className="absolute top-0 right-0 w-4 h-4 border-t-[1.5px] border-r-[1.5px]"
                    style={{ borderColor: 'var(--g-cyan-bright)', boxShadow: '2px -2px 8px var(--g-cyan-glow-soft)' }}
                  />
                  <span
                    className="absolute bottom-0 left-0 w-4 h-4 border-b-[1.5px] border-l-[1.5px]"
                    style={{ borderColor: 'var(--g-cyan-bright)', boxShadow: '-2px 2px 8px var(--g-cyan-glow-soft)' }}
                  />
                  <span
                    className="absolute bottom-0 right-0 w-4 h-4 border-b-[1.5px] border-r-[1.5px]"
                    style={{ borderColor: 'var(--g-cyan-bright)', boxShadow: '2px 2px 8px var(--g-cyan-glow-soft)' }}
                  />
                  <div className="anim-scan absolute top-1 left-1 right-1">
                    <div
                      className="h-6 -mt-6"
                      style={{ background: 'linear-gradient(to bottom, transparent, var(--g-cyan-glow-soft))' }}
                    />
                    <div
                      className="h-[1.5px]"
                      style={{
                        background: 'linear-gradient(90deg, transparent, var(--g-cyan-bright), transparent)',
                        boxShadow: '0 0 12px var(--g-cyan-glow)',
                      }}
                    />
                  </div>
                </div>

                <div className={`text-[11px] mt-2.5 px-3 text-center relative z-10 py-0.5 r-xs ${
                  cameraState === 'active' ? 'text-white bg-black/65' : 'g-ink-1 g-card'
                }`}>
                  {connecting
                    ? '识别成功，正在自动配对并连接...'
                    : cameraState === 'error'
                      ? cameraError
                      : cameraState === 'starting'
                        ? '正在请求后置摄像头权限...'
                        : '支持直接扫描 DSH 远程主机二维码（dsh-peer://）或 ENDLINK 配对码'}
                </div>
              </div>

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setTab('manual')}
                  className="g-cta flex-1 h-9 text-[12px] font-medium"
                >
                  改为手动输入 Token / 链接
                </button>
              </div>
            </>
          )}

          {tab === 'manual' && (
            <form onSubmit={handleManualConnect} className="space-y-2.5 pb-10">
              <div>
                <label className="block text-[11px] font-mono g-ink-3 mb-1">一键粘贴配对链接 (可选)</label>
                <input
                  value={pasteText}
                  onChange={(e) => {
                    const v = e.target.value;
                    setPasteText(v);
                    if (isDshPeerUri(v)) {
                      void handleScannedPeer(v);
                      return;
                    }
                    const parsed = parsePairingPayload(v);
                    if (parsed) {
                      if (parsed.url) setServerUrl(parsed.url);
                      if (parsed.token) setToken(parsed.token);
                    }
                  }}
                  placeholder="https://xxx.ts.net:8443/#pair=... 或 dsh-peer://..."
                  className="w-full px-2.5 py-2 r-sm g-card text-[12px] font-mono g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
                />
              </div>

              {pendingPeerUri && (
                <div
                  className="px-2.5 py-2 r-sm text-[11px] font-mono border space-y-1"
                  style={{
                    color: 'var(--g-cyan)',
                    borderColor: 'var(--g-cyan-ring)',
                    background: 'var(--g-cyan-soft)',
                  }}
                >
                  <div>检测到 DSH 宿主配对码（dsh-peer://），已为你暂存！</div>
                  <div className="g-ink-2">
                    请先扫描 ENDLINK 服务端二维码（在服务端运行 <code>node scripts/show-qr.mjs</code>）或填入 Bearer Token 完成登录，登录成功后将自动接入该 DSH 宿主。
                  </div>
                </div>
              )}

              <div>
                <label className="block text-[11px] font-mono g-ink-3 mb-1">
                  {nativeApp ? '服务端地址 (支持 Tailscale HTTPS / 局域网 HTTP)' : '服务端地址 (留空使用当前域名)'}
                </label>
                <input
                  value={serverUrl}
                  onChange={(e) => setServerUrl(e.target.value)}
                  placeholder="https://<host>.ts.net:8443"
                  required={nativeApp && !pasteText.trim()}
                  className="w-full px-2.5 py-2 r-sm g-card text-[12px] font-mono g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
                />
              </div>

              <div>
                <label className="block text-[11px] font-mono g-ink-3 mb-1">Bearer Token</label>
                <div className="relative">
                  <input
                    type={showToken ? 'text' : 'password'}
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                    placeholder="粘贴 ~/.dsh-mobile/auth.json 中的 token"
                    autoComplete="off"
                    required={!isDshPeerUri(pasteText)}
                    className="w-full pl-2.5 pr-10 py-2 r-sm g-card text-[12px] font-mono g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowToken((v) => !v)}
                    aria-label={showToken ? '隐藏 Bearer Token' : '显示 Bearer Token'}
                    title={showToken ? '隐藏 Token' : '显示 Token'}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 w-7 h-7 flex items-center justify-center g-ink-3 hover:g-cyan"
                  >
                    {showToken ? (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" className="w-4 h-4" aria-hidden="true">
                        <path d="M3 3l18 18" strokeLinecap="round" />
                        <path d="M10.6 6.3A10.7 10.7 0 0 1 12 6.2c5 0 8.5 4.1 9.5 5.8-.4.7-1.2 1.8-2.4 2.8M6.3 7.8C4.5 9 3.3 10.6 2.5 12c1 1.7 4.5 5.8 9.5 5.8 1.2 0 2.3-.2 3.3-.6" strokeLinecap="round" />
                        <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" strokeLinecap="round" />
                      </svg>
                    ) : (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" className="w-4 h-4" aria-hidden="true">
                        <path d="M2.5 12c1-1.7 4.5-5.8 9.5-5.8s8.5 4.1 9.5 5.8c-1 1.7-4.5 5.8-9.5 5.8S3.5 13.7 2.5 12Z" strokeLinecap="round" strokeLinejoin="round" />
                        <circle cx="12" cy="12" r="3" />
                      </svg>
                    )}
                  </button>
                </div>
              </div>

              {connectError && (
                <div className="px-2.5 py-2 r-sm text-[11.5px] font-mono border" style={{ color: 'var(--g-red)', borderColor: 'var(--g-red)', background: 'var(--g-red-soft)' }}>
                  {connectError}
                </div>
              )}

              <button
                type="submit"
                disabled={connecting}
                className="g-cta w-full h-10 text-[12.5px] font-medium mt-1"
              >
                {connecting ? '连接验证中...' : '保存并连接'}
              </button>
            </form>
          )}

          {tab === 'show' && (
            <div className="flex flex-col items-center space-y-3 py-1">
              {pairingUrl ? (
                <>
                  <div className="p-2.5 r-sm bg-[#f4f7fb] border g-rule-2 shadow-lg">
                    <canvas ref={qrCanvasRef} className="block" />
                  </div>
                  <div className="text-center space-y-1 w-full">
                    <div className="text-[11.5px] g-ink-2">用另一台手机相机扫描即可自动配对登录</div>
                    <div className="text-[10.5px] font-mono g-ink-3 truncate px-2">
                      {pairingInfo.base}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      const ok = await copyToClipboard(pairingUrl);
                      if (ok) {
                        setCopiedUrl(true);
                        showToast('已复制配对链接');
                        window.setTimeout(() => setCopiedUrl(false), 1500);
                      }
                    }}
                    className="g-cta w-full h-9 text-[12px] font-medium flex items-center justify-center gap-1.5"
                  >
                    {copiedUrl ? <IconCheck /> : <IconCopy />}
                    <span>{copiedUrl ? '已复制配对链接' : '复制完整配对链接'}</span>
                  </button>
                </>
              ) : (
                <div className="py-8 text-center space-y-2">
                  <IconQr className="w-8 h-8 g-ink-4 mx-auto" />
                  <div className="text-[12px] g-ink-3">请先完成服务端连接后查看本机配对二维码</div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
