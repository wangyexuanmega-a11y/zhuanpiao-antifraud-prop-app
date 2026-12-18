#!/usr/bin/env node
/**
 * 《转票》反诈拍摄道具手机 App — 零依赖本地局域网安装服务
 * 功能：
 *   1. 在局域网启动纯静态 HTTP 服务（指向 ./www 目录，绝无外部请求）
 *   2. 自动识别本机真实局域网 IP（过滤虚拟网卡干扰）
 *   3. 在命令行直接渲染可扫码的 Unicode 二维码（内置 ISO/IEC 18004 QR 编码器，零 npm 依赖）
 *   4. 手机浏览器扫码/输入地址后即可点“添加到主屏幕 / 安装应用”，获得无地址栏全屏离线 App
 */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");

const WWW_DIR = path.resolve(__dirname, "www");
const START_PORT = parseInt(process.env.PORT || "8088", 10) || 8088;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8"
};

/* ==================== 内置零依赖 ISO/IEC 18004 QR Code 编码器（Version 1~5, ECC-L） ==================== */
const QR_SPEC = {
  // version: { size, dataCodewords, ecCodewords, align }
  1: { size: 21, data: 19, ec: 7, align: [] },
  2: { size: 25, data: 34, ec: 10, align: [6, 18] },
  3: { size: 29, data: 55, ec: 15, align: [6, 22] },
  4: { size: 33, data: 80, ec: 20, align: [6, 26] },
  5: { size: 37, data: 108, ec: 26, align: [6, 30] }
};

// GF(256) with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(function initGF() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  return (a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeECC(dataBytes, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < dataBytes.length; i++) {
    const factor = dataBytes[i] ^ rem[0];
    for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
    rem[ecLen - 1] = 0;
    for (let j = 0; j < ecLen; j++) {
      rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return Array.from(rem);
}

function makeQrMatrix(text) {
  const bytes = Array.from(Buffer.from(text, "utf8"));
  let ver = 1;
  while (ver <= 5 && bytes.length + 2 > QR_SPEC[ver].data) ver++;
  if (ver > 5) return null;

  const spec = QR_SPEC[ver];
  const n = spec.size;

  // 1. Build bit stream: Byte mode (0100), 8-bit length, payload, terminator, pad bytes
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);

  const maxBits = spec.data * 8;
  pushBits(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    codewords.push(v);
  }
  const padCycle = [0xec, 0x11];
  let pi = 0;
  while (codewords.length < spec.data) {
    codewords.push(padCycle[pi % 2]);
    pi++;
  }

  // Single RS block holds for all Version 1..5 at ECC Level L
  const ecc = rsComputeECC(codewords, spec.ec);
  const fullBytes = codewords.concat(ecc);
  const fullBits = [];
  for (const cw of fullBytes) {
    for (let i = 7; i >= 0; i--) fullBits.push((cw >>> i) & 1);
  }

  // 2. Allocate module matrix (-1 = empty, 0 = light, 1 = dark) & function mask
  const mat = Array.from({ length: n }, () => new Int8Array(n).fill(-1));
  const isFunc = Array.from({ length: n }, () => new Uint8Array(n));

  function setFunc(r, c, val) {
    if (r >= 0 && r < n && c >= 0 && c < n) {
      mat[r][c] = val ? 1 : 0;
      isFunc[r][c] = 1;
    }
  }

  function drawFinder(top, left) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inOuter && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        setFunc(r, c, dark);
      }
    }
  }

  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // Alignment pattern (Version 2..5 have 1 alignment pattern at (align[1], align[1]))
  if (spec.align.length >= 2) {
    const ar = spec.align[1];
    const ac = spec.align[1];
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
        setFunc(ar + dr, ac + dc, dark);
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Reserve format info areas & dark module
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8][i]) setFunc(8, i, 0);
    if (!isFunc[i][8]) setFunc(i, 8, 0);
  }
  for (let i = n - 8; i < n; i++) {
    if (!isFunc[8][i]) setFunc(8, i, 0);
    if (!isFunc[i][8]) setFunc(i, 8, 0);
  }
  setFunc(n - 8, 8, 1); // Fixed dark module

  // 3. Place data bits in upward/downward 2-column zigzag
  let bitIdx = 0;
  let upward = true;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // Skip vertical timing column
    for (let vert = 0; vert < n; vert++) {
      const r = upward ? (n - 1 - vert) : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) {
          mat[r][c] = bitIdx < fullBits.length ? fullBits[bitIdx++] : 0;
        }
      }
    }
    upward = !upward;
  }

  // 4. Evaluate 8 standard masks and pick the lowest penalty
  const maskFns = [
    (r, c) => (r + c) % 2 === 0,
    (r, c) => r % 2 === 0,
    (r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  ];

  function computeFormatBits(maskId) {
    // ECC Level L = 01
    const data5 = (0b01 << 3) | maskId;
    let rem = data5 << 10;
    const poly = 0b10100110111;
    for (let i = 14; i >= 10; i--) {
      if ((rem >>> i) & 1) rem ^= poly << (i - 10);
    }
    return ((data5 << 10) | rem) ^ 0b101010000010010;
  }

  function applyMaskAndFormat(maskId) {
    const out = mat.map((row) => Int8Array.from(row));
    const fn = maskFns[maskId];
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!isFunc[r][c] && fn(r, c)) out[r][c] ^= 1;
      }
    }
    const fmt = computeFormatBits(maskId);
    // Bit 14 is MSB, Bit 0 is LSB
    const getBit = (idx) => (fmt >>> idx) & 1;
    // Copy 1: around top-left finder
    for (let i = 0; i <= 5; i++) out[8][i] = getBit(14 - i);
    out[8][7] = getBit(8);
    out[8][8] = getBit(7);
    out[7][8] = getBit(6);
    for (let i = 0; i <= 5; i++) out[5 - i][8] = getBit(5 - i);
    // Copy 2: bottom-left & top-right
    for (let i = 0; i <= 6; i++) out[n - 1 - i][8] = getBit(14 - i);
    for (let i = 0; i <= 7; i++) out[8][n - 8 + i] = getBit(7 - i);
    out[n - 8][8] = 1;
    return out;
  }

  function scoreMatrix(m) {
    let penalty = 0;
    // Rule 1: consecutive runs >= 5
    for (let r = 0; r < n; r++) {
      let run = 1;
      for (let c = 1; c < n; c++) {
        if (m[r][c] === m[r][c - 1]) { run++; if (run === 5) penalty += 3; else if (run > 5) penalty += 1; }
        else run = 1;
      }
    }
    for (let c = 0; c < n; c++) {
      let run = 1;
      for (let r = 1; r < n; r++) {
        if (m[r][c] === m[r - 1][c]) { run++; if (run === 5) penalty += 3; else if (run > 5) penalty += 1; }
        else run = 1;
      }
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < n - 1; r++) {
      for (let c = 0; c < n - 1; c++) {
        const v = m[r][c];
        if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) penalty += 3;
      }
    }
    // Rule 4: dark ratio balance
    let dark = 0;
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (m[r][c]) dark++;
    const pct = (dark * 100) / (n * n);
    penalty += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return penalty;
  }

  let best = null;
  let bestScore = Infinity;
  for (let maskId = 0; maskId < 8; maskId++) {
    const candidate = applyMaskAndFormat(maskId);
    const s = scoreMatrix(candidate);
    if (s < bestScore) {
      bestScore = s;
      best = candidate;
    }
  }
  return best;
}

function renderTerminalQr(text) {
  const m = makeQrMatrix(text);
  if (!m) return "  (地址较长，请直接在手机浏览器输入上方网址)";
  const n = m.length;
  const quiet = 2;
  const total = n + quiet * 2;
  const isDark = (r, c) => {
    const rr = r - quiet;
    const cc = c - quiet;
    if (rr < 0 || rr >= n || cc < 0 || cc >= n) return false;
    return m[rr][cc] === 1;
  };
  // Invert for dark terminal background (white quiet zone = '█', black modules = ' ')
  // Use half-block characters: top light & bottom light -> █, top light & bottom dark -> ▀, top dark & bottom light -> ▄, both dark -> space
  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = "  ";
    for (let c = 0; c < total; c++) {
      const topWhite = !isDark(r, c);
      const botWhite = (r + 1 < total) ? !isDark(r + 1, c) : true;
      if (topWhite && botWhite) line += "\u2588";
      else if (topWhite && !botWhite) line += "\u2580";
      else if (!topWhite && botWhite) line += "\u2584";
      else line += " ";
    }
    lines.push(line);
  }
  return lines.join("\n");
}

/* ==================== 局域网 IP 自动探测 ==================== */
function getLanCandidates() {
  const ifaces = os.networkInterfaces();
  const list = [];
  for (const name of Object.keys(ifaces)) {
    const low = name.toLowerCase();
    const isVirtual = /vethernet|wsl|hyper-v|vmware|virtualbox|vbox|docker|loopback|tailscale|zerotier|hamachi|bluetooth|npcap/.test(low);
    for (const info of ifaces[name] || []) {
      if (info.family !== "IPv4" || info.internal) continue;
      if (info.address.startsWith("169.254.")) continue;
      let score = isVirtual ? 10 : 100;
      if (/wi-fi|wlan|wireless|无线/.test(low)) score += 30;
      else if (/ethernet|以太网/.test(low)) score += 20;
      if (info.address.startsWith("192.168.")) score += 15;
      else if (info.address.startsWith("10.")) score += 10;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(info.address)) score += 5;
      list.push({ name, address: info.address, score, isVirtual });
    }
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}

/* ==================== HTTP 静态文件服务 ==================== */
function createServer() {
  return http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    const reqUrl = new URL(req.url || "/", "http://localhost");
    let pathname = decodeURIComponent(reqUrl.pathname);
    if (pathname === "/") pathname = "/index.html";

    const targetPath = path.resolve(WWW_DIR, "." + pathname);
    if (!targetPath.startsWith(WWW_DIR + path.sep) && targetPath !== WWW_DIR) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    fs.stat(targetPath, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("404 Not Found");
        return;
      }
      const ext = path.extname(targetPath).toLowerCase();
      const mime = MIME_TYPES[ext] || "application/octet-stream";
      res.writeHead(200, {
        "Content-Type": mime,
        "Content-Length": stat.size,
        "Cache-Control": "no-cache"
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      fs.createReadStream(targetPath).pipe(res);
    });
  });
}

function listenWithFallback(port, maxTries) {
  const server = createServer();
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE" && maxTries > 0) {
      listenWithFallback(port + 1, maxTries - 1);
    } else {
      console.error("[启动失败]", err.message);
      process.exit(1);
    }
  });

  server.listen(port, "0.0.0.0", () => {
    const lans = getLanCandidates();
    const primaryIp = lans.length > 0 ? lans[0].address : "127.0.0.1";
    const phoneUrl = `http://${primaryIp}:${port}`;

    console.log("");
    console.log("==================================================================");
    console.log("  《转票》反诈拍摄道具手机 App — 局域网安装服务已启动");
    console.log("  安全承诺：纯本地离线道具 · 绝无真实支付 · 绝无数据外传");
    console.log("==================================================================");
    console.log(`  本机电脑预览： http://localhost:${port}`);
    console.log(`  手机扫码地址： ${phoneUrl}`);
    if (lans.length > 1) {
      console.log("  其他可用网卡：");
      lans.slice(1, 4).forEach((item) => {
        console.log(`    - http://${item.address}:${port}  (${item.name})`);
      });
    }
    console.log("------------------------------------------------------------------");
    console.log("  手机与电脑连接同一 Wi-Fi 后，用手机扫描下方二维码打开：");
    console.log("");
    console.log(renderTerminalQr(phoneUrl));
    console.log("");
    console.log("------------------------------------------------------------------");
    console.log("  【1 分钟安装为全屏独立手机 App（无地址栏、可离线拍摄）】");
    console.log("  • 安卓（Chrome / Edge / 手机自带浏览器）：打开后点右上角菜单 ->“添加到主屏幕”或“安装应用”");
    console.log("  • 苹果（Safari 浏览器）：打开后点底部“分享”按钮 ->“添加到主屏幕”");
    console.log("  • 导演控场条：双击 App 顶部状态栏 / 点左下角极淡齿轮 / 电脑按 D 键");
    console.log("  • 按 Ctrl+C 可随时停止本服务（手机安装并打开过一次后断网亦可离线使用）");
    console.log("==================================================================");
    console.log("");
  });
}

if (require.main === module) {
  listenWithFallback(START_PORT, 10);
}

module.exports = { makeQrMatrix, renderTerminalQr, createServer };
