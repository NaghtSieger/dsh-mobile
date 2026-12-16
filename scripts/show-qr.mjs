#!/usr/bin/env node
/**
 * DSH Mobile — Terminal QR Pairing Generator (Zero-dependency ISO/IEC 18004 QR Encoder)
 *
 * Reads ~/.dsh-mobile/auth.json (token) and detects Tailscale HTTPS / Tailscale IP / LAN IP,
 * then prints a scannable Unicode half-block QR code pointing to:
 *   https://<host>/#pair=<base64url(JSON.stringify({ url, token }))>
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

// ---------------------------------------------------------------------------
// ISO/IEC 18004 QR Code Encoder (Byte Mode, ECC Level L, Versions 1..15)
// ---------------------------------------------------------------------------

const QR_VERSIONS_L = [
  null,
  { v: 1, total: 26, ec: 7, g1: [1, 19], g2: [0, 0], align: [] },
  { v: 2, total: 44, ec: 10, g1: [1, 34], g2: [0, 0], align: [6, 18] },
  { v: 3, total: 70, ec: 15, g1: [1, 55], g2: [0, 0], align: [6, 22] },
  { v: 4, total: 100, ec: 20, g1: [1, 80], g2: [0, 0], align: [6, 26] },
  { v: 5, total: 134, ec: 26, g1: [1, 108], g2: [0, 0], align: [6, 30] },
  { v: 6, total: 172, ec: 18, g1: [2, 68], g2: [0, 0], align: [6, 34] },
  { v: 7, total: 196, ec: 20, g1: [2, 78], g2: [0, 0], align: [6, 22, 38] },
  { v: 8, total: 242, ec: 24, g1: [2, 97], g2: [0, 0], align: [6, 24, 42] },
  { v: 9, total: 292, ec: 30, g1: [2, 116], g2: [0, 0], align: [6, 26, 46] },
  { v: 10, total: 346, ec: 18, g1: [2, 68], g2: [2, 69], align: [6, 28, 50] },
  { v: 11, total: 404, ec: 20, g1: [4, 81], g2: [0, 0], align: [6, 30, 54] },
  { v: 12, total: 466, ec: 24, g1: [2, 92], g2: [2, 93], align: [6, 32, 58] },
  { v: 13, total: 532, ec: 26, g1: [4, 107], g2: [0, 0], align: [6, 34, 62] },
  { v: 14, total: 581, ec: 30, g1: [3, 115], g2: [1, 116], align: [6, 26, 46, 66] },
  { v: 15, total: 655, ec: 22, g1: [5, 87], g2: [1, 88], align: [6, 26, 48, 70] },
];

// GF(256) with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecLen - 1; j++) {
      rem[j] = rem[j + 1] ^ gfMul(gen[j + 1], factor);
    }
    rem[ecLen - 1] = gfMul(gen[ecLen], factor);
  }
  return rem;
}

function bchFormatBits(eclBits, mask) {
  const data = (eclBits << 3) | mask;
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if (rem & (1 << (i + 10))) rem ^= 0x537 << i;
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersionBits(version) {
  let rem = version << 12;
  for (let i = 5; i >= 0; i--) {
    if (rem & (1 << (i + 12))) rem ^= 0x1f25 << i;
  }
  return (version << 12) | rem;
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2 + (r * c) % 3) === 0;
    case 6: return (((r * c) % 2 + (r * c) % 3) % 2) === 0;
    case 7: return (((r + c) % 2 + (r * c) % 3) % 2) === 0;
    default: return false;
  }
}

function penaltyScore(grid, size) {
  let score = 0;
  // Rule 1: 5+ consecutive same-color modules in row/col
  for (let r = 0; r < size; r++) {
    let runRow = 1;
    let runCol = 1;
    for (let c = 1; c < size; c++) {
      if (grid[r][c] === grid[r][c - 1]) {
        runRow++;
      } else {
        if (runRow >= 5) score += 3 + (runRow - 5);
        runRow = 1;
      }
      if (grid[c][r] === grid[c - 1][r]) {
        runCol++;
      } else {
        if (runCol >= 5) score += 3 + (runCol - 5);
        runCol = 1;
      }
    }
    if (runRow >= 5) score += 3 + (runRow - 5);
    if (runCol >= 5) score += 3 + (runCol - 5);
  }
  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
        score += 3;
      }
    }
  }
  // Rule 3: finder-like 1:1:3:1:1 with 4 light modules on either side
  const patA = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const patB = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      let matchRowA = true;
      let matchRowB = true;
      let matchColA = true;
      let matchColB = true;
      for (let k = 0; k < 11; k++) {
        if (grid[r][c + k] !== patA[k]) matchRowA = false;
        if (grid[r][c + k] !== patB[k]) matchRowB = false;
        if (grid[c + k][r] !== patA[k]) matchColA = false;
        if (grid[c + k][r] !== patB[k]) matchColB = false;
      }
      if (matchRowA || matchRowB) score += 40;
      if (matchColA || matchColB) score += 40;
    }
  }
  // Rule 4: dark/light balance
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (grid[r][c]) dark++;
    }
  }
  const pct = (dark * 100) / (size * size);
  const diff = Math.floor(Math.abs(pct - 50) / 5);
  score += diff * 10;
  return score;
}

export function encodeQrMatrix(text) {
  const bytes = Buffer.from(text, 'utf8');

  // Choose smallest version (1..15) at ECC Level L that fits
  let spec = null;
  for (let v = 1; v < QR_VERSIONS_L.length; v++) {
    const s = QR_VERSIONS_L[v];
    const dataCw = s.g1[0] * s.g1[1] + s.g2[0] * s.g2[1];
    const countBits = v >= 10 ? 16 : 8;
    const neededBits = 4 + countBits + bytes.length * 8;
    if (neededBits <= dataCw * 8) {
      spec = s;
      break;
    }
  }
  if (!spec) {
    throw new Error(`QR payload too long (${bytes.length} bytes; max 520 bytes)`);
  }

  const version = spec.v;
  const size = 17 + 4 * version;
  const dataCwCount = spec.g1[0] * spec.g1[1] + spec.g2[0] * spec.g2[1];

  // Build bit stream: Byte mode (0100) + length + payload + terminator + pad
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  pushBits(0b0100, 4);
  pushBits(bytes.length, version >= 10 ? 16 : 8);
  for (const b of bytes) pushBits(b, 8);

  const maxBits = dataCwCount * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = new Uint8Array(dataCwCount);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let b = 0; b < 8; b++) val = (val << 1) | bits[i + b];
    dataBytes[byteIdx++] = val;
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (byteIdx < dataCwCount) {
    dataBytes[byteIdx++] = padBytes[padIdx % 2];
    padIdx++;
  }

  // Split into RS blocks & compute EC codewords
  const blocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < spec.g1[0]; i++) {
    const blk = dataBytes.subarray(offset, offset + spec.g1[1]);
    offset += spec.g1[1];
    blocks.push(blk);
    ecBlocks.push(rsComputeEc(blk, spec.ec));
  }
  for (let i = 0; i < spec.g2[0]; i++) {
    const blk = dataBytes.subarray(offset, offset + spec.g2[1]);
    offset += spec.g2[1];
    blocks.push(blk);
    ecBlocks.push(rsComputeEc(blk, spec.ec));
  }

  // Interleave data codewords, then EC codewords
  const finalCw = [];
  const maxBlockLen = Math.max(spec.g1[1], spec.g2[1]);
  for (let i = 0; i < maxBlockLen; i++) {
    for (const blk of blocks) {
      if (i < blk.length) finalCw.push(blk[i]);
    }
  }
  for (let i = 0; i < spec.ec; i++) {
    for (const ec of ecBlocks) {
      finalCw.push(ec[i]);
    }
  }

  // Construct base matrix & function-module map
  const base = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    base[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };

  // Finder patterns + 1-module white separator
  const drawFinder = (tr, tc) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = tr + dr;
        const c = tc + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const border = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const core = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuter && (border || core));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  const align = spec.align;
  for (const r of align) {
    for (const c of align) {
      if (isFunc[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(r + dr, c + dc, dist === 2 || dist === 0);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    if (!isFunc[6][i]) setFunc(6, i, i % 2 === 0);
    if (!isFunc[i][6]) setFunc(i, 6, i % 2 === 0);
  }

  // Dark module
  setFunc(size - 8, 8, true);

  // Reserve format info cells
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      isFunc[8][i] = 1;
      isFunc[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    isFunc[8][size - 1 - i] = 1;
    if (i < 7) isFunc[size - 1 - i][8] = 1;
  }

  // Version info (V >= 7)
  if (version >= 7) {
    const vBits = bchVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >>> i) & 1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      setFunc(r, c, bit === 1);
      setFunc(c, r, bit === 1);
    }
  }

  // Place data + EC bits in zigzag order
  const allBits = [];
  for (const cw of finalCw) {
    for (let b = 7; b >= 0; b--) {
      allBits.push((cw >>> b) & 1);
    }
  }
  let bitPos = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (!isFunc[r][c]) {
          base[r][c] = bitPos < allBits.length ? allBits[bitPos++] : 0;
        }
      }
    }
    upward = !upward;
  }

  const applyFormat = (grid, mask) => {
    // ECC Level L = 0b01
    const fmt = bchFormatBits(0b01, mask);
    // First copy (around top-left)
    const tlCoords = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i++) {
      const bit = (fmt >>> (14 - i)) & 1;
      const [r, c] = tlCoords[i];
      grid[r][c] = bit;
    }
    // Second copy (bottom-left 7 bits + top-right 8 bits)
    for (let i = 0; i < 7; i++) {
      grid[size - 1 - i][8] = (fmt >>> (14 - i)) & 1;
    }
    for (let i = 0; i < 8; i++) {
      grid[8][size - 8 + i] = (fmt >>> (7 - i)) & 1;
    }
  };

  // Evaluate masks 0..7 and select optimal mask
  let bestGrid = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const grid = base.map((row) => new Uint8Array(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && maskBit(m, r, c)) {
          grid[r][c] ^= 1;
        }
      }
    }
    applyFormat(grid, m);
    const sc = penaltyScore(grid, size);
    if (sc < bestScore) {
      bestScore = sc;
      bestGrid = grid;
    }
  }

  return { matrix: bestGrid, size, version };
}

export function renderQrTerminal(matrix, { quietZone = 2, ansi = true } = {}) {
  const size = matrix.length;
  const total = size + quietZone * 2;
  const isDark = (r, c) => {
    const mr = r - quietZone;
    const mc = c - quietZone;
    if (mr < 0 || mr >= size || mc < 0 || mc >= size) return false;
    return matrix[mr][mc] === 1;
  };

  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = ansi ? '\x1b[30;107m' : '';
    for (let c = 0; c < total; c++) {
      const top = isDark(r, c);
      const bot = r + 1 < total ? isDark(r + 1, c) : false;
      if (ansi) {
        // Black foreground (dark QR module) on bright white background (light module)
        if (top && bot) line += '█';
        else if (top && !bot) line += '▀';
        else if (!top && bot) line += '▄';
        else line += ' ';
      } else {
        // Plain Unicode for dark terminals (white blocks = light background)
        if (!top && !bot) line += '█';
        else if (!top && bot) line += '▀';
        else if (top && !bot) line += '▄';
        else line += ' ';
      }
    }
    if (ansi) line += '\x1b[0m';
    lines.push(line);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Host / Tailscale / Auth Discovery
// ---------------------------------------------------------------------------

function execJsonSafe(cmd, args) {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    return JSON.parse(out);
  } catch {
    return null;
  }
}

function discoverNetwork(port) {
  const result = {
    tailscaleDns: null,
    tailscaleIp: null,
    tailscaleHttpsUrl: null,
    lanUrls: [],
  };

  // Tailscale status
  const tsStatus = execJsonSafe('tailscale', ['status', '--json']);
  if (tsStatus && tsStatus.BackendState === 'Running' && tsStatus.Self) {
    if (tsStatus.Self.DNSName) {
      result.tailscaleDns = String(tsStatus.Self.DNSName).replace(/\.+$/, '');
    }
    if (Array.isArray(tsStatus.Self.TailscaleIPs)) {
      const ipv4 = tsStatus.Self.TailscaleIPs.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip));
      if (ipv4) result.tailscaleIp = ipv4;
    }
  }

  // Tailscale serve status — find HTTPS endpoint proxying our local port
  const serveStatus = execJsonSafe('tailscale', ['serve', 'status', '--json']);
  if (serveStatus && serveStatus.Web && typeof serveStatus.Web === 'object') {
    const targetRe = new RegExp(`^https?://(127\\.0\\.0\\.1|localhost):${port}(/|$)`);
    for (const [hostPort, cfg] of Object.entries(serveStatus.Web)) {
      const proxy = cfg?.Handlers?.['/']?.Proxy;
      if (typeof proxy !== 'string' || !targetRe.test(proxy)) continue;
      const lastColon = hostPort.lastIndexOf(':');
      if (lastColon === -1) continue;
      const host = hostPort.slice(0, lastColon);
      const servePort = hostPort.slice(lastColon + 1);
      const tcpCfg = serveStatus.TCP?.[servePort];
      if (tcpCfg?.HTTPS) {
        result.tailscaleHttpsUrl = servePort === '443' ? `https://${host}` : `https://${host}:${servePort}`;
        break;
      }
    }
  }

  // LAN IPv4 addresses
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith('100.') || entry.address.startsWith('169.254.')) continue; // skip CGNAT/Tailscale & link-local
      result.lanUrls.push(`http://${entry.address}:${port}`);
    }
  }

  return result;
}

function parseArgs(argv) {
  const opts = {
    url: process.env.DSH_MOBILE_PUBLIC_URL || '',
    port: Number(process.env.DSH_MOBILE_PORT || 47910),
    httpsPort: process.env.DSH_MOBILE_HTTPS_PORT || '',
    authFile: path.join(
      process.env.DSH_MOBILE_DATA_DIR || path.join(os.homedir(), '.dsh-mobile'),
      'auth.json',
    ),
    token: process.env.DSH_MOBILE_TOKEN || '',
    plain: false,
    urlOnly: false,
    json: false,
    showToken: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--plain' || arg === '--no-color') opts.plain = true;
    else if (arg === '--url-only') opts.urlOnly = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--show-token') opts.showToken = true;
    else if (arg === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (arg === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (arg === '--https-port' && argv[i + 1]) opts.httpsPort = argv[++i];
    else if (arg === '--auth-file' && argv[i + 1]) opts.authFile = argv[++i];
    else if (arg === '--token' && argv[i + 1]) opts.token = argv[++i];
  }
  return opts;
}

function printHelp() {
  console.log(`DSH Mobile — Terminal QR Pairing Tool

Usage:
  node scripts/show-qr.mjs [options]

Options:
  --url <url>          Explicit base URL (e.g. https://host.ts.net:8443)
  --port <port>        Local DSH Mobile HTTP port (default: 47910)
  --https-port <port>  Tailscale HTTPS port override when auto-building URL
  --auth-file <path>   Path to auth.json (default: ~/.dsh-mobile/auth.json)
  --token <token>      Explicit pairing token (skips reading auth.json)
  --show-token         Print full token in output
  --plain              Use uncolored Unicode blocks (no ANSI escape codes)
  --url-only           Print only the pairing URL without QR art
  --json               Print JSON summary (url, pairUrl, alternatives)
  -h, --help           Show this help message`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  let token = opts.token;
  if (!token) {
    if (!fs.existsSync(opts.authFile)) {
      console.error(`[DSH Mobile] 未找到凭据文件: ${opts.authFile}`);
      console.error('请先启动一次 DSH Mobile 服务端以自动生成 token（例如 npm start），或传入 --token <token>。');
      process.exit(1);
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(opts.authFile, 'utf8'));
      token = parsed.token || parsed.apiToken || '';
    } catch (err) {
      console.error(`[DSH Mobile] 无法解析 ${opts.authFile}: ${err.message}`);
      process.exit(1);
    }
  }

  if (!token) {
    console.error(`[DSH Mobile] ${opts.authFile} 中缺少有效的 token 字段。`);
    process.exit(1);
  }

  const net = discoverNetwork(opts.port);
  let targetUrl = opts.url ? opts.url.replace(/\/+$/, '') : '';
  let sourceLabel = '自定义 URL';

  if (!targetUrl) {
    if (net.tailscaleHttpsUrl) {
      targetUrl = net.tailscaleHttpsUrl;
      sourceLabel = 'Tailscale HTTPS (推荐 · 支持 iOS PWA 推送与扫码)';
    } else if (net.tailscaleDns && opts.httpsPort) {
      targetUrl = opts.httpsPort === '443'
        ? `https://${net.tailscaleDns}`
        : `https://${net.tailscaleDns}:${opts.httpsPort}`;
      sourceLabel = 'Tailscale HTTPS (指定端口)';
    } else if (net.tailscaleIp) {
      targetUrl = `http://${net.tailscaleIp}:${opts.port}`;
      sourceLabel = 'Tailscale IP (HTTP · 运行 setup-tailscale-https.sh 可升级 HTTPS)';
    } else if (net.lanUrls.length > 0) {
      targetUrl = net.lanUrls[0];
      sourceLabel = '局域网 LAN (HTTP)';
    } else {
      targetUrl = `http://127.0.0.1:${opts.port}`;
      sourceLabel = '本机回环';
    }
  }

  const payload = Buffer.from(JSON.stringify({ url: targetUrl, token }), 'utf8').toString('base64url');
  const pairUrl = `${targetUrl}/#pair=${payload}`;

  if (opts.json) {
    console.log(JSON.stringify({
      url: targetUrl,
      pairUrl,
      source: sourceLabel,
      tailscaleHttpsUrl: net.tailscaleHttpsUrl,
      tailscaleIpUrl: net.tailscaleIp ? `http://${net.tailscaleIp}:${opts.port}` : null,
      lanUrls: net.lanUrls,
    }, null, 2));
    return;
  }

  if (opts.urlOnly) {
    console.log(pairUrl);
    return;
  }

  const { matrix, version } = encodeQrMatrix(pairUrl);
  const useAnsi = !opts.plain && process.stdout.isTTY !== false;
  const qrArt = renderQrTerminal(matrix, { quietZone: 2, ansi: useAnsi });

  const maskedToken = opts.showToken
    ? token
    : `${token.slice(0, 6)}...${token.slice(-4)}`;

  console.log('');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  ENDLINK · iPhone / Android 一键扫码配对');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  连接方式 : ${sourceLabel}`);
  console.log(`  服务地址 : ${targetUrl}`);
  console.log(`  Token    : ${maskedToken}`);
  console.log(`  QR 版本  : V${version} (${matrix.length}x${matrix.length})`);
  console.log('');
  console.log(qrArt);
  console.log('');
  console.log('  iPhone 操作步骤：');
  console.log('   1. 手机开启 Tailscale 并用系统相机扫描上方二维码');
  console.log('   2. 在 Safari 打开后，点击底部分享图标 →「添加到主屏幕」');
  console.log('   3. 从桌面图标启动 ENDLINK（支持全屏体验与锁屏 Web Push）');
  console.log('');
  console.log(`  配对链接 : ${pairUrl}`);
  if (net.tailscaleIp && !targetUrl.includes(net.tailscaleIp)) {
    console.log(`  Tailscale IP 备用 : http://${net.tailscaleIp}:${opts.port}`);
  }
  if (net.lanUrls.length > 0 && !targetUrl.includes(net.lanUrls[0])) {
    console.log(`  局域网备用        : ${net.lanUrls[0]}`);
  }
  if (!net.tailscaleHttpsUrl && !targetUrl.startsWith('https://')) {
    console.log('');
    console.log('  [提示] 当前为 HTTP 链接；运行 ./scripts/setup-tailscale-https.sh 即可零证书启用 Tailscale HTTPS。');
  }
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('');
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main();
}
