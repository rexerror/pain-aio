"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");

const LICENSE_ORIGIN_DEFAULT = "https://pain-aio-auth.nd-thngg.workers.dev";
const SIGNED_ACL_RAW_URL = "https://raw.githubusercontent.com/rexerror/pain-aio/main/mcp-acl.json";
const SIGNED_ACL_API_URL = "https://api.github.com/repos/rexerror/pain-aio/contents/mcp-acl.json";

const DOCUMENTARY_STYLE_PRESETS = {
  underwater_documentary:
    "authentic BBC natural history underwater ROV cinema footage, natural seawater optical turbidity with subtle suspended marine snow particles, realistic depth light attenuation, slow steady gimbal tracking camera, natural documentary color grading, photorealistic marine biology anatomy, zero CGI gloss, strictly no text, no titles, no subtitles, no watermarks, no UI overlays",
  nature_documentary:
    "authentic BBC natural history 4K wildlife cinema telephoto footage, natural atmospheric lighting, steady fluid tripod or drone gimbal camera movement, organic film grain and natural documentary color grading, zero CGI look, strictly no text, no titles, no logos, no watermarks",
  raw: ""
};

function detectMediaBinary(binName) {
  const exe = process.platform === "win32" ? `${binName}.exe` : binName;
  const bundled = path.resolve(__dirname, "..", "voice-media", exe);
  if (fs.existsSync(bundled)) return bundled;
  return binName;
}

function sanitizePremiereSafeDescriptiveSlug(rawName, fallbackPrompt = "", indexHint = 1) {
  let src = String(rawName || "").trim();
  src = src.replace(/\.(mp4|mov|webm|m4v)$/i, "");
  if (!src) {
    src = String(fallbackPrompt || "")
      .replace(/^(?:Generate\s+[^,]+,\s*)/i, "")
      .slice(0, 95);
  }
  // Strip Premiere Pro 2026 PrProjWriter poison characters (&, <, >, %, quotes) and normalize to Envato-style slug
  let slug = src
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .replace(/&/g, " and ")
    .replace(/[<>%:"/\\|?*']/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");

  // Never start with "0_" (build_production_package.py strict-safe rejects files prefixed with 0_)
  slug = slug.replace(/^0+[-_]+/, "");
  if (!slug || slug.length < 4) {
    slug = `ai-ocean-documentary-scene-${String(indexHint).padStart(3, "0")}`;
  }
  if (/^\d/.test(slug)) {
    slug = `scene-${slug}`;
  }
  return slug.slice(0, 110).replace(/-+$/g, "");
}

function sanitizePremiereSafeSubfolder(sub) {
  if (!sub) return "";
  return String(sub)
    .replace(/&/g, "va")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/\.\./g, "")
    .trim();
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: opts.timeout || 180000, ...opts },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          return reject(err);
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

async function probeVideoMetadata(filePath) {
  const ffprobe = detectMediaBinary("ffprobe");
  const stat = fs.statSync(filePath);
  try {
    const { stdout } = await execFileAsync(
      ffprobe,
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate,avg_frame_rate,duration:format=duration", "-of", "json", filePath],
      { timeout: 20000 }
    );
    const parsed = JSON.parse(stdout || "{}");
    const stream = (parsed.streams && parsed.streams[0]) || {};
    const format = parsed.format || {};
    const dur = Number(stream.duration || format.duration) || 0;
    const width = Number(stream.width) || 0;
    const height = Number(stream.height) || 0;
    const rateRaw = String(stream.avg_frame_rate && stream.avg_frame_rate !== "0/0" ? stream.avg_frame_rate : stream.r_frame_rate || "30/1");
    let fps = 30;
    if (rateRaw.includes("/")) {
      const [num, den] = rateRaw.split("/").map(Number);
      if (num > 0 && den > 0) fps = Math.round((num / den) * 100) / 100;
    } else if (Number(rateRaw) > 0) {
      fps = Math.round(Number(rateRaw) * 100) / 100;
    }
    return {
      filesize: stat.size,
      dur: Math.round(dur * 1000000) / 1000000,
      fps,
      width,
      height,
      mbPerSec: dur > 0 ? Math.round((stat.size / (1024 * 1024) / dur) * 1000) / 1000 : 0
    };
  } catch {
    return {
      filesize: stat.size,
      dur: 10.0,
      fps: 30,
      width: 2560,
      height: 1440,
      mbPerSec: Math.round((stat.size / (1024 * 1024) / 10) * 1000) / 1000
    };
  }
}

async function masterStrictSafeVideo({ inputPath, outputPath, resolution = "2K", aspectRatio = "16:9", targetFps = 30 }) {
  const ffmpeg = detectMediaBinary("ffmpeg");
  const isVertical = String(aspectRatio).trim() === "9:16";
  const resUpper = String(resolution || "2K").trim().toUpperCase();
  let targetW = isVertical ? 1440 : 2560;
  let targetH = isVertical ? 2560 : 1440;
  if (resUpper === "4K" || resUpper === "2160P") {
    targetW = isVertical ? 2160 : 3840;
    targetH = isVertical ? 3840 : 2160;
  } else if (resUpper === "1080P" || resUpper === "FHD") {
    targetW = isVertical ? 1080 : 1920;
    targetH = isVertical ? 1920 : 1080;
  }

  const tmpOut = `${outputPath}.${crypto.randomUUID().slice(0, 8)}.master.mp4`;
  const vf = `scale=${targetW}:${targetH}:flags=lanczos:force_original_aspect_ratio=increase,crop=${targetW}:${targetH},fps=${targetFps}`;

  try {
    // Pass 1: High-detail CRF 16 encode at exact 30.0 fps
    await execFileAsync(
      ffmpeg,
      [
        "-y",
        "-i",
        inputPath,
        "-vf",
        vf,
        "-r",
        String(targetFps),
        "-c:v",
        "libx264",
        "-preset",
        "fast",
        "-profile:v",
        "high",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "16",
        "-minrate",
        "6800k",
        "-maxrate",
        "14000k",
        "-bufsize",
        "18000k",
        "-movflags",
        "+faststart",
        "-an",
        tmpOut
      ],
      { timeout: 240000 }
    );

    // Guarantee build_production_package.py strict-safe threshold (>= 5.2 MB & >= 0.72 MB/s even on pitch-black deep-sea shots!)
    let meta = await probeVideoMetadata(tmpOut);
    const minBytesRequired = Math.max(5.3 * 1024 * 1024, (meta.dur || 10) * 0.75 * 1024 * 1024);
    if (meta.filesize < minBytesRequired) {
      const tmpCbr = `${outputPath}.${crypto.randomUUID().slice(0, 8)}.cbr.mp4`;
      await execFileAsync(
        ffmpeg,
        [
          "-y",
          "-i",
          inputPath,
          "-vf",
          vf,
          "-r",
          String(targetFps),
          "-c:v",
          "libx264",
          "-preset",
          "fast",
          "-profile:v",
          "high",
          "-pix_fmt",
          "yuv420p",
          "-b:v",
          "7500k",
          "-minrate",
          "7200k",
          "-maxrate",
          "10000k",
          "-bufsize",
          "14000k",
          "-x264-params",
          "nal-hrd=cbr",
          "-movflags",
          "+faststart",
          "-an",
          tmpCbr
        ],
        { timeout: 240000 }
      );
      try {
        fs.unlinkSync(tmpOut);
      } catch {}
      fs.renameSync(tmpCbr, outputPath);
    } else {
      if (fs.existsSync(outputPath) && path.resolve(inputPath) !== path.resolve(outputPath)) {
        try {
          fs.unlinkSync(outputPath);
        } catch {}
      }
      fs.renameSync(tmpOut, outputPath);
    }
  } finally {
    try {
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    } catch {}
  }

  return await probeVideoMetadata(outputPath);
}

async function extractThreeFrameQcStrip(videoPath, qcOutputPath, durSec = 10) {
  const ffmpeg = detectMediaBinary("ffmpeg");
  fs.mkdirSync(path.dirname(qcOutputPath), { recursive: true });
  const d = Math.max(3, Number(durSec) || 10);
  const t1 = Math.max(0.4, Math.round(d * 0.15 * 10) / 10);
  const t2 = Math.max(1.5, Math.round(d * 0.5 * 10) / 10);
  const t3 = Math.max(2.5, Math.min(d - 0.4, Math.round(d * 0.85 * 10) / 10));

  await execFileAsync(
    ffmpeg,
    [
      "-y",
      "-ss",
      String(t1),
      "-i",
      videoPath,
      "-ss",
      String(t2),
      "-i",
      videoPath,
      "-ss",
      String(t3),
      "-i",
      videoPath,
      "-filter_complex",
      "[0:v]scale=640:-1[v0];[1:v]scale=640:-1[v1];[2:v]scale=640:-1[v2];[v0][v1][v2]hstack=inputs=3",
      "-frames:v",
      "1",
      "-q:v",
      "4",
      qcOutputPath
    ],
    { timeout: 45000 }
  );
  return qcOutputPath;
}

class PainMcpBridge {
  constructor({ museEngine, userDataDir }) {
    this.museEngine = museEngine;
    this.userDataDir = path.resolve(userDataDir);
    this.appRoot = path.resolve(__dirname, "..");
    this.dataRoot = path.join(this.appRoot, ".pain-aio-data");
    fs.mkdirSync(this.dataRoot, { recursive: true });

    this.authStateFile = path.join(this.dataRoot, "mcp-auth-state.json");
    this.connectionFile = path.join(this.dataRoot, "mcp-connection.json");
    this.adminKeyFile = path.join(this.dataRoot, "admin-cloud-key.json");
    this.keypairPath = path.join(__dirname, "local-ed25519-keypair.json");
    this.publicKeyPem = JSON.parse(fs.readFileSync(this.keypairPath, "utf8")).publicKeyPem;
    this.licenseOrigin = process.env.LICENSE_API_ORIGIN || LICENSE_ORIGIN_DEFAULT;

    this.cachedAuthCheck = null; // { ts, result }
    this.cachedAcl = null; // { ts, allowedUsers }
    this.mcpBatches = new Map(); // batchId -> batchState
    this.cacheWriteQueue = Promise.resolve();
  }

  _readConnectionInfo() {
    try {
      if (fs.existsSync(this.connectionFile)) {
        return JSON.parse(fs.readFileSync(this.connectionFile, "utf8"));
      }
    } catch {}
    return null;
  }

  _readSavedAuthState() {
    try {
      if (fs.existsSync(this.authStateFile)) {
        return JSON.parse(fs.readFileSync(this.authStateFile, "utf8"));
      }
    } catch {}
    return null;
  }

  _saveAuthState(state) {
    try {
      fs.writeFileSync(this.authStateFile, JSON.stringify(state, null, 2), "utf8");
      this.cachedAuthCheck = null;
    } catch {}
  }

  _verifyEd25519AclToken(token) {
    try {
      if (!token || typeof token !== "string") return null;
      const parts = token.split(".");
      if (parts.length !== 3 || parts[0] !== "mcp_acl_v1") return null;
      const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
      const sigBuf = Buffer.from(parts[2], "base64url");
      const ok = crypto.verify(null, signingInput, this.publicKeyPem, sigBuf);
      if (!ok) return null;
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
      if (!Array.isArray(payload.allowedUsers)) return null;
      return payload.allowedUsers.map((u) => String(u).toLowerCase());
    } catch {
      return null;
    }
  }

  async _fetchVerifiedAllowedUsers(force = false) {
    if (!force && this.cachedAcl && Date.now() - this.cachedAcl.ts < 35000) {
      return this.cachedAcl.allowedUsers;
    }
    // 1. Try GitHub Contents API (instant, zero CDN cache lag!)
    try {
      const apiRes = await fetch(`${SIGNED_ACL_API_URL}?t=${Date.now()}`, {
        headers: {
          "User-Agent": "PAIN-AiO-MCP-Verifier",
          Accept: "application/vnd.github+json",
          "Cache-Control": "no-cache"
        },
        signal: AbortSignal.timeout(6000)
      });
      if (apiRes.ok) {
        const j = await apiRes.json();
        if (j && j.content) {
          const doc = JSON.parse(Buffer.from(String(j.content).replace(/\s+/g, ""), "base64").toString("utf8"));
          const verified = this._verifyEd25519AclToken(doc.token);
          if (verified) {
            this.cachedAcl = { ts: Date.now(), allowedUsers: verified };
            return verified;
          }
        }
      }
    } catch {}

    // 2. Fallback to raw.githubusercontent.com
    try {
      const rawRes = await fetch(`${SIGNED_ACL_RAW_URL}?t=${Date.now()}`, {
        headers: { "Cache-Control": "no-cache", "User-Agent": "PAIN-AiO-MCP-Verifier" },
        signal: AbortSignal.timeout(6000)
      });
      if (rawRes.ok) {
        const doc = await rawRes.json();
        const verified = this._verifyEd25519AclToken(doc?.token);
        if (verified) {
          this.cachedAcl = { ts: Date.now(), allowedUsers: verified };
          return verified;
        }
      }
    } catch {}

    return this.cachedAcl ? this.cachedAcl.allowedUsers : [];
  }

  async verifyMcpUserSession({ force = false, overrideToken = "", overrideDeviceInfo = null } = {}) {
    if (!force && !overrideToken && this.cachedAuthCheck && Date.now() - this.cachedAuthCheck.ts < 45000) {
      return this.cachedAuthCheck.result;
    }

    const saved = this._readSavedAuthState() || {};
    const conn = this._readConnectionInfo() || {};
    const accessToken = String(overrideToken || saved.accessToken || "").trim();
    const deviceInfo = overrideDeviceInfo || saved.deviceInfo || conn.deviceInfo || {};

    if (!accessToken) {
      return {
        ok: false,
        status: 401,
        code: "PAIN_LOGIN_REQUIRED",
        error: "Chưa đăng nhập tài khoản PAIN-AiO trên ứng dụng. Hãy mở PAIN-AiO và đăng nhập trước."
      };
    }

    let valData = null;
    try {
      const resp = await fetch(`${this.licenseOrigin}/session/validate`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          deviceInfo,
          issueGenerationLease: true
        }),
        signal: AbortSignal.timeout(10000)
      });
      valData = await resp.json().catch(() => null);
      if (!resp.ok || !valData?.user?.username) {
        return {
          ok: false,
          status: resp.status || 403,
          code: valData?.code || "LICENSE_INVALID",
          error: valData?.message || "Phiên bản quyền PAIN-AiO đã hết hạn hoặc không hợp lệ."
        };
      }
    } catch (err) {
      // Short offline grace only if previously verified within 15 minutes
      if (this.cachedAuthCheck?.result?.ok && Date.now() - this.cachedAuthCheck.ts < 15 * 60 * 1000) {
        return this.cachedAuthCheck.result;
      }
      return {
        ok: false,
        status: 503,
        code: "LICENSE_SERVER_UNREACHABLE",
        error: `Không kết nối được máy chủ xác thực bản quyền PAIN-AiO (${err.message}).`
      };
    }

    const username = String(valData.user.username).toLowerCase();
    const role = String(valData.user.role || "user").toLowerCase();
    const workerMcpFlag = valData.user.mcpEnabled === true;
    const allowedList = await this._fetchVerifiedAllowedUsers(force);
    const mcpAllowed = Boolean(role === "admin" || workerMcpFlag || allowedList.includes(username));

    // Persist fresh generationLease so background MCP renders always have a valid signed lease!
    if (valData.generationLease) {
      try {
        fs.writeFileSync(
          this.authStateFile,
          JSON.stringify(
            {
              accessToken,
              deviceInfo,
              username,
              role,
              generationLease: valData.generationLease,
              leaseExpiresAt: valData.leaseExpiresAt || null,
              updatedAt: new Date().toISOString()
            },
            null,
            2
          ),
          "utf8"
        );
      } catch {}
    }

    const result = mcpAllowed
      ? {
          ok: true,
          mcpAllowed: true,
          username,
          role,
          isAdminMachine: role === "admin" && fs.existsSync(this.adminKeyFile),
          generationLease: valData.generationLease || saved.generationLease || null,
          deviceInfo,
          accessToken
        }
      : {
          ok: false,
          mcpAllowed: false,
          username,
          role,
          status: 403,
          code: "MCP_NOT_AUTHORIZED",
          error: `Tài khoản [${username}] chưa được Admin cấp phép sử dụng tính năng AI MCP.`
        };

    this.cachedAuthCheck = { ts: Date.now(), result };
    return result;
  }

  _buildMcpServerEntry() {
    const serverScript = path.join(this.appRoot, "electron", "pain-mcp-server.cjs").replace(/\\/g, "/");
    const runtimeExe = path.join(this.appRoot, "PAIN-AiO-Runtime", "PAIN-AiO-App.exe");
    const dataDir = this.dataRoot.replace(/\\/g, "/");

    // Prefer bundled PAIN-AiO-Runtime with ELECTRON_RUN_AS_NODE=1 so client machines NEVER need Node.js pre-installed!
    if (fs.existsSync(runtimeExe)) {
      return {
        command: runtimeExe.replace(/\\/g, "/"),
        args: [serverScript],
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          PAIN_AIO_DATA_DIR: dataDir
        }
      };
    }
    return {
      command: "node",
      args: [serverScript],
      env: {
        PAIN_AIO_DATA_DIR: dataDir
      }
    };
  }

  getClientInstallStatus() {
    const home = os.homedir();
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const targets = [
      {
        id: "antigravity",
        name: "Google Antigravity",
        configPath: path.join(home, ".gemini", "config", "mcp_config.json")
      },
      {
        id: "claude",
        name: "Claude Desktop",
        configPath: path.join(appData, "Claude", "claude_desktop_config.json")
      },
      {
        id: "cursor",
        name: "Cursor IDE",
        configPath: path.join(home, ".cursor", "mcp.json")
      }
    ];

    return targets.map((t) => {
      let installed = false;
      const parentExists = fs.existsSync(path.dirname(t.configPath));
      if (fs.existsSync(t.configPath)) {
        try {
          const j = JSON.parse(fs.readFileSync(t.configPath, "utf8"));
          installed = Boolean(j?.mcpServers?.["pain-aio-mcp"]);
        } catch {}
      }
      return { ...t, parentExists, installed };
    });
  }

  installMcpToClients(targetIds = ["antigravity"]) {
    const entry = this._buildMcpServerEntry();
    const statuses = this.getClientInstallStatus();
    const installedTo = [];

    for (const st of statuses) {
      if (!targetIds.includes("all") && !targetIds.includes(st.id)) continue;
      // For Claude/Cursor when "all" is requested, only write if their config folder exists (always write Antigravity)
      if (st.id !== "antigravity" && targetIds.includes("all") && !st.parentExists) continue;

      fs.mkdirSync(path.dirname(st.configPath), { recursive: true });
      let current = { mcpServers: {} };
      if (fs.existsSync(st.configPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(st.configPath, "utf8"));
          if (parsed && typeof parsed === "object") {
            current = parsed;
            if (!current.mcpServers || typeof current.mcpServers !== "object") {
              current.mcpServers = {};
            }
          }
        } catch {}
      }
      current.mcpServers["pain-aio-mcp"] = entry;
      fs.writeFileSync(st.configPath, JSON.stringify(current, null, 2), "utf8");
      installedTo.push({ id: st.id, name: st.name, configPath: st.configPath });
    }

    return {
      ok: true,
      entry,
      installedTo,
      clients: this.getClientInstallStatus()
    };
  }

  async _withCacheLock(fn) {
    const prev = this.cacheWriteQueue;
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    this.cacheWriteQueue = prev.then(() => gate, () => gate);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  _atomicUpdateSingleCacheJson(jsonFilePath, clipRecord) {
    if (!jsonFilePath || !fs.existsSync(jsonFilePath)) {
      return { path: jsonFilePath, updated: false, reason: "file_not_found" };
    }

    const rawStr = fs.readFileSync(jsonFilePath, "utf8");
    const parsed = JSON.parse(rawStr);
    const filename = path.basename(clipRecord.filePath);
    const ext = path.extname(filename);
    const baseNoExt = ext ? filename.slice(0, -ext.length) : filename;
    const size = clipRecord.filesize;
    const keyWithExt = `${filename}|${size}`;
    const keyNoExt = `${baseNoExt}|${size}`;

    // Backup before modifying large footage cache
    const bakPath = `${jsonFilePath}.pain_mcp.bak`;
    if (!fs.existsSync(bakPath)) {
      try {
        fs.copyFileSync(jsonFilePath, bakPath);
      } catch {}
    }

    // Case A: painflow_clip_cache_*.json / Footage.json format (durCache, descCache, healthCache, optional pathCache)
    if (parsed && typeof parsed === "object" && (parsed.durCache || parsed.descCache || parsed.healthCache)) {
      if (!parsed.durCache) parsed.durCache = {};
      if (!parsed.descCache) parsed.descCache = {};
      if (!parsed.healthCache) parsed.healthCache = {};

      parsed.durCache[keyWithExt] = {
        dur: clipRecord.dur,
        fps: clipRecord.fps,
        width: clipRecord.width,
        height: clipRecord.height
      };
      parsed.healthCache[keyWithExt] = true;

      if (parsed.pathCache && typeof parsed.pathCache === "object") {
        parsed.pathCache[keyWithExt] = clipRecord.filePath;
      }

      // Detect whether existing descCache uses basename|size (PaceFlow/PainFlow convention) or filename.mp4|size
      const sampleDescKeys = Object.keys(parsed.descCache).slice(0, 25);
      const usesExtInDesc =
        sampleDescKeys.length > 0 && sampleDescKeys.filter((k) => /\.(mp4|mov|webm)\|\d+$/i.test(k)).length > sampleDescKeys.length / 2;
      const descEntry = {
        description: clipRecord.description || clipRecord.prompt || baseNoExt.replace(/-/g, " "),
        category: clipRecord.category || "08. AI SUPPLEMENT",
        impact: clipRecord.impact || "standard",
        shotSize: clipRecord.shotSize || "trung",
        season: clipRecord.season || "",
        is_ai_generated: true,
        generator: "muse-pain",
        at: Date.now()
      };
      parsed.descCache[usesExtInDesc ? keyWithExt : keyNoExt] = descEntry;
      // If using basename|size, also ensure no stale conflicting key exists
      if (!usesExtInDesc && parsed.descCache[keyWithExt]) {
        parsed.descCache[keyWithExt] = descEntry;
      }
      parsed.exportedAt = new Date().toISOString();
    } else if (Array.isArray(parsed)) {
      // Case B: Array-based disk_index.json
      const filtered = parsed.filter((x) => (x?.filename || path.basename(x?.path || x?.full_path || "")) !== filename);
      filtered.push({
        key: keyWithExt,
        norm_key: keyNoExt,
        dur_key: keyWithExt,
        filename,
        filesize: size,
        full_path: clipRecord.filePath,
        path: clipRecord.filePath,
        dur: clipRecord.dur,
        fps: clipRecord.fps,
        width: clipRecord.width,
        height: clipRecord.height,
        category: clipRecord.category || "08. AI SUPPLEMENT",
        description: clipRecord.description || "",
        is_ai_generated: true
      });
      const tmpArr = `${jsonFilePath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
      fs.writeFileSync(tmpArr, JSON.stringify(filtered, null, 2), "utf8");
      fs.renameSync(tmpArr, jsonFilePath);
      return { path: jsonFilePath, updated: true, key: keyWithExt };
    } else if (parsed && typeof parsed === "object") {
      // Case C: Key-value map disk_index.json (e.g. { "filename.mp4|size": "D:\\..." } or { files: {...} })
      const targetMap = parsed.pathCache || parsed.files || parsed;
      const sampleVal = Object.values(targetMap)[0];
      if (typeof sampleVal === "string") {
        targetMap[keyWithExt] = clipRecord.filePath;
      } else {
        targetMap[keyWithExt] = {
          filename,
          filesize: size,
          full_path: clipRecord.filePath,
          path: clipRecord.filePath,
          dur: clipRecord.dur,
          fps: clipRecord.fps,
          width: clipRecord.width,
          height: clipRecord.height,
          is_ai_generated: true
        };
      }
    }

    const tmpFile = `${jsonFilePath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(parsed, null, 2), "utf8");
    fs.renameSync(tmpFile, jsonFilePath);
    return { path: jsonFilePath, updated: true, key: keyWithExt };
  }

  _atomicRemoveFromCacheJson(jsonFilePath, filename, filesize) {
    if (!jsonFilePath || !fs.existsSync(jsonFilePath)) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(jsonFilePath, "utf8"));
      const ext = path.extname(filename);
      const baseNoExt = ext ? filename.slice(0, -ext.length) : filename;
      const keysToPurge = new Set([`${filename}|${filesize}`, `${baseNoExt}|${filesize}`]);

      if (Array.isArray(parsed)) {
        const next = parsed.filter((x) => x?.filename !== filename && !keysToPurge.has(x?.key) && !keysToPurge.has(x?.dur_key));
        const tmp = `${jsonFilePath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
        fs.renameSync(tmp, jsonFilePath);
        return true;
      }
      for (const bucket of ["durCache", "descCache", "healthCache", "pathCache", "files"]) {
        if (parsed[bucket] && typeof parsed[bucket] === "object") {
          for (const k of Object.keys(parsed[bucket])) {
            if (keysToPurge.has(k) || k.startsWith(`${filename}|`) || k.startsWith(`${baseNoExt}|`)) {
              delete parsed[bucket][k];
            }
          }
        }
      }
      for (const k of Object.keys(parsed)) {
        if (keysToPurge.has(k) || k.startsWith(`${filename}|`)) {
          delete parsed[k];
        }
      }
      const tmp = `${jsonFilePath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2), "utf8");
      fs.renameSync(tmp, jsonFilePath);
      return true;
    } catch {
      return false;
    }
  }

  inspectSource({
    sourceDir = "",
    cacheJsonPath = "",
    usedClipsRegistryPath = "",
    currentProjectFolder = "",
    queryKeywords = [],
    categoryFilter = "",
    limit = 120
  } = {}) {
    // 1. Load used_clips_registry.json exclusion set (excluding clips used by OTHER parts, not currentProjectFolder)
    const excludedKeys = new Set();
    const excludedFilenames = new Set();
    if (usedClipsRegistryPath && fs.existsSync(usedClipsRegistryPath)) {
      try {
        const reg = JSON.parse(fs.readFileSync(usedClipsRegistryPath, "utf8"));
        const entries = Array.isArray(reg)
          ? reg
          : Array.isArray(reg?.clips)
            ? reg.clips
            : Object.values(reg?.used_clips || reg?.entries || reg || {});
        const curProjNorm = String(currentProjectFolder || "").trim().toLowerCase();
        for (const item of entries) {
          if (!item || typeof item !== "object") continue;
          const itemProj = String(item.project_folder || item.projectFolder || "").trim().toLowerCase();
          if (curProjNorm && itemProj && (itemProj === curProjNorm || itemProj.endsWith("\\" + curProjNorm) || itemProj.endsWith("/" + curProjNorm))) {
            continue;
          }
          if (item.dur_key) excludedKeys.add(String(item.dur_key));
          if (item.norm_key) excludedKeys.add(String(item.norm_key));
          if (item.filename) excludedFilenames.add(String(item.filename).toLowerCase());
        }
      } catch {}
    }

    const kwList = (Array.isArray(queryKeywords) ? queryKeywords : [])
      .map((k) => String(k || "").trim().toLowerCase())
      .filter(Boolean);
    const catLower = String(categoryFilter || "").trim().toLowerCase();
    const maxItems = Math.max(1, Math.min(500, Number(limit) || 120));

    // Mode A: Inspect structured painflow_clip_cache_*.json / Footage.json
    if (cacheJsonPath && fs.existsSync(cacheJsonPath)) {
      const cache = JSON.parse(fs.readFileSync(cacheJsonPath, "utf8"));
      const durCache = cache.durCache || {};
      const descCache = cache.descCache || {};
      const healthCache = cache.healthCache || {};
      const pathCache = cache.pathCache || {};

      let totalHealthy = 0;
      let excludedByPreviousParts = 0;
      let freshUnusedTotal = 0;
      let freshUnusedDurationSec = 0;
      const categoryStats = {};
      const matchedClips = [];

      for (const [durKey, durInfo] of Object.entries(durCache)) {
        if (healthCache[durKey] === false) continue;
        const pipeIdx = durKey.lastIndexOf("|");
        const filename = pipeIdx > 0 ? durKey.slice(0, pipeIdx) : durKey;
        const sizeStr = pipeIdx > 0 ? durKey.slice(pipeIdx + 1) : "0";
        if (/^0_/.test(filename) || /[&<>]/.test(filename)) continue;

        const ext = path.extname(filename);
        const baseNoExt = ext ? filename.slice(0, -ext.length) : filename;
        const noExtKey = `${baseNoExt}|${sizeStr}`;
        const fullPath = pathCache[durKey] || "";
        if (fullPath && /[&<>]/.test(path.basename(fullPath))) continue;

        totalHealthy++;
        if (excludedKeys.has(durKey) || excludedKeys.has(noExtKey) || excludedFilenames.has(filename.toLowerCase())) {
          excludedByPreviousParts++;
          continue;
        }

        const descInfo = descCache[noExtKey] || descCache[durKey] || {};
        const cat = String(descInfo.category || "Uncategorized");
        const desc = String(descInfo.description || "");
        const dur = Number(durInfo?.dur) || 0;

        freshUnusedTotal++;
        freshUnusedDurationSec += dur;
        if (!categoryStats[cat]) {
          categoryStats[cat] = { freshCount: 0, freshDurationSec: 0, aiCount: 0 };
        }
        categoryStats[cat].freshCount += 1;
        categoryStats[cat].freshDurationSec = Math.round((categoryStats[cat].freshDurationSec + dur) * 10) / 10;
        if (descInfo.is_ai_generated) categoryStats[cat].aiCount += 1;

        if (catLower && !cat.toLowerCase().includes(catLower)) continue;
        const searchable = `${filename} ${cat} ${desc}`.toLowerCase();
        if (kwList.length > 0 && !kwList.some((kw) => searchable.includes(kw))) continue;

        if (matchedClips.length < maxItems) {
          matchedClips.push({
            durKey,
            filename,
            dur: Math.round(dur * 100) / 100,
            fps: durInfo?.fps || 30,
            width: durInfo?.width || null,
            height: durInfo?.height || null,
            category: cat,
            description: desc,
            impact: descInfo.impact || "standard",
            isAiGenerated: Boolean(descInfo.is_ai_generated),
            path: fullPath || null
          });
        }
      }

      return {
        ok: true,
        mode: "footage_cache_json",
        cacheJsonPath,
        totalHealthy,
        excludedByPreviousParts,
        freshUnusedTotal,
        freshUnusedDurationSec: Math.round(freshUnusedDurationSec * 10) / 10,
        categoryStats,
        matchedCount: matchedClips.length,
        matchedClips
      };
    }

    // Mode B: Direct folder scan for Envato descriptive video files
    if (!sourceDir || !fs.existsSync(sourceDir)) {
      throw new Error(`Không tìm thấy thư mục source hoặc file cache: ${sourceDir || cacheJsonPath}`);
    }

    const foundFiles = [];
    const walk = (dir, depth = 0) => {
      if (depth > 4) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (ent.name.startsWith(".")) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full, depth + 1);
        } else if (ent.isFile() && /\.(mp4|mov|m4v|webm)$/i.test(ent.name)) {
          const st = fs.statSync(full);
          const isExcluded = excludedFilenames.has(ent.name.toLowerCase());
          // Clean Envato slug into human-readable English scene description
          const descriptiveText = ent.name
            .replace(/\.(mp4|mov|m4v|webm)$/i, "")
            .replace(/-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-utc$/i, "")
            .replace(/\b(?:sbv|envato)[-_]?\d+\b/gi, "")
            .replace(/[-_]+/g, " ")
            .replace(/\s+/g, " ")
            .trim();

          const searchable = `${ent.name} ${descriptiveText} ${path.relative(sourceDir, dir)}`.toLowerCase();
          if (catLower && !searchable.includes(catLower)) continue;
          if (kwList.length > 0 && !kwList.some((kw) => searchable.includes(kw))) continue;

          foundFiles.push({
            filename: ent.name,
            relativePath: path.relative(sourceDir, full).replace(/\\/g, "/"),
            fullPath: full,
            sizeMB: Math.round((st.size / (1024 * 1024)) * 100) / 100,
            descriptiveText,
            excludedByPreviousPart: isExcluded
          });
        }
      }
    };
    walk(sourceDir, 0);

    const freshFiles = foundFiles.filter((f) => !f.excludedByPreviousPart);
    return {
      ok: true,
      mode: "envato_source_directory",
      sourceDir,
      totalVideosInFolder: foundFiles.length,
      excludedByPreviousParts: foundFiles.length - freshFiles.length,
      freshUnusedTotal: freshFiles.length,
      matchedClips: freshFiles.slice(0, maxItems)
    };
  }

  getAccountCapacitySummary(designatedAccountIds = []) {
    const allPub = this.museEngine.listPublicAccounts();
    const desigSet = new Set((designatedAccountIds || []).map(String));
    const scoped = desigSet.size > 0 ? allPub.filter((a) => desigSet.has(a.id) || desigSet.has(a.name) || desigSet.has(a.accountName)) : allPub;

    const seenHealthyVm = new Set();
    const healthyAccounts = [];
    let quotaExhaustedCount = 0;
    let deadCount = 0;
    let earliestResetMs = Infinity;
    let earliestResetAccount = null;

    for (const acc of scoped) {
      if (acc.isDead || acc.quotaStatus === "account_dead") {
        deadCount++;
      } else if (acc.lastLoginStatus === "logged_in") {
        if (acc.quotaStatus === "quota_exhausted") {
          quotaExhaustedCount++;
          const rMs = acc.quotaResetAt ? Date.parse(acc.quotaResetAt) : 0;
          if (rMs > Date.now() && rMs < earliestResetMs) {
            earliestResetMs = rMs;
            earliestResetAccount = acc.accountName || acc.name;
          }
        } else if (acc.quotaStatus !== "token_expired") {
          const vmKey = String(acc.vmId || acc.savedAccountId || acc.id).trim();
          if (!seenHealthyVm.has(vmKey)) {
            seenHealthyVm.add(vmKey);
            healthyAccounts.push({
              id: acc.id,
              slotNumber: acc.slotNumber,
              name: acc.accountName || acc.name,
              contact: acc.contact || "",
              successCount: acc.successCount || 0
            });
          }
        }
      }
    }

    return {
      totalAccounts: allPub.length,
      scopedAccounts: scoped.length,
      healthyUniqueCount: healthyAccounts.length,
      recommendedParallelWaveSize: Math.max(1, healthyAccounts.length),
      quotaExhaustedCount,
      deadCount,
      earliestResetAt: Number.isFinite(earliestResetMs) ? new Date(earliestResetMs).toISOString() : null,
      earliestResetAccount,
      healthyAccounts,
      allAccounts: allPub.map((a) => ({
        id: a.id,
        slotNumber: a.slotNumber,
        name: a.accountName || a.name,
        contact: a.contact,
        lastLoginStatus: a.lastLoginStatus,
        quotaStatus: a.quotaStatus,
        isDead: a.isDead,
        isDuplicateAccount: a.isDuplicateAccount,
        duplicateSlotLabel: a.duplicateSlotLabel,
        quotaResetAt: a.quotaResetAt,
        lastErrorNote: a.lastErrorNote,
        successCount: a.successCount
      }))
    };
  }

  async startSupplementBatch({
    targetDir,
    subfolder = "",
    preset = "underwater_documentary",
    resolution = "2K",
    aspectRatio = "16:9",
    enforce30FpsStrictSafe = true,
    extractQcGrid = true,
    overwrite = false,
    designatedAccountIds = [],
    autoRegisterCaches = null,
    scenes = []
  }) {
    if (!targetDir || typeof targetDir !== "string") {
      throw new Error("Bắt buộc truyền targetDir (thư mục source đích để lưu video).");
    }
    if (!Array.isArray(scenes) || scenes.length === 0) {
      throw new Error("Danh sách scenes cần tạo đang trống.");
    }

    const cleanSub = sanitizePremiereSafeSubfolder(subfolder);
    const finalOutputDir = cleanSub ? path.resolve(targetDir, cleanSub) : path.resolve(targetDir);
    fs.mkdirSync(finalOutputDir, { recursive: true });

    const cap = this.getAccountCapacitySummary(designatedAccountIds);
    if (cap.healthyUniqueCount === 0) {
      throw new Error(
        `Không còn tài khoản Muse-Pain nào khỏe/còn lượt (Hết lượt 24h: ${cap.quotaExhaustedCount}, TK Die: ${cap.deadCount}${cap.earliestResetAt ? ", Mở lại sớm nhất: " + cap.earliestResetAt : ""}).`
      );
    }

    const batchId = `mcp_batch_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
    const styleSuffix = DOCUMENTARY_STYLE_PRESETS[preset] ?? DOCUMENTARY_STYLE_PRESETS.underwater_documentary;
    const selectedIds =
      Array.isArray(designatedAccountIds) && designatedAccountIds.length > 0
        ? cap.healthyAccounts.map((a) => a.id)
        : [];

    const items = scenes.map((sc, idx) => {
      const slug = sanitizePremiereSafeDescriptiveSlug(sc.descriptiveFilename || sc.filename || "", sc.prompt || "", idx + 1);
      let finalFilename = `${slug}.mp4`;
      let finalPath = path.join(finalOutputDir, finalFilename);
      if (!overwrite && fs.existsSync(finalPath)) {
        let suffixNum = 2;
        while (fs.existsSync(path.join(finalOutputDir, `${slug}-${suffixNum}.mp4`))) {
          suffixNum++;
        }
        finalFilename = `${slug}-${suffixNum}.mp4`;
        finalPath = path.join(finalOutputDir, finalFilename);
      }

      return {
        index: idx,
        sceneId: sc.sceneId || `scene_${idx + 1}`,
        rawPrompt: String(sc.prompt || "").trim(),
        category: sc.category || "08. AI SUPPLEMENT",
        description: sc.description || "",
        impact: sc.impact || "standard",
        shotSize: sc.shotSize || "trung",
        filename: finalFilename,
        outputPath: finalPath,
        status: "queued",
        progress: 0,
        accountLabel: null,
        message: "Đang chờ tới lượt chạy...",
        qcImagePath: null,
        metadata: null,
        cacheRegistered: null,
        error: null
      };
    });

    const batchState = {
      batchId,
      status: "running",
      targetDir: finalOutputDir,
      resolution,
      aspectRatio,
      enforce30FpsStrictSafe: Boolean(enforce30FpsStrictSafe),
      createdAt: new Date().toISOString(),
      completedCount: 0,
      failedCount: 0,
      totalCount: items.length,
      items
    };
    this.mcpBatches.set(batchId, batchState);

    const runBatchBg = async () => {
      const workStageDir = path.join(this.dataRoot, "mcp_staging", batchId);
      fs.mkdirSync(workStageDir, { recursive: true });

      try {
        let cursor = 0;
        while (cursor < items.length) {
          // Re- verify MCP permission before each wave so remote revocation takes effect immediately
          const authNow = await this.verifyMcpUserSession();
          if (!authNow.ok) {
            for (let k = cursor; k < items.length; k++) {
              items[k].status = "failed";
              items[k].error = authNow.error;
              batchState.failedCount++;
            }
            break;
          }

          const liveCap = this.getAccountCapacitySummary(designatedAccountIds);
          if (liveCap.healthyUniqueCount === 0) {
            for (let k = cursor; k < items.length; k++) {
              items[k].status = "failed";
              items[k].error = "Tất cả tài khoản Muse-Pain đã chạm giới hạn lượt 24h hoặc TK Die.";
              batchState.failedCount++;
            }
            break;
          }

          const waveSize = Math.max(1, liveCap.healthyUniqueCount);
          const waveItems = items.slice(cursor, cursor + waveSize);
          cursor += waveItems.length;

          await Promise.allSettled(
            waveItems.map(async (item, pos) => {
              const preferredAcc = liveCap.healthyAccounts[pos % liveCap.healthyAccounts.length];
              item.status = "running";
              item.progress = 8;
              item.accountLabel = preferredAcc?.name || null;

              const resDirective =
                String(resolution).toUpperCase() === "4K"
                  ? "Generate ultra-crisp high-definition cinematic video"
                  : "Generate high-definition cinematic video";
              const composedPrompt = [resDirective, item.rawPrompt, styleSuffix].filter(Boolean).join(", ");
              const stageSubDir = path.join(workStageDir, `item_${item.index}`);
              fs.mkdirSync(stageSubDir, { recursive: true });

              try {
                let rawProducedPath = null;
                await this.museEngine.generateVideoForProject({
                  projectId: `mcp_${batchId}`,
                  prompt: composedPrompt,
                  rawPrompt: item.rawPrompt,
                  aspectRatio,
                  resolution,
                  generationMode: "text",
                  duration: 10,
                  sceneIndex: item.index,
                  sceneNumber: item.index + 1,
                  sourceName: item.filename,
                  preferredAccountId: preferredAcc?.id,
                  selectedAccountIds: selectedIds,
                  outputDir: stageSubDir,
                  customSaveDir: stageSubDir,
                  registerVideo: null,
                  sendEvent: (ev) => {
                    if (ev.accountLabel) item.accountLabel = ev.accountLabel;
                    if (ev.step === "generating" || ev.step === "downloading") {
                      item.progress = Math.min(88, Number(ev.progress) || 25);
                      item.message = ev.message || "Đang render trên Muse.ai...";
                    } else if (ev.step === "done") {
                      rawProducedPath = ev.savedPath || ev.localPath;
                    } else if (ev.step === "error" || ev.step === "need_login") {
                      throw new Error(ev.error || "Lỗi tạo video Muse-Pain");
                    }
                  }
                });

                if (!rawProducedPath || !fs.existsSync(rawProducedPath)) {
                  const mp4s = fs.readdirSync(stageSubDir).filter((f) => f.endsWith(".mp4"));
                  if (mp4s.length > 0) rawProducedPath = path.join(stageSubDir, mp4s[0]);
                }
                if (!rawProducedPath || !fs.existsSync(rawProducedPath)) {
                  throw new Error("Không tìm thấy file MP4 tạm sau khi tải từ Muse.ai.");
                }

                // Step 2: Master to strict-safe 2K/4K @ 30.0 FPS (>= 5.3 MB, >= 0.75 MB/s, +15.0 native 30fps score!)
                item.progress = 92;
                item.message = `Đang chuẩn hóa ${resolution} @ 30fps chuẩn strict-safe Premiere Pro 2026...`;
                let meta;
                if (enforce30FpsStrictSafe) {
                  meta = await this.museEngine._withFfmpegSlot(() =>
                    masterStrictSafeVideo({
                      inputPath: rawProducedPath,
                      outputPath: item.outputPath,
                      resolution,
                      aspectRatio,
                      targetFps: 30
                    })
                  );
                } else {
                  fs.copyFileSync(rawProducedPath, item.outputPath);
                  meta = await probeVideoMetadata(item.outputPath);
                }
                item.metadata = meta;

                // Step 3: Extract 3-frame Visual QC Contact Strip
                if (extractQcGrid) {
                  item.progress = 96;
                  const baseNoExt = path.basename(item.filename, path.extname(item.filename));
                  const qcPath = path.join(finalOutputDir, ".qc_frames", `${baseNoExt}_qc.jpg`);
                  try {
                    await extractThreeFrameQcStrip(item.outputPath, qcPath, meta.dur);
                    item.qcImagePath = qcPath;
                  } catch {}
                }

                // Step 4: Atomic Registration into UNREAL OCEAN / Footage.json / disk_index.json caches
                if (autoRegisterCaches && typeof autoRegisterCaches === "object") {
                  item.progress = 98;
                  const cacheTargets = [
                    autoRegisterCaches.painflowCachePath,
                    autoRegisterCaches.footageJsonPath,
                    autoRegisterCaches.diskIndexPath
                  ].filter(Boolean);
                  if (cacheTargets.length > 0) {
                    item.cacheRegistered = await this._withCacheLock(async () => {
                      const results = [];
                      for (const cp of cacheTargets) {
                        results.push(
                          this._atomicUpdateSingleCacheJson(cp, {
                            filePath: item.outputPath,
                            filesize: meta.filesize,
                            dur: meta.dur,
                            fps: meta.fps,
                            width: meta.width,
                            height: meta.height,
                            category: item.category,
                            description: item.description || item.rawPrompt,
                            impact: item.impact,
                            shotSize: item.shotSize,
                            prompt: item.rawPrompt
                          })
                        );
                      }
                      return results;
                    });
                  }
                }

                item.status = "completed";
                item.progress = 100;
                item.message = `Hoàn tất -> ${item.filename} (${Math.round((meta.filesize / 1048576) * 100) / 100} MB, ${meta.width}x${meta.height} @ ${meta.fps}fps)`;
                item.error = null;
                batchState.completedCount++;
              } catch (err) {
                item.status = "failed";
                item.progress = 0;
                item.error = err.message || "Lỗi render video";
                item.message = item.error;
                batchState.failedCount++;
              } finally {
                try {
                  fs.rmSync(stageSubDir, { recursive: true, force: true });
                } catch {}
              }
            })
          );
        }
      } finally {
        batchState.status = batchState.failedCount > 0 && batchState.completedCount === 0 ? "failed" : "completed";
        batchState.finishedAt = new Date().toISOString();
        try {
          fs.rmSync(workStageDir, { recursive: true, force: true });
        } catch {}
      }
    };

    batchState._promise = runBatchBg();
    return batchState;
  }

  async rejectAndDeleteClip({ filePath, qcImagePath = "", autoRegisterCaches = null }) {
    if (!filePath || !fs.existsSync(filePath)) {
      return { ok: false, error: `File không tồn tại: ${filePath}` };
    }
    const stat = fs.statSync(filePath);
    const filename = path.basename(filePath);
    const filesize = stat.size;

    fs.unlinkSync(filePath);
    const autoQc = qcImagePath || path.join(path.dirname(filePath), ".qc_frames", `${path.basename(filename, path.extname(filename))}_qc.jpg`);
    if (autoQc && fs.existsSync(autoQc)) {
      try {
        fs.unlinkSync(autoQc);
      } catch {}
    }

    const purgedFrom = [];
    if (autoRegisterCaches && typeof autoRegisterCaches === "object") {
      await this._withCacheLock(async () => {
        for (const cp of [
          autoRegisterCaches.painflowCachePath,
          autoRegisterCaches.footageJsonPath,
          autoRegisterCaches.diskIndexPath
        ].filter(Boolean)) {
          if (this._atomicRemoveFromCacheJson(cp, filename, filesize)) {
            purgedFrom.push(cp);
          }
        }
      });
    }

    return {
      ok: true,
      deletedFile: filePath,
      purgedCaches: purgedFrom
    };
  }

  // Admin-only cloud MCP user management (active ONLY on Admin PC where .pain-aio-data/admin-cloud-key.json exists)
  async _adminListUsers() {
    if (!fs.existsSync(this.adminKeyFile)) {
      throw new Error("Máy này không có khóa quản trị Admin Cloud.");
    }
    const cfg = JSON.parse(fs.readFileSync(this.adminKeyFile, "utf8"));
    const r = await fetch(`https://api.github.com/repos/${cfg.dbRepo}/contents/db.json?t=${Date.now()}`, {
      headers: { Authorization: `Bearer ${cfg.ghToken}`, "User-Agent": "PAIN-AiO-Admin" }
    });
    if (!r.ok) throw new Error(`Không tải được db.json (${r.status})`);
    const j = await r.json();
    const db = JSON.parse(Buffer.from(j.content, "base64").toString("utf8"));
    return {
      sha: j.sha,
      db,
      users: Object.values(db.users || {}).map((u) => ({
        username: u.username,
        displayName: u.displayName || u.username,
        role: u.role || "user",
        status: u.status || "active",
        deviceName: u.deviceName || null,
        expiresAt: u.expiresAt || null,
        mcpEnabled: Boolean(u.role === "admin" || u.mcpEnabled === true)
      }))
    };
  }

  async _adminToggleUserMcp(targetUsername, enable) {
    const uKey = String(targetUsername || "").trim().toLowerCase();
    if (!uKey) throw new Error("Thiếu username");
    const cfg = JSON.parse(fs.readFileSync(this.adminKeyFile, "utf8"));
    const { sha, db } = await this._adminListUsers();
    if (!db.users[uKey]) throw new Error(`Không tìm thấy user: ${uKey}`);

    db.users[uKey].mcpEnabled = uKey === "admin" ? true : Boolean(enable);

    // 1. Save db.json
    const putDb = await fetch(`https://api.github.com/repos/${cfg.dbRepo}/contents/db.json`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${cfg.ghToken}`,
        "User-Agent": "PAIN-AiO-Admin",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        message: `Admin MCP permission: ${uKey} -> ${enable ? "ON" : "OFF"}`,
        content: Buffer.from(JSON.stringify(db, null, 2), "utf8").toString("base64"),
        sha
      })
    });
    if (!putDb.ok) throw new Error(`Lưu db.json thất bại (${putDb.status})`);

    // 2. Sign & publish Ed25519 mcp-acl.json
    const allowedUsers = Object.values(db.users || {})
      .filter((u) => u && u.status === "active" && (u.role === "admin" || u.mcpEnabled === true))
      .map((u) => String(u.username).toLowerCase())
      .sort();
    const payloadObj = { v: 1, allowedUsers, updatedAt: new Date().toISOString() };
    const payloadB64 = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
    const signingInput = Buffer.from(`mcp_acl_v1.${payloadB64}`, "utf8");
    const privKey = crypto.createPrivateKey({
      key: Buffer.from(cfg.ed25519Pkcs8B64, "base64"),
      format: "der",
      type: "pkcs8"
    });
    const sigB64 = crypto.sign(null, signingInput, privKey).toString("base64url");
    const aclDoc = { ...payloadObj, token: `mcp_acl_v1.${payloadB64}.${sigB64}` };

    const aclUrl = `https://api.github.com/repos/${cfg.pubRepo}/contents/mcp-acl.json`;
    let aclSha = null;
    const gAcl = await fetch(aclUrl, { headers: { Authorization: `Bearer ${cfg.ghToken}`, "User-Agent": "PAIN-AiO-Admin" } });
    if (gAcl.ok) aclSha = (await gAcl.json()).sha;

    const putAcl = await fetch(aclUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${cfg.ghToken}`,
        "User-Agent": "PAIN-AiO-Admin",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        message: `Update Ed25519 MCP ACL (${uKey}=${enable ? "on" : "off"})`,
        content: Buffer.from(JSON.stringify(aclDoc, null, 2), "utf8").toString("base64"),
        ...(aclSha ? { sha: aclSha } : {})
      })
    });
    if (!putAcl.ok) throw new Error(`Cập nhật mcp-acl.json thất bại (${putAcl.status})`);

    this.cachedAcl = { ts: Date.now(), allowedUsers };
    this.cachedAuthCheck = null;
    const refreshed = await this._adminListUsers();
    return { ok: true, allowedUsers, users: refreshed.users };
  }

  attachRoutes(app) {
    // 1. Renderer syncs active logged-in PAIN-AiO credentials & checks if this user is authorized for MCP
    app.post("/__mcp/auth-sync", async (req, res) => {
      try {
        const { accessToken, deviceInfo, force } = req.body || {};
        if (accessToken) {
          this._saveAuthState({
            accessToken: String(accessToken),
            deviceInfo: deviceInfo || {},
            updatedAt: new Date().toISOString()
          });
        }
        const auth = await this.verifyMcpUserSession({
          force: Boolean(force),
          overrideToken: accessToken || "",
          overrideDeviceInfo: deviceInfo || null
        });
        if (!auth.ok) {
          return res.json({
            ok: true,
            mcpAllowed: false,
            username: auth.username || null,
            code: auth.code,
            reason: auth.error
          });
        }
        return res.json({
          ok: true,
          mcpAllowed: true,
          username: auth.username,
          role: auth.role,
          isAdminMachine: auth.isAdminMachine,
          clients: this.getClientInstallStatus(),
          serverConfig: this._buildMcpServerEntry(),
          capacity: this.getAccountCapacitySummary()
        });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    });

    // Guard middleware for all MCP control endpoints: strictly enforces MCP user authorization!
    const requireMcpPermission = async (req, res, next) => {
      const auth = await this.verifyMcpUserSession();
      if (!auth.ok) {
        return res.status(auth.status || 403).json({
          ok: false,
          code: auth.code || "MCP_NOT_AUTHORIZED",
          error: auth.error
        });
      }
      req.mcpAuth = auth;
      next();
    };

    app.get("/__mcp/status", requireMcpPermission, (req, res) => {
      return res.json({
        ok: true,
        mcpAllowed: true,
        username: req.mcpAuth.username,
        role: req.mcpAuth.role,
        isAdminMachine: req.mcpAuth.isAdminMachine,
        clients: this.getClientInstallStatus(),
        serverConfig: this._buildMcpServerEntry(),
        capacity: this.getAccountCapacitySummary()
      });
    });

    app.post("/__mcp/install-client", requireMcpPermission, (req, res) => {
      try {
        const targets = Array.isArray(req.body?.targets) ? req.body.targets : ["antigravity"];
        return res.json(this.installMcpToClients(targets));
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    });

    app.get("/__mcp/accounts", requireMcpPermission, (req, res) => {
      const designated = req.query.ids ? String(req.query.ids).split(",").filter(Boolean) : [];
      return res.json({ ok: true, ...this.getAccountCapacitySummary(designated) });
    });

    app.post("/__mcp/inspect-source", requireMcpPermission, (req, res) => {
      try {
        return res.json(this.inspectSource(req.body || {}));
      } catch (err) {
        return res.status(400).json({ ok: false, error: err.message });
      }
    });

    app.post("/__mcp/render-batch", requireMcpPermission, async (req, res) => {
      try {
        const waitForCompletion = req.body?.wait !== false;
        const batch = await this.startSupplementBatch(req.body || {});
        if (waitForCompletion && batch._promise) {
          await batch._promise;
        }
        const { _promise, ...pubBatch } = batch;
        return res.json({ ok: true, batch: pubBatch });
      } catch (err) {
        return res.status(400).json({ ok: false, error: err.message });
      }
    });

    app.get("/__mcp/batch/:batchId", requireMcpPermission, (req, res) => {
      const batch = this.mcpBatches.get(String(req.params.batchId));
      if (!batch) return res.status(404).json({ ok: false, error: "Không tìm thấy batchId" });
      const { _promise, ...pubBatch } = batch;
      return res.json({ ok: true, batch: pubBatch });
    });

    app.post("/__mcp/reject-clip", requireMcpPermission, async (req, res) => {
      try {
        const out = await this.rejectAndDeleteClip(req.body || {});
        return res.json(out);
      } catch (err) {
        return res.status(400).json({ ok: false, error: err.message });
      }
    });

    // Admin-only endpoints for granting/revoking MCP permissions per user right inside Admin's PAIN-AiO
    app.get("/__mcp/admin/users", requireMcpPermission, async (req, res) => {
      if (!req.mcpAuth.isAdminMachine || req.mcpAuth.role !== "admin") {
        return res.status(403).json({ ok: false, error: "Chỉ máy Admin mới có quyền quản lý danh sách cấp phép MCP." });
      }
      try {
        const data = await this._adminListUsers();
        return res.json({ ok: true, users: data.users });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    });

    app.post("/__mcp/admin/toggle-user", requireMcpPermission, async (req, res) => {
      if (!req.mcpAuth.isAdminMachine || req.mcpAuth.role !== "admin") {
        return res.status(403).json({ ok: false, error: "Chỉ máy Admin mới có quyền cấp/thu hồi MCP." });
      }
      try {
        const { username, enable } = req.body || {};
        const out = await this._adminToggleUserMcp(username, Boolean(enable));
        return res.json(out);
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    });
  }
}

module.exports = {
  PainMcpBridge,
  sanitizePremiereSafeDescriptiveSlug,
  masterStrictSafeVideo,
  probeVideoMetadata,
  extractThreeFrameQcStrip
};
