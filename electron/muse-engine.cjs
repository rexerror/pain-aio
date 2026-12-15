"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const https = require("node:https");
const { execFile, spawn } = require("node:child_process");
const puppeteer = require("puppeteer-core");

function safeFilename(name, maxLen = 48) {
  const raw = String(name || "scene");
  const ext = path.extname(raw);
  const base = ext && /^\.(png|jpe?g|webp|mp4|mov|bmp|gif)$/i.test(ext) ? path.basename(raw, ext) : raw;
  const clean = base
    .replace(/[^\w\-\u00C0-\u024F\u1E00-\u1EFF]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return (clean || "scene").slice(0, maxLen);
}

function buildDeterministicFilename({ sceneNumber, sourceName, prompt }) {
  const num = Number.isFinite(Number(sceneNumber)) && Number(sceneNumber) > 0 ? Math.floor(Number(sceneNumber)) : null;
  if (!num) {
    return `muse_${Date.now()}_${crypto.randomUUID().slice(0, 6)}.mp4`;
  }
  const prefix = String(num).padStart(3, "0");
  const cleanSource = String(sourceName || "").trim();
  const isGenericSceneName = !cleanSource || /^(?:t2v_)?scene_\d+$/i.test(cleanSource);
  const cleanPromptForName = String(prompt || "")
    .replace(/^(?:Generate\s+(?:720p|1080p|2K|4K)[^,]*video|Tạo\s+video\s+(?:720p|1080p|2K|4K))\s*,\s*/i, "")
    .trim();
  const label = safeFilename(
    (!isGenericSceneName ? cleanSource : cleanPromptForName.slice(0, 38)) || `scene_${num}`,
    42
  );
  return `${prefix}_${label}.mp4`;
}

function detectFfmpegPath() {
  const bundled = path.resolve(__dirname, "..", "voice-media", "ffmpeg.exe");
  if (fs.existsSync(bundled)) return bundled;
  return "ffmpeg";
}

function openNativeFolderDialog(title = "Chọn thư mục", initialDir = "") {
  return new Promise((resolve) => {
    const safeTitle = String(title || "Chọn thư mục").replace(/'/g, "''");
    const safeInit = String(initialDir || "").replace(/'/g, "''");
    const psScript = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "[System.Windows.Forms.Application]::EnableVisualStyles();",
      "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog;",
      `$dlg.Description = '${safeTitle}';`,
      "$dlg.ShowNewFolderButton = $true;",
      safeInit ? `if (Test-Path -LiteralPath '${safeInit}') { $dlg.SelectedPath = '${safeInit}' }` : "",
      "$top = New-Object System.Windows.Forms.Form;",
      "$top.TopMost = $true;",
      "$res = $dlg.ShowDialog($top);",
      "if ($res -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.SelectedPath) }"
    ]
      .filter(Boolean)
      .join(" ");

    execFile(
      "powershell.exe",
      ["-NoProfile", "-Sta", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      { timeout: 120000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve("");
        resolve(String(stdout || "").trim());
      }
    );
  });
}

const ESSENTIAL_COOKIES = ["hatch_sess", "hatch_native_auth_device"];

// Tier 1: Unmistakable Muse system banners / tool error codes (safe to abort immediately when no video attached)
const HARD_SYSTEM_QUOTA_RE = new RegExp(
  "you['’]?ve\\s+reached\\s+your\\s+(?:daily\\s+|weekly\\s+|24[\\s\\-]*hour\\s+)?(?:video\\s+)?(?:generation\\s+|creation\\s+|usage\\s+)?limit" +
  "|upgrade\\s+now\\s+or\\s+invite\\s+friends\\s+to\\s+get\\s+more\\s+muse\\s+tokens" +
  "|upgrade\\s+now\\s+to\\s+create\\s+more\\s+videos" +
  "|your\\s+full\\s+weekly\\s+usage\\s+will\\s+reset" +
  "|no\\s+remaining\\s+usage" +
  "|video_daily_budget_exhausted|daily_budget_exhausted|video_limit_reached|quota_exceeded",
  "i"
);

// Tier 2: Natural-language agent quota explanations (checked only after generation stops with zero video output)
const AGENT_QUOTA_REPLY_RE = new RegExp(
  "(?:reached|hit|exceeded|at)\\s+(?:the\\s+|your\\s+)?(?:24[\\s\\-]*hour\\s+|daily\\s+|weekly\\s+)?(?:video\\s+)?(?:generation\\s+|creation\\s+|usage\\s+)?limit" +
  "|(?:your\\s+|the\\s+)?video\\s+(?:generation\\s+|creation\\s+|usage\\s+|tool\\s+)?limit\\s+(?:for\\s+(?:the\\s+)?(?:last|past)\\s+24|in\\s+(?:the\\s+)?(?:last|past)\\s+24|for\\s+today|has\\s+been\\s+(?:reached|hit|exceeded)|is\\s+(?:reached|exhausted|up)|was\\s+(?:reached|hit|exceeded))" +
  "|video\\s+(?:generation\\s+|creation\\s+|usage\\s+|tool\\s+)?limit[^\\n]{0,90}(?:24\\s*(?:hours?|hrs?|h\\b)|24[\\s\\-]*hour|daily|today|reset|try\\s+again)" +
  "|(?:limit\\s+for\\s+(?:the\\s+)?(?:last|past)\\s+24\\s*(?:hours?|hrs?))[^\\n]{0,70}video" +
  "|daily\\s+(?:video\\s+)?(?:generation\\s+)?limit\\s+(?:reached|hit|exceeded|is\\s+up)" +
  "|(?:can['’]?t|cannot|unable\\s+to)\\s+(?:generate|create|make|render)\\s+(?:any\\s+)?more\\s+videos?\\s+(?:today|right\\s+now|until|for\\s+(?:the\\s+next|24))" +
  "|out\\s+of\\s+(?:muse\\s+|video\\s+)?(?:credits|tokens|quota|generations)" +
  "|insufficient\\s+(?:muse\\s+|video\\s+)?(?:credits|tokens|quota)" +
  "|no\\s+more\\s+(?:muse\\s+|video\\s+)?(?:tokens|credits|generations|videos)\\s+(?:left|remaining|available)" +
  "|(?:đã\\s+)?(?:đạt|chạm|vượt|hết)\\s+(?:giới\\s+hạn|hạn\\s+mức|lượt)\\s+(?:tạo\\s+)?video\\s*(?:trong\\s+24|hàng\\s+ngày|ngày|tuần)?" +
  "|hết\\s+(?:lượt|quota|hạn\\s+mức)\\s+tạo\\s+video" +
  "|(?:视频日额度|日额度|每周额度|视频额度)(?:已用完|已经用完|不足)" +
  "|过去\\s*24\\s*小时.*(?:视频|生成).*(?:上限|额度)",
  "i"
);

const REFUSAL_RE =
  /chưa\s+làm\s+được|chưa\s+thể\s+làm|chưa\s+tạo\s+được|không\s+thể\s+tạo|unable\s+to\s+generate|cannot\s+generate|couldn'?t\s+(?:create|generate)|can'?t\s+(?:create|generate)|(?:isn'?t|not)\s+available\s+in\s+your\s+(?:country|region)|做不了|无法生成|没有尝试生成|暂无法/i;

function isHardSystemQuotaText(txt) {
  if (!txt) return false;
  return HARD_SYSTEM_QUOTA_RE.test(txt);
}

function isQuotaExhaustedText(txt) {
  if (!txt) return false;
  return HARD_SYSTEM_QUOTA_RE.test(txt) || AGENT_QUOTA_REPLY_RE.test(txt);
}

const MONTH_INDEX_MAP = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11
};

function stripBidiControls(str) {
  return String(str || "")
    .replace(/[\u2066-\u2069\u200e\u200f\u202a-\u202e]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function to24Hour(hourRaw, ampmRaw) {
  let h = parseInt(hourRaw, 10);
  if (!Number.isFinite(h)) return 0;
  const ap = String(ampmRaw || "").trim().toUpperCase();
  if (ap === "PM" && h < 12) h += 12;
  else if (ap === "AM" && h === 12) h = 0;
  return Math.max(0, Math.min(23, h));
}

function parseMuseQuotaReset(rawText, refNowMs = Date.now()) {
  const baseNow = Number.isFinite(refNowMs) && refNowMs > 0 ? refNowMs : Date.now();
  const clean = stripBidiControls(rawText);
  const isWeekly =
    /weekly\s+usage|muse\s+tokens|reached\s+your\s+usage\s+limit|upgrade\s+now\s+or\s+invite\s+friends|hạn\s+mức\s+tuần|theo\s+tuần|每周/i.test(
      clean
    );
  const quotaType = isWeekly ? "weekly_tokens" : "daily_video_24h";
  let resetMs = 0;

  // 1) "reset at 9:51 AM on Saturday, December 5" or "resets on Saturday, December 5 at 9:51 AM"
  const mAtOn = clean.match(
    /resets?\s+at\s+(\d{1,2}):(\d{2})\s*(AM|PM)?\s+on\s+(?:[A-Za-z]+,\s*)?([A-Za-z]+)\s+(\d{1,2})(?:,\s*(\d{4}))?/i
  );
  const mOnAt = !mAtOn
    ? clean.match(
        /resets?\s+on\s+(?:[A-Za-z]+,\s*)?([A-Za-z]+)\s+(\d{1,2})(?:,\s*(\d{4}))?\s+at\s+(\d{1,2}):(\d{2})\s*(AM|PM)?/i
      )
    : null;

  if (mAtOn || mOnAt) {
    const hrStr = mAtOn ? mAtOn[1] : mOnAt[4];
    const minStr = mAtOn ? mAtOn[2] : mOnAt[5];
    const apStr = mAtOn ? mAtOn[3] : mOnAt[6];
    const monStr = String(mAtOn ? mAtOn[4] : mOnAt[1] || "").toLowerCase();
    const dayNum = parseInt(mAtOn ? mAtOn[5] : mOnAt[2], 10);
    const yrExplicit = parseInt(mAtOn ? mAtOn[6] : mOnAt[3], 10);
    const monIdx = MONTH_INDEX_MAP[monStr] ?? MONTH_INDEX_MAP[monStr.slice(0, 3)];
    if (monIdx !== undefined && Number.isFinite(dayNum)) {
      const refDate = new Date(baseNow);
      const yr = Number.isFinite(yrExplicit) ? yrExplicit : refDate.getFullYear();
      const h24 = to24Hour(hrStr, apStr);
      const mins = Math.max(0, Math.min(59, parseInt(minStr, 10) || 0));
      let cand = new Date(yr, monIdx, dayNum, h24, mins, 0, 0).getTime();
      if (!Number.isFinite(yrExplicit) && cand < baseNow - 12 * 3600 * 1000) {
        cand = new Date(yr + 1, monIdx, dayNum, h24, mins, 0, 0).getTime();
      }
      if (cand > baseNow) {
        resetMs = cand;
      }
    }
  }

  // 2) Relative duration: "in 5 hours 20 minutes", "sau 6 giờ 30 phút"
  if (!resetMs) {
    const mRel = clean.match(
      /(?:resets?\s+in|try\s+again\s+in|available\s+in|thử\s+lại\s+sau|reset\s+sau|mở\s+lại\s+sau)\s+(?:(\d+)\s*(?:days?|ngày|d)\s*)?(?:(\d+)\s*(?:hours?|hrs?|giờ|tiếng|h)\s*)?(?:(\d+)\s*(?:minutes?|mins?|phút|p|m))?/i
    );
    if (mRel && (mRel[1] || mRel[2] || mRel[3])) {
      const d = parseInt(mRel[1], 10) || 0;
      const h = parseInt(mRel[2], 10) || 0;
      const m = parseInt(mRel[3], 10) || 0;
      const totalMs = (d * 86400 + h * 3600 + m * 60) * 1000;
      if (totalMs >= 5 * 60 * 1000) {
        resetMs = baseNow + totalMs;
      }
    }
  }

  // 3) Clock time without date: "resets at 9:51 AM" / "reset lúc 09:51"
  if (!resetMs) {
    const mClock = clean.match(/(?:resets?\s+at|reset\s+lúc|mở\s+lại\s+lúc)\s+(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
    if (mClock) {
      const refDate = new Date(baseNow);
      const h24 = to24Hour(mClock[1], mClock[3]);
      const mins = Math.max(0, Math.min(59, parseInt(mClock[2], 10) || 0));
      let cand = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate(), h24, mins, 0, 0).getTime();
      if (cand <= baseNow) cand += 24 * 3600 * 1000;
      resetMs = cand;
    }
  }

  // 4) Default exact Muse reset window: 7 days for weekly token limit, full 24h for rolling daily video budget
  if (!resetMs || resetMs <= baseNow) {
    resetMs = baseNow + (quotaType === "weekly_tokens" ? 7 * 24 * 3600 * 1000 : 24 * 3600 * 1000);
  }

  return {
    quotaType,
    resetAtMs: resetMs,
    quotaResetAt: new Date(resetMs).toISOString(),
    cleanSummary: clean.slice(0, 180)
  };
}

function formatDurationShortVi(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(sec / 86400);
  const hours = Math.floor((sec % 86400) / 3600);
  const mins = Math.max(1, Math.floor((sec % 3600) / 60));
  if (days > 0) return `${days} ngày ${hours} giờ`;
  if (hours > 0) return `${hours} giờ ${mins} phút`;
  return `${mins} phút`;
}

function detectChromiumPath() {
  const configured = (process.env.MUSE2API_CHROMIUM || process.env.CHROME_PATH || "").trim();
  if (configured && fs.existsSync(configured)) return configured;

  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(process.env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"),
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      return reject(err);
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function httpsRequestJson(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 12000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
          Origin: "https://muse.ai",
          Referer: "https://muse.ai/thread/new",
          "Sec-Fetch-Site": "same-origin",
          "Sec-Fetch-Mode": "cors",
          "Sec-Fetch-Dest": "empty",
          ...headers
        },
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            setCookie: res.headers["set-cookie"] || [],
            text,
            json
          });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("Request timeout"));
    });
    req.on("error", reject);
    if (body) {
      const payload = typeof body === "string" ? body : JSON.stringify(body);
      req.write(payload);
    }
    req.end();
  });
}

function isGenericMusePlaceholderName(name) {
  const s = String(name || "").trim();
  if (!s) return true;
  return /^(?:muse(?:[-\s]*pain)?|tài\s*khoản(?:\s*mới)?|chưa\s*đăng\s*nhập|account)\s*#?\d*$/i.test(s);
}

async function resolveMuseAccountProfileHttp(cookies = {}) {
  try {
    if (!cookies || !cookies.hatch_sess) return null;
    const UA =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36";
    const cur = { ...cookies };
    const buildCookieStr = (obj, excludeSess = false) =>
      Object.entries(obj)
        .filter(
          ([k, v]) => !!v && (!excludeSess || (k !== "hatch_sess" && k !== "hatch_gw" && k !== "hatch_vml"))
        )
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");

    const absorbSetCookies = (res, target) => {
      const scList = typeof res.headers?.getSetCookie === "function" ? res.headers.getSetCookie() : [];
      for (const sc of scList) {
        const nv = String(sc || "").split(";")[0];
        const eq = nv.indexOf("=");
        if (eq > 0) {
          const k = nv.slice(0, eq).trim();
          const v = nv.slice(eq + 1).trim();
          if (k && v) target[k] = v;
        }
      }
    };

    const baseHeaders = {
      "User-Agent": UA,
      Origin: "https://muse.ai",
      Referer: "https://muse.ai/",
      "Sec-Fetch-Site": "same-origin",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Dest": "empty"
    };

    // 1) Register active hatch_sess onto device token so saved_accounts[0] reflects the exact active account
    const rSave = await fetch("https://muse.ai/api/auth/save-account", {
      method: "POST",
      headers: { ...baseHeaders, Cookie: buildCookieStr(cur, false) },
      signal: AbortSignal.timeout(10000)
    });
    if (!rSave.ok) return null;
    absorbSetCookies(rSave, cur);

    // 2) Query saved_accounts in an isolated jar (excluding hatch_sess so the live session is never touched)
    const tempJar = { ...cur };
    const rRestart = await fetch("https://muse.ai/api/auth/native/restart", {
      method: "POST",
      headers: {
        ...baseHeaders,
        "Content-Type": "application/json",
        Cookie: buildCookieStr(tempJar, true)
      },
      body: "{}",
      signal: AbortSignal.timeout(10000)
    });
    if (!rRestart.ok) return null;
    absorbSetCookies(rRestart, tempJar);
    const restartJson = await rRestart.json().catch(() => null);

    let savedList = Array.isArray(restartJson?.saved_accounts) ? restartJson.saved_accounts : null;
    if (!savedList && restartJson?.csrf_token) {
      const rSaved = await fetch("https://muse.ai/api/auth/native/saved-accounts", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "Content-Type": "application/json",
          "X-Hatch-CSRF-Token": restartJson.csrf_token,
          Cookie: buildCookieStr(tempJar, true)
        },
        body: "{}",
        signal: AbortSignal.timeout(10000)
      });
      if (rSaved.ok) {
        const savedJson = await rSaved.json().catch(() => null);
        savedList = savedJson?.saved_accounts || [];
      }
    }

    const hit = Array.isArray(savedList) && savedList.length > 0 ? savedList[0] : null;
    if (!hit) return null;
    const displayName = String(hit.display_name || hit.name || "").trim();
    const contact = String(hit.contact || hit.masked_contact || hit.display_label || "").trim();
    const savedAccountId = String(hit.saved_account_id || hit.account_cuid || "").trim();
    if (!displayName && !contact) return null;
    return {
      displayName,
      contact,
      savedAccountId
    };
  } catch {
    return null;
  }
}

async function renewSessionHttp(cookies = {}, expires = {}, wakeVm = true) {
  const curCookies = { ...(cookies || {}) };
  const curExp = { ...(expires || {}) };
  const cookieHeader = Object.entries(curCookies)
    .filter(([, v]) => !!v)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");

  if (!cookieHeader) {
    throw new Error("Tài khoản Muse-Pain chưa có phiên đăng nhập.");
  }

  const r = await httpsRequestJson("https://muse.ai/api/session", {
    method: "GET",
    headers: { Cookie: cookieHeader },
    timeoutMs: 12000
  });

  if (
    r.statusCode === 401 ||
    r.statusCode === 403 ||
    (r.json && /^(?:unauthenticated|logged_out|unauthorized|banned|suspended)$/i.test(String(r.json.status || "")))
  ) {
    const err = new Error(
      `Tài khoản bị tự động đăng xuất khỏi Muse.ai (HTTP ${r.statusCode}${r.json?.status ? " · " + r.json.status : ""}).`
    );
    err.isAuthError = true;
    throw err;
  }
  if (r.statusCode !== 200 || !r.json || r.json.status !== "assigned") {
    throw new Error(`/api/session trả về HTTP ${r.statusCode} (${r.json?.status || "unknown"})`);
  }

  for (const sc of r.setCookie) {
    const parts = sc.split(";").map((s) => s.trim());
    const [nv, ...attrs] = parts;
    if (!nv || !nv.includes("=")) continue;
    const eqIdx = nv.indexOf("=");
    const k = nv.slice(0, eqIdx).trim();
    const v = nv.slice(eqIdx + 1).trim();
    if (k && v) curCookies[k] = v;
    for (const a of attrs) {
      if (/^expires=/i.test(a)) {
        const dt = Date.parse(a.slice(8).trim());
        if (Number.isFinite(dt) && dt > 0) {
          curExp[k] = Math.floor(dt / 1000);
        }
      } else if (/^max-age=/i.test(a)) {
        const ma = parseInt(a.slice(8).trim(), 10);
        if (Number.isFinite(ma) && ma > 0) {
          curExp[k] = Math.floor(Date.now() / 1000) + ma;
        }
      }
    }
  }

  const vmId = r.json.vm_id;
  const vmState = r.json.vm_state;
  let wakeOk = false;

  if (wakeVm && vmId && vmState !== "DISABLED") {
    try {
      const updatedCookieHeader = Object.entries(curCookies)
        .filter(([, v]) => !!v)
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");
      const rw = await httpsRequestJson("https://muse.ai/api/hatch/vm/wake", {
        method: "POST",
        headers: {
          Cookie: updatedCookieHeader,
          "Content-Type": "application/json"
        },
        body: {
          vm_id: vmId,
          retry_count: 0,
          connect_attempt_id: crypto.randomUUID()
        },
        timeoutMs: 8000
      });
      wakeOk = rw.statusCode === 200;
    } catch {}
  }

  return {
    ok: true,
    status: r.json.status,
    vm_id: vmId,
    vm_state: vmState,
    user: r.json.user || null,
    wake_ok: wakeOk,
    cookies: curCookies,
    cookies_exp: curExp
  };
}

function parseRequestedDurationSeconds(promptText) {
  const s = String(promptText || "");
  if (!s) return 0;
  const minMatch = s.match(/\b(\d{1,2})\s*(?:phút|phut|minutes?|mins?|分钟)\b/i);
  if (minMatch) {
    const mins = parseInt(minMatch[1], 10);
    if (mins > 0 && mins <= 5) return mins * 60;
  }
  const secMatch = s.match(/\b(\d{1,3})\s*(?:giây|giay|seconds?|secs?|s|秒)(?:\b|$)/i);
  if (secMatch) {
    const secs = parseInt(secMatch[1], 10);
    if (secs >= 4 && secs <= 180) return secs;
  }
  return 0;
}

function parseRequestedResolution(promptText, explicitResolution = "") {
  const exp = String(explicitResolution || "").trim().toLowerCase();
  if (exp === "720p" || exp === "720") {
    return null; // Native 720p: never run heavy FFmpeg 2K/4K upscaling
  }
  if (exp === "1080p" || exp === "1080" || exp === "fhd") {
    return { label: "1080p", longSide: 1920, shortSide: 1080 };
  }
  if (exp === "2k" || exp === "1440p" || exp === "qhd") {
    return { label: "2K", longSide: 2560, shortSide: 1440 };
  }
  if (exp === "4k" || exp === "2160p" || exp === "uhd") {
    return { label: "4K", longSide: 3840, shortSide: 2160 };
  }

  const s = String(promptText || "");
  if (!s) return null;

  // Find whichever resolution keyword appears FIRST (earliest position, e.g. in the prefix)
  const candidates = [
    {
      re: /\b(?:720p|(?:video|tạo\s*video|độ\s*phân\s*giải|resolution)\s*720|1280\s*[x×*]\s*720|720\s*[x×*]\s*1280)\b/i,
      res: null // 720p requested at start -> disable upscaling even if body mentions "4K"
    },
    {
      re: /\b(?:4k|2160p|uhd|ultra\s*hd|3840\s*[x×*]\s*2160|2160\s*[x×*]\s*3840)\b/i,
      res: { label: "4K", longSide: 3840, shortSide: 2160 }
    },
    {
      re: /\b(?:2k|1440p|qhd|2560\s*[x×*]\s*1440|1440\s*[x×*]\s*2560)\b/i,
      res: { label: "2K", longSide: 2560, shortSide: 1440 }
    },
    {
      re: /\b(?:1080p|full\s*hd|fhd|1920\s*[x×*]\s*1080|1080\s*[x×*]\s*1920)\b/i,
      res: { label: "1080p", longSide: 1920, shortSide: 1080 }
    }
  ];

  let bestIdx = Infinity;
  let bestRes = null;
  for (const c of candidates) {
    const m = c.re.exec(s);
    if (m && m.index < bestIdx) {
      bestIdx = m.index;
      bestRes = c.res;
    }
  }
  return bestRes;
}

function getEnglishResolutionSpec(requestedRes, isVertical) {
  if (!requestedRes) {
    return isVertical
      ? { tag: "720p HD", dim: "720x1280" }
      : { tag: "720p HD", dim: "1280x720" };
  }
  const w = isVertical ? requestedRes.shortSide : requestedRes.longSide;
  const h = isVertical ? requestedRes.longSide : requestedRes.shortSide;
  return { tag: "high-definition native", dim: `${w}x${h}`, label: requestedRes.label };
}

function buildMuseVideoPrompt({ prompt, aspectRatio = "9:16", resolution = "", duration = 0, hasRefImage = false }) {
  const userPrompt = String(prompt || "").trim();
  const ar = String(aspectRatio || "9:16").trim().toLowerCase();
  const isVertical = ["9:16", "9/16", "portrait", "竖屏", "720x1280", "1080x1920", "2160x3840"].some((k) => ar.includes(k));
  const isHorizontal = ["16:9", "16/9", "landscape", "横屏", "1280x720", "1920x1080", "3840x2160"].some((k) => ar.includes(k));
  const requestedSec = parseRequestedDurationSeconds(userPrompt) || (Number(duration) > 10 ? Number(duration) : 0);
  const requestedRes = parseRequestedResolution(userPrompt, resolution);
  const resSpec = getEnglishResolutionSpec(requestedRes, isVertical);

  const systemDirective =
    "[DIRECT VIDEO GENERATION TASK]: Ignore any stale notes in MEMORY.md or previous threads. Immediately call your native video generation tool right now and return the playable video deliverable (do not answer with conversational text only, and do not refuse due to output pixel size — generate natively with your video tool).";

  const resPhrase = !requestedRes
    ? `at ${resSpec.dim} (720p HD) resolution`
    : "with crisp high-definition quality using your native video generation tool";

  const parts = [systemDirective];
  if (isVertical) {
    if (hasRefImage) {
      parts.push(
        `Using ONLY the newly uploaded reference image attached to this message as the exact starting first frame: generate a strict 9:16 vertical portrait full-screen image-to-video ${resPhrase} with no black bars, seamlessly animating from the reference frame: ${userPrompt}`
      );
    } else {
      parts.push(
        `Brand-new text-to-video creation (do not reference any prior images or history): generate a strict 9:16 vertical portrait full-screen video ${resPhrase} with no black bars: ${userPrompt}`
      );
    }
  } else if (isHorizontal) {
    if (hasRefImage) {
      parts.push(
        `Using ONLY the newly uploaded reference image attached to this message as the exact starting first frame: generate a 16:9 widescreen landscape image-to-video ${resPhrase}, seamlessly animating from the reference frame: ${userPrompt}`
      );
    } else {
      parts.push(
        `Brand-new text-to-video creation (do not reference any prior images or history): generate a 16:9 widescreen landscape video ${resPhrase}: ${userPrompt}`
      );
    }
  } else {
    if (hasRefImage) {
      parts.push(
        `Using ONLY the newly uploaded reference image attached to this message as the exact starting first frame: generate a smooth image-to-video ${resPhrase}: ${userPrompt}`
      );
    } else {
      parts.push(
        `Brand-new text-to-video creation: generate a video ${resPhrase}: ${userPrompt}`
      );
    }
  }

  if (requestedSec > 10) {
    const numClips = Math.min(6, Math.ceil(requestedSec / 10));
    parts.push(
      `[DURATION REQUIREMENT: ${requestedSec} SECONDS]: Because a single video tool call outputs up to 10 seconds, generate ${numClips} continuous 10-second shots with consistent subject and motion, then seamlessly concatenate them using ffmpeg into one final ${requestedSec}-second .mp4 video deliverable.`
    );
  }

  return parts.join(" ");
}

function collectMuseAttachmentsInDom() {
  const list = [];
  const seenEls = new Set();
  const seenSrcs = new Set();

  const allBubbles = Array.from(document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]')).filter(
    (b) =>
      !b.closest('[data-testid*="status-panel"], [data-testid*="side-chats"]') &&
      !b.parentElement?.closest('div[class*="hatch-chat-groupable-bubble"]')
  );
  let lastUserBubble = null;
  for (const b of allBubbles) {
    const cls = b.className || "";
    const txt = (b.innerText || "").trim();
    const isUser =
      /chat-user-bubble/.test(cls) ||
      (!/hatch-agent-bubble-bg|chat-agent-bubble/.test(cls) && /^You:\s/i.test(txt));
    if (isUser) lastUserBubble = b;
  }

  function isMuseAvatarOrUiUrl(u) {
    if (!u) return false;
    const s = String(u);
    let dec = s;
    try {
      dec = decodeURIComponent(s);
    } catch {}
    const re =
      /\/videos\/avatars\/|workspace\/avatars\/|assets\/avatar|generate_avatar|video_variants|-(?:working|making_something|connecting|waiting_for_subagents|idle|resume)\.(?:mp4|webm|mov)|hatch_(?:connecting|working)|jollybot|avatar|emoji|mascot/i;
    return re.test(s) || re.test(dec);
  }

  function isAfterLastUser(el) {
    if (!el || !el.closest) return false;
    if (el.closest('[data-hatch-media-lightbox="true"], [role="dialog"], dialog, [data-hatch-video-fullscreen]')) return true;
    if (!lastUserBubble) return true;
    return Boolean(lastUserBubble.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  }

  function isExcludedChrome(el) {
    if (!el || !el.closest) return true;
    if (
      el.closest(
        '[data-testid*="status-panel"], [data-testid*="side-chats"], [data-hatch-avatar-interaction], [data-hatch-avatar-stage], [data-hatch-avatar-host], [class*="hatch-muse-charm"], [class*="status-avatar"], [class*="chat-user-bubble"]'
      )
    ) {
      return true;
    }
    // Allow elements inside Media Lightbox ([data-hatch-media-lightbox="true"] / [role="dialog"] / [data-hatch-video-fullscreen]) even if inside a dialog <header>!
    if (el.closest('[data-hatch-media-lightbox="true"], [role="dialog"], dialog, [data-hatch-video-fullscreen]')) {
      return false;
    }
    // IMPORTANT: Never exclude [class*="group/msg"] or [class*="group/message"] because Muse wraps agent video messages in .group/msg!
    if (el.closest("form, nav, aside, header")) {
      return true;
    }
    return false;
  }

  function parseCardDurationSec(el) {
    if (!el) return 0;
    const scope =
      (el.closest &&
        el.closest(
          'div[class*="hatch-chat-groupable-bubble"], [data-testid*="attachment"], [data-testid*="artifact"], [role="dialog"]'
        )) ||
      el;
    const txt = (scope.innerText || "").trim();
    if (!txt) return 0;
    const mExplicit = txt.match(
      /(?:video\s+duration|thời\s+lượng\s+video|影片長度|视频时长|مدة الفيديو)\s*[:：]?\s*(\d{1,2}):(\d{2})/i
    );
    if (mExplicit) {
      return (parseInt(mExplicit[1], 10) || 0) * 60 + (parseInt(mExplicit[2], 10) || 0);
    }
    const mBadge = txt.match(/(?:^|\n|\s)(\d{1,2}):(\d{2})(?:\s|\n|$)/);
    if (mBadge) {
      return (parseInt(mBadge[1], 10) || 0) * 60 + (parseInt(mBadge[2], 10) || 0);
    }
    return 0;
  }

  function isVideoCardContainer(el) {
    if (!el || !el.closest) return false;
    if (
      el.getAttribute?.("data-hatch-media-owner") === "avatar-layer" ||
      el.hasAttribute?.("data-hatch-avatar-layer") ||
      el.hasAttribute?.("data-hatch-avatar-slot") ||
      el.closest(
        '[data-hatch-avatar-interaction], [data-hatch-avatar-stage], [data-hatch-avatar-host], [class*="hatch-muse-charm"], [class*="status-avatar"], [aria-hidden="true"]'
      )
    ) {
      return false;
    }
    if (el.closest('[data-hatch-video-wrapper="true"], [data-hatch-media-lightbox="true"], [data-hatch-thread-media]')) {
      return true;
    }
    const scope =
      el.closest(
        '[data-hatch-video-wrapper="true"], [data-hatch-thread-media], div[class*="hatch-chat-groupable-bubble"], [data-testid*="attachment"], [data-testid*="artifact"]'
      ) || el.parentElement;
    if (!scope) return false;
    if (scope.matches && scope.matches('[data-hatch-video-wrapper="true"], [data-hatch-thread-media]')) return true;
    const txt = (scope.innerText || "").trim();
    if (/(?:video\s+duration|thời\s+lượng\s+video|影片長度|视频时长|مدة الفيديو)\s*[:：]?\s*\d{1,2}:\d{2}/i.test(txt)) {
      return true;
    }
    const btns = [scope, ...Array.from(scope.querySelectorAll("button, [role=button]"))];
    for (let i = 0; i < btns.length; i++) {
      const b = btns[i];
      if (!b || !b.getAttribute) continue;
      const lbl = [b.getAttribute("aria-label") || "", b.getAttribute("title") || "", b.innerText || ""].join(" ");
      if (
        /open\s+(?:animated\s+)?video|play\s+video|mở\s+video|phát\s+video|開啟影片|播放影片|打开视频|播放视频|فتح الفيديو|تشغيل الفيديو/i.test(
          lbl
        )
      ) {
        return true;
      }
    }
    return false;
  }

  function isAvatarVideo(v, src) {
    if (!v) return false;
    const s = String(src || "");
    const poster = v.poster || (v.getAttribute && v.getAttribute("poster")) || "";
    if (isMuseAvatarOrUiUrl(s) || isMuseAvatarOrUiUrl(poster)) return true;

    // Muse's animated avatars/mascots explicitly carry data-hatch-media-owner="avatar-layer" / data-hatch-avatar-* / aria-hidden="true"
    if (
      v.getAttribute?.("data-hatch-media-owner") === "avatar-layer" ||
      v.hasAttribute?.("data-hatch-avatar-layer") ||
      v.hasAttribute?.("data-hatch-avatar-slot") ||
      v.getAttribute("aria-hidden") === "true" ||
      (v.closest &&
        v.closest(
          '[data-hatch-avatar-interaction], [data-hatch-avatar-stage], [data-hatch-avatar-host], [class*="hatch-muse-charm"], [class*="status-avatar"], [aria-hidden="true"]'
        ))
    ) {
      return true;
    }

    // Muse mascot animations are always 480x480 square (<= 600px), whereas real generated videos are >= 720p (1280x720 / 720x1280+)
    if (v.videoWidth > 0 && v.videoHeight > 0) {
      if ((v.videoWidth === v.videoHeight && v.videoWidth <= 600) || Math.max(v.videoWidth, v.videoHeight) < 600) {
        return true;
      }
    }

    const inLightbox = !!(
      v.closest && v.closest('[data-hatch-media-lightbox="true"], [role="dialog"], dialog, [data-hatch-video-fullscreen]')
    );
    const inDeliverableWrapper = !!(
      v.closest &&
      v.closest('[data-hatch-video-wrapper="true"], [data-hatch-thread-media], [data-testid^="hatch-chat-attachment-presentation-"]')
    );
    if (!inLightbox && !inDeliverableWrapper) {
      if ((v.tabIndex === -1 || v.getAttribute("tabindex") === "-1") && !v.controls) return true;
      if (v.disablePictureInPicture && v.muted && !v.controls) return true;
    }

    let cur = v;
    for (let depth = 0; cur && depth < 7; depth++) {
      if (cur.matches && cur.matches('[data-hatch-video-wrapper="true"], [data-hatch-media-lightbox="true"]')) {
        break;
      }
      const marker = [
        cur.className && typeof cur.className === "string" ? cur.className : "",
        cur.getAttribute ? cur.getAttribute("data-testid") || "" : "",
        cur.getAttribute ? cur.getAttribute("aria-label") || "" : "",
        cur.id || ""
      ].join(" ");
      if (/landing-rebus|avatar|mascot|persona|rounded-full/i.test(marker)) return true;
      cur = cur.parentElement;
    }

    if (!inLightbox) {
      if (!isAfterLastUser(v)) return true;
      // Outside Lightbox, a real inline Muse video (<div data-hatch-video-wrapper="true">) uses showControls={false} (muted loop playsinline)!
      // Only treat <video> without controls as mascot/decorative when it is NOT inside data-hatch-video-wrapper / attachment / video card!
      const inAttachmentCard = inDeliverableWrapper || isVideoCardContainer(v);
      if (!inAttachmentCard && !v.controls && !v.hasAttribute("controls")) {
        return true;
      }
      // Outside Lightbox, real generated videos must be inside a deliverable wrapper, chat bubble, or attachment card
      if (
        !v.closest(
          '[data-hatch-video-wrapper="true"], [data-hatch-thread-media], div[class*="hatch-chat-groupable-bubble"], [data-testid^="hatch-chat-attachment-presentation-"], [data-testid*="attachment"], [data-testid*="artifact"]'
        )
      ) {
        return true;
      }
      const r = v.getBoundingClientRect();
      if (!inDeliverableWrapper && r.width > 0 && r.height > 0 && Math.max(r.width, r.height) <= 185) return true;
    }
    return false;
  }

  function getVideoSrc(v) {
    if (!v) return "";
    let s = v.currentSrc || v.src || v.getAttribute("src") || "";
    if (!s) {
      const srcEl = v.querySelector("source[src]");
      if (srcEl) s = srcEl.src || srcEl.getAttribute("src") || "";
    }
    if (v.preload === "none") {
      try {
        v.preload = "metadata";
        v.load();
      } catch {}
    }
    return s;
  }

  function isVideoUrlLike(u) {
    if (!u || isMuseAvatarOrUiUrl(u)) return false;
    let dec = u;
    try {
      dec = decodeURIComponent(u);
    } catch {}
    if (/\.(mp4|webm|mov|m4v)(?:[?#&]|$)/i.test(u) || /\.(mp4|webm|mov|m4v)(?:[?#&]|$)/i.test(dec)) return true;
    if (/\/api\/video-proxy/i.test(u)) return true;
    if (/\/api\/session\/fileserver-read/i.test(u) && /\.(mp4|webm|mov|m4v)|video/i.test(dec)) {
      return true;
    }
    return false;
  }

  function normalizeDomDeliverableUrl(raw) {
    if (!raw || typeof raw !== "string") return "";
    let s = raw.trim().replace(/\\u0026/gi, "&").replace(/\\\//g, "/");
    if (!s || /^data:/i.test(s) || isMuseAvatarOrUiUrl(s)) return "";
    if (/^sandbox:\/\//i.test(s)) {
      let p = s.slice(10).split(/[?#]/)[0] || "";
      try { p = decodeURIComponent(p); } catch {}
      p = p.replace(/^\/+/, "").replace(/\/{2,}/g, "/");
      if (/^(?:artifacts|your_files)\//i.test(p)) p = "workspace/" + p;
      if (/^workspace\/(?:artifacts|your_files|goals)\//i.test(p) && /\.(mp4|webm|mov|m4v)$/i.test(p)) {
        return "https://muse.ai/api/session/fileserver-read?path=" + encodeURIComponent(p);
      }
      return "";
    }
    const bareWs = s.match(/^(?:\/)?(workspace\/(?:artifacts|your_files|goals)\/[^\s"'<>]+\.(?:mp4|webm|mov|m4v))(?:[?#].*)?$/i);
    if (bareWs) {
      return "https://muse.ai/api/session/fileserver-read?path=" + encodeURIComponent(bareWs[1]);
    }
    if (/\/api\/session\/fileserver-read/i.test(s) || /\/api\/video-proxy/i.test(s)) {
      return s.startsWith("/") ? "https://muse.ai" + s : s;
    }
    if (/^https?:\/\//i.test(s) && /\.(mp4|webm|mov|m4v)(?:[?#&]|$)/i.test(s) && !/\/_next\/static\//i.test(s)) {
      return s;
    }
    return "";
  }

  function extractFiberDeliverableUrls(rootEl) {
    const out = [];
    if (!rootEl) return out;
    const seenUrls = new Set();
    const seenObjs = new Set();
    let visitedObjCount = 0;

    const pushCandidate = (val) => {
      if (typeof val !== "string" || val.length < 6 || val.length > 2048) return;
      if (!/(?:\.(?:mp4|webm|mov|m4v)|sandbox:\/\/|fileserver-read|video-proxy|workspace\/(?:artifacts|your_files|goals))/i.test(val)) {
        return;
      }
      const norm = normalizeDomDeliverableUrl(val);
      if (norm && !seenUrls.has(norm)) {
        seenUrls.add(norm);
        out.push(norm);
      }
    };

    const scanObj = (obj, depth) => {
      if (!obj || depth > 4 || visitedObjCount > 80) return;
      if (typeof obj === "string") {
        pushCandidate(obj);
        return;
      }
      if (typeof obj !== "object") return;
      if (seenObjs.has(obj)) return;
      if (typeof Node !== "undefined" && obj instanceof Node) return;
      if (typeof Window !== "undefined" && obj instanceof Window) return;
      seenObjs.add(obj);
      visitedObjCount += 1;

      if (Array.isArray(obj)) {
        for (let i = 0; i < Math.min(obj.length, 25); i++) {
          scanObj(obj[i], depth + 1);
        }
        return;
      }
      // If React element, inspect only its props shallowly (do not recurse _owner)
      if (obj.$$typeof && obj.props) {
        scanObj(obj.props, depth + 1);
        return;
      }
      const keys = Object.keys(obj);
      for (let i = 0; i < Math.min(keys.length, 32); i++) {
        const k = keys[i];
        if (k === "children" || k === "_owner" || k === "return" || k === "stateNode") continue;
        try {
          scanObj(obj[k], depth + 1);
        } catch {}
      }
    };

    const nodes = [
      rootEl,
      ...Array.from(rootEl.querySelectorAll("button, [role=button], a, img, video, div")).slice(0, 35)
    ];
    for (const node of nodes) {
      if (!node || visitedObjCount > 80) break;
      const ownKeys = Object.keys(node);
      for (const k of ownKeys) {
        if (k.startsWith("__reactProps$")) {
          scanObj(node[k], 0);
        } else if (k.startsWith("__reactFiber$")) {
          let fib = node[k];
          for (let step = 0; fib && step < 8 && visitedObjCount <= 80; step++) {
            if (fib.memoizedProps) scanObj(fib.memoizedProps, 0);
            if (fib.pendingProps && fib.pendingProps !== fib.memoizedProps) scanObj(fib.pendingProps, 0);
            fib = fib.return;
            if (fib && fib.stateNode instanceof Node && rootEl !== fib.stateNode && !rootEl.contains(fib.stateNode) && !fib.stateNode.contains(rootEl)) {
              break;
            }
          }
        }
      }
    }
    return out;
  }

  function addRecord(el, tid, v, img, customHref) {
    if (!el || isExcludedChrome(el) || !isAfterLastUser(el)) return;
    const tidStr = String(tid || "").toLowerCase();
    const isFiberRec = tidStr === "fiber-video";
    if (!isFiberRec) {
      if (seenEls.has(el)) return;
      seenEls.add(el);
    }
    if (customHref && isMuseAvatarOrUiUrl(customHref)) customHref = "";
    const isExplicitVideoLink = tidStr === "video-link" || isFiberRec;
    let dataUrl = "";
    if (el.getAttribute) {
      const cand =
        el.getAttribute("data-hatch-video-src") ||
        el.getAttribute("data-video-src") ||
        el.getAttribute("data-src") ||
        el.getAttribute("data-url") ||
        "";
      if (isVideoUrlLike(cand)) dataUrl = cand;
    }
    const vSrc =
      getVideoSrc(v) ||
      (isVideoUrlLike(customHref) || (isExplicitVideoLink && customHref) ? customHref : "") ||
      dataUrl;
    if (vSrc && isMuseAvatarOrUiUrl(vSrc)) return;
    let iSrc = img ? img.currentSrc || img.src || img.getAttribute("src") || "" : "";
    if (iSrc && isMuseAvatarOrUiUrl(iSrc)) iSrc = "";
    if (v && isAvatarVideo(v, vSrc)) return;
    const isVid = !!v || !!vSrc || tidStr.includes("video");
    const src = vSrc || iSrc || customHref || "";
    if (!src || seenSrcs.has(src)) return;
    seenSrcs.add(src);
    const vDur = v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    list.push({
      tid: tid || (el.getAttribute && el.getAttribute("data-testid")) || (isVid ? "video" : "image"),
      hasVideo: !!v || !!vSrc || isExplicitVideoLink,
      hasImg: !!img && !isVid,
      src,
      vSrc,
      iSrc,
      dur: vDur > 0 ? vDur : isVid ? parseCardDurationSec(el) : 0,
      w: v ? v.videoWidth || 0 : img ? img.naturalWidth || 0 : 0,
      h: v ? v.videoHeight || 0 : img ? img.naturalHeight || 0 : 0
    });
  }

  // 1) Explicit deliverable video wrappers, attachment / fullscreen / lightbox containers
  document
    .querySelectorAll(
      '[data-hatch-video-wrapper="true"], [data-hatch-thread-media], [data-hatch-media-lightbox="true"], [data-testid^="hatch-chat-attachment-presentation-"], [data-hatch-video-fullscreen], [data-testid*="attachment"], [data-testid*="artifact"]'
    )
    .forEach((a) => {
      if (isExcludedChrome(a) || !isAfterLastUser(a)) return;
      const v = a.querySelector("video") || (a.tagName === "VIDEO" ? a : null);
      const img = !v && !isVideoCardContainer(a) ? a.querySelector("img") || (a.tagName === "IMG" ? a : null) : null;
      const lnk = a.querySelector("a[href]");
      addRecord(a, a.getAttribute("data-testid") || "attachment", v, img, lnk ? lnk.href : "");
    });

  // 2) Deliverable <video> elements in the main chat thread & open Media Lightbox
  document.querySelectorAll("video").forEach((v) => {
    if (isExcludedChrome(v)) return;
    const vSrc = getVideoSrc(v);
    if (isAvatarVideo(v, vSrc)) return;
    addRecord(v.parentElement || v, "chat-video", v, null, "");
  });

  // 3) Downloadable video links (<a href="...mp4">, <a download href="blob:...">, or /api/session/fileserver-read)
  document.querySelectorAll("a[href]").forEach((a) => {
    if (isExcludedChrome(a) || !isAfterLastUser(a)) return;
    const href = a.href || a.getAttribute("href") || "";
    if (isMuseAvatarOrUiUrl(href)) return;
    if (
      isVideoUrlLike(href) ||
      (a.hasAttribute("download") &&
        (/mp4|webm|mov|video/i.test(href + " " + (a.getAttribute("download") || "")) || /^blob:/i.test(href)))
    ) {
      addRecord(a, "video-link", null, null, href);
    }
  });

  // 4) Extract deliverable video URLs directly from React Fiber props on lazy video / .mp4 cards
  document
    .querySelectorAll(
      'div[class*="hatch-chat-groupable-bubble"], [data-testid^="hatch-chat-attachment-presentation-"], [data-testid*="attachment"], [data-testid*="artifact"]'
    )
    .forEach((b) => {
      if (isExcludedChrome(b) || !isAfterLastUser(b)) return;
      const bTxt = b.innerText || "";
      if (!isVideoCardContainer(b) && !/\b[\w.-]+\.(?:mp4|webm|mov|m4v)\b/i.test(bTxt)) return;
      const fiberUrls = extractFiberDeliverableUrls(b);
      for (const fu of fiberUrls) {
        if (fu && !seenSrcs.has(fu)) {
          addRecord(b, "fiber-video", null, null, fu);
        }
      }
    });

  // 5) Agent bubble images (for static-image modality detection — NEVER count poster thumbnails inside video cards!)
  document
    .querySelectorAll(
      'div[class*="hatch-agent-bubble-bg"] img, div[class*="chat-agent-bubble"] img, div[class*="hatch-chat-groupable-bubble"] img'
    )
    .forEach((img) => {
      if (isExcludedChrome(img) || !isAfterLastUser(img) || isVideoCardContainer(img)) return;
      const s = img.currentSrc || img.src || "";
      if (s && !isMuseAvatarOrUiUrl(s) && !/logo|icon/i.test(s)) {
        addRecord(img.parentElement || img, "agent-image", null, img, "");
      }
    });

  return list;
}

class MusePainEngine {
  constructor(userDataDir) {
    this.userDataDir = path.resolve(userDataDir);
    this.accountsFile = path.join(this.userDataDir, "muse-accounts.json");
    this.profilesRoot = path.join(this.userDataDir, "accounts", "muse");
    fs.mkdirSync(this.profilesRoot, { recursive: true });

    this.loginBrowsers = new Map(); // accountId -> { browser, page }
    this.headlessBrowser = null;
    this.headlessLaunchPromise = null;
    this.lastSendTsByAccount = new Map();
    this.accountSendQueues = new Map(); // accountId -> Promise chain (serialized prompt submission)
    this.accountTaskQueues = new Map(); // accountId -> Promise chain (1 active scene per cloud VM)
    this.accountRenewQueues = new Map(); // accountId -> Promise chain
    this.activeNavCount = 0;
    this.navWaiters = [];
    this.activeFfmpegCount = 0;
    this.ffmpegWaiters = [];
    this.accountLastRenewTs = new Map(); // accountId -> timestamp
    this.accountActiveCounts = new Map(); // accountId -> active task count
    this.accountLastUsed = new Map(); // accountId -> timestamp
    this.accountQuotaCooldownUntil = new Map(); // accountId -> timestamp
    this.projectTasks = new Map(); // projectId -> Map(sceneKey -> taskState)
    this.activeActivities = new Map(); // accountId -> { accountId, provider: "muse", kind: "video", count }
    this.refreshedLeaseCache = new Map(); // token:binding -> { lease, leaseExpiresAt, claims, exp }
    this.refreshedLeaseInflight = new Map(); // token:binding -> Promise
    this.saveDirsFile = path.join(this.userDataDir, "muse-save-dirs.json");
    this.customSaveDirs = this._loadSaveDirs();
    this.accounts = this._loadOrSeedAccounts();

    // Non-blocking startup account profile name resolution + token health verification
    setTimeout(() => {
      this._verifyAllAccountsSessionBg().catch(() => {});
    }, 600);
  }

  async _syncAccountProfileIdentity(account, { force = false } = {}) {
    if (!account || !account.cookies?.hatch_sess) return false;
    const needsName = force || !account.accountName || isGenericMusePlaceholderName(account.name);
    if (!needsName) return false;

    const prof = await resolveMuseAccountProfileHttp(account.cookies);
    if (!prof) return false;

    const prevSavedId = account.savedAccountId || "";
    const switchedIdentity = !!(prevSavedId && prof.savedAccountId && prevSavedId !== prof.savedAccountId);
    const resolvedName = prof.displayName || (prof.contact && !prof.contact.includes("*") ? prof.contact : "");

    let changed = false;
    if (resolvedName && account.accountName !== resolvedName) {
      account.accountName = resolvedName;
      changed = true;
    }
    if (prof.contact && account.contact !== prof.contact) {
      account.contact = prof.contact;
      changed = true;
    }
    if (prof.savedAccountId && account.savedAccountId !== prof.savedAccountId) {
      account.savedAccountId = prof.savedAccountId;
      changed = true;
    }
    // Only set acc.email if contact is unmasked (so AccountManager's `acc.email || acc.name` shows the real full name instead of `k***@h***.skin`)
    if (prof.contact && prof.contact.includes("@") && !prof.contact.includes("*") && account.email !== prof.contact) {
      account.email = prof.contact;
      changed = true;
    }
    if (
      resolvedName &&
      (!account.customNamed || isGenericMusePlaceholderName(account.name) || switchedIdentity) &&
      account.name !== resolvedName
    ) {
      account.name = resolvedName;
      account.customNamed = false;
      changed = true;
    }
    if (changed) {
      account.updatedAt = new Date().toISOString();
      this._saveAccounts();
    }
    return changed;
  }

  async _verifyAllAccountsSessionBg() {
    // 1) Resolve all real Muse account names concurrently right on startup so UI immediately shows real names instead of placeholders
    await Promise.allSettled(
      this.accounts.map((acc) => {
        if (ESSENTIAL_COOKIES.every((k) => !!acc.cookies?.[k])) {
          return this._syncAccountProfileIdentity(acc);
        }
        return Promise.resolve();
      })
    );
    // 2) Verify session & token health sequentially
    for (const acc of this.accounts) {
      if (acc.lastLoginStatus === "logged_in" && ESSENTIAL_COOKIES.every((k) => !!acc.cookies?.[k])) {
        await this._renewAccountSessionSafe(acc).catch(() => {});
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }

  _getAccountResetMs(account) {
    if (!account) return 0;
    if (account.quotaResetAt) {
      const parsed = Date.parse(account.quotaResetAt);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    if (account.quotaExhaustedAt) {
      const exMs = Date.parse(account.quotaExhaustedAt);
      if (Number.isFinite(exMs) && exMs > 0) {
        const info = parseMuseQuotaReset(account.quotaMessage || "", exMs);
        return info.resetAtMs;
      }
    }
    const memCool = this.accountQuotaCooldownUntil.get(account.id) || 0;
    return memCool > 0 ? memCool : 0;
  }

  _isAccountQuotaActive(account, nowMs = Date.now()) {
    if (!account) return false;
    if (account.quotaStatus === "quota_exhausted") {
      const resetMs = this._getAccountResetMs(account);
      if (resetMs > nowMs) return true;
      return false;
    }
    const memCool = this.accountQuotaCooldownUntil.get(account.id) || 0;
    return memCool > nowMs;
  }

  _getSiblingSameIdentityAccounts(account) {
    if (!account) return [];
    const vmKey = String(account.vmId || "").trim();
    const savedKey = String(account.savedAccountId || "").trim();
    if (!vmKey && !savedKey) return [account];
    return this.accounts.filter((a) => {
      if (a.id === account.id) return true;
      if (vmKey && a.vmId && String(a.vmId).trim() === vmKey) return true;
      if (savedKey && a.savedAccountId && String(a.savedAccountId).trim() === savedKey) return true;
      return false;
    });
  }

  _markAccountDead(account, reason = "Tài khoản bị tự động đăng xuất khỏi Muse.ai", sceneNum = null) {
    if (!account) return;
    const nowIso = new Date().toISOString();
    const cleanReason = stripBidiControls(String(reason || "Bị tự động đăng xuất khỏi Muse.ai"))
      .replace(/^TK\s*Die\s*[:—\-]\s*/i, "")
      .slice(0, 150);
    const scenePrefix = sceneNum ? `[Cảnh #${sceneNum}] ` : "";
    const siblings = this._getSiblingSameIdentityAccounts(account);
    for (const target of siblings) {
      this.accountQuotaCooldownUntil.delete(target.id);
      target.hadLoggedIn = true;
      target.isDead = true;
      target.quotaStatus = "account_dead";
      target.quotaType = null;
      target.quotaResetAt = null;
      target.quotaExhaustedAt = null;
      target.lastLoginStatus = "logged_out";
      target.quotaMessage = `TK Die — ${cleanReason}`;
      target.lastErrorNote = `${scenePrefix}TK Die: ${cleanReason}`.slice(0, 180);
      target.lastErrorAt = nowIso;
      target.updatedAt = nowIso;
    }
    this._saveAccounts();
  }

  _recordAccountErrorNote(account, noteText, sceneNum = null) {
    if (!account || !noteText) return;
    const nowIso = new Date().toISOString();
    const accLbl = account.accountName || account.email || account.name || "";
    let clean = stripBidiControls(String(noteText));
    if (accLbl) {
      const esc = accLbl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      clean = clean.replace(new RegExp(`^(?:\\[\\s*(?:TK:\\s*)?${esc}\\s*\\]\\s*|Tài\\s+khoản\\s+${esc}\\s+)`, "i"), "");
    }
    const scenePrefix = sceneNum ? `[Cảnh #${sceneNum}] ` : "";
    account.lastErrorNote = `${scenePrefix}${clean}`.slice(0, 180);
    account.lastErrorAt = nowIso;
    this._saveAccounts();
  }

  _markAccountQuotaExhausted(account, rawText, nowMs = Date.now(), sceneNum = null) {
    if (!account) return;
    const info = parseMuseQuotaReset(rawText, nowMs);
    const exIso = new Date(nowMs).toISOString();
    const msg =
      (info.quotaType === "weekly_tokens" ? "Hết Token tuần: " : "Hết giới hạn video 24h: ") +
      (info.cleanSummary || "Hết lượt tạo video").slice(0, 140);
    const scenePrefix = sceneNum ? `[Cảnh #${sceneNum}] ` : "";
    const siblings = this._getSiblingSameIdentityAccounts(account);
    for (const target of siblings) {
      target.quotaStatus = "quota_exhausted";
      target.quotaType = info.quotaType;
      target.quotaExhaustedAt = exIso;
      target.quotaResetAt = info.quotaResetAt;
      target.quotaMessage = msg;
      target.lastErrorNote = `${scenePrefix}${msg}`.slice(0, 180);
      target.lastErrorAt = exIso;
      this.accountQuotaCooldownUntil.set(target.id, info.resetAtMs);
    }
    this._saveAccounts();
  }

  _clearAccountQuota(account) {
    if (!account) return;
    const siblings = this._getSiblingSameIdentityAccounts(account);
    for (const target of siblings) {
      this.accountQuotaCooldownUntil.delete(target.id);
      if (!target.isDead && target.quotaStatus !== "account_dead") {
        target.quotaStatus = "ok";
        target.quotaMessage = null;
      }
      target.quotaType = null;
      target.quotaExhaustedAt = null;
      target.quotaResetAt = null;
      target.lastErrorNote = null;
      target.lastErrorAt = null;
    }
  }

  async _renewAccountSessionSafe(account) {
    if (!account || !account.id) return;
    const key = account.id;
    const prev = this.accountRenewQueues.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    this.accountRenewQueues.set(key, prev.then(() => gate, () => gate));
    await prev.catch(() => {});
    try {
      const now = Date.now();
      const lastRenew = this.accountLastRenewTs.get(key) || 0;
      if (now - lastRenew < 10 * 60 * 1000) {
        return;
      }
      const renewed = await renewSessionHttp(account.cookies, account.cookies_exp, true);
      if (renewed.cookies) account.cookies = { ...(account.cookies || {}), ...renewed.cookies };
      if (renewed.cookies_exp) account.cookies_exp = { ...(account.cookies_exp || {}), ...renewed.cookies_exp };
      if (renewed.vm_id) account.vmId = renewed.vm_id;
      account.hadLoggedIn = true;
      account.isDead = false;
      if (account.quotaStatus === "token_expired" || account.quotaStatus === "account_dead") {
        account.quotaStatus = "ok";
        account.quotaMessage = null;
      }
      this.accountLastRenewTs.set(key, Date.now());
      this._saveAccounts();
      if (!account.accountName || isGenericMusePlaceholderName(account.name)) {
        await this._syncAccountProfileIdentity(account).catch(() => {});
      }
    } catch (err) {
      if (err && err.isAuthError) {
        this._markAccountDead(account, err.message || "Phiên đăng nhập bị tự động đăng xuất / khóa");
      }
    } finally {
      release();
    }
  }

  async _withAccountSendLock(accountId, fn) {
    const key = accountId || "_default";
    const prev = this.accountSendQueues.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    this.accountSendQueues.set(key, prev.then(() => gate, () => gate));
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async _withAccountTaskLock(accountId, fn) {
    const key = accountId || "_default";
    const prev = this.accountTaskQueues.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    this.accountTaskQueues.set(key, prev.then(() => gate, () => gate));
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async _withNavigationSlot(fn, maxConcurrent = 4) {
    if (this.activeNavCount >= maxConcurrent) {
      await new Promise((resolve) => this.navWaiters.push(resolve));
    }
    this.activeNavCount += 1;
    try {
      await new Promise((r) => setTimeout(r, 350));
      return await fn();
    } finally {
      this.activeNavCount = Math.max(0, this.activeNavCount - 1);
      const next = this.navWaiters.shift();
      if (next) next();
    }
  }

  async _withFfmpegSlot(fn, maxConcurrent = 2) {
    if (this.activeFfmpegCount >= maxConcurrent) {
      await new Promise((resolve) => this.ffmpegWaiters.push(resolve));
    }
    this.activeFfmpegCount += 1;
    try {
      return await fn();
    } finally {
      this.activeFfmpegCount = Math.max(0, this.activeFfmpegCount - 1);
      const next = this.ffmpegWaiters.shift();
      if (next) next();
    }
  }

  _loadSaveDirs() {
    try {
      if (fs.existsSync(this.saveDirsFile)) {
        const raw = JSON.parse(fs.readFileSync(this.saveDirsFile, "utf8"));
        if (raw && typeof raw === "object") return raw;
      }
    } catch {}
    return {};
  }

  _persistSaveDirs() {
    try {
      fs.writeFileSync(this.saveDirsFile, JSON.stringify(this.customSaveDirs, null, 2), "utf8");
    } catch {}
  }

  getActiveSaveDir(projectId, defaultDir) {
    const custom = this.customSaveDirs?.[projectId] || this.customSaveDirs?.["*"] || "";
    if (custom) {
      try {
        fs.mkdirSync(custom, { recursive: true });
        return custom;
      } catch {}
    }
    try {
      fs.mkdirSync(defaultDir, { recursive: true });
    } catch {}
    return defaultDir;
  }

  setCustomSaveDir(projectId, customDir) {
    if (!customDir) {
      delete this.customSaveDirs[projectId];
    } else {
      fs.mkdirSync(customDir, { recursive: true });
      this.customSaveDirs[projectId] = path.resolve(customDir);
    }
    this._persistSaveDirs();
  }

  _loadOrSeedAccounts() {
    try {
      if (fs.existsSync(this.accountsFile)) {
        const raw = JSON.parse(fs.readFileSync(this.accountsFile, "utf8"));
        if (Array.isArray(raw) && raw.length > 0) {
          return this._normalizeAccounts(raw);
        }
      }
    } catch {}

    const seeded = [];
    if (seeded.length === 0) {
      const id = `muse_${crypto.randomUUID()}`;
      const profileDir = path.join(this.profilesRoot, id);
      fs.mkdirSync(profileDir, { recursive: true });
      const nowIso = new Date().toISOString();
      seeded.push({
        id,
        provider: "muse",
        name: "Tài khoản 1",
        accountName: "",
        contact: "",
        email: "",
        profileDir,
        active: true,
        createdAt: nowIso,
        updatedAt: nowIso,
        lastLoginStatus: "logged_out",
        cookies: {},
        cookies_exp: {}
      });
    }

    const normalized = this._normalizeAccounts(seeded);
    this._saveAccounts(normalized);
    return normalized;
  }

  _normalizeAccounts(list) {
    const nowMs = Date.now();
    const out = (list || []).map((a, idx) => {
      const id = a.id && String(a.id).startsWith("muse_") ? a.id : `muse_${crypto.randomUUID()}`;
      const profileDir = path.join(this.profilesRoot, id);
      fs.mkdirSync(profileDir, { recursive: true });

      let quotaStatus = a.quotaStatus || "ok";
      let quotaType = a.quotaType || null;
      let quotaMessage = a.quotaMessage || null;
      let quotaExhaustedAt = a.quotaExhaustedAt || null;
      let quotaResetAt = a.quotaResetAt || null;

      if (quotaStatus === "quota_exhausted") {
        let resetMs = quotaResetAt ? Date.parse(quotaResetAt) : 0;
        if (!Number.isFinite(resetMs) || resetMs <= 0) {
          const exMs = quotaExhaustedAt ? Date.parse(quotaExhaustedAt) : nowMs;
          const info = parseMuseQuotaReset(quotaMessage || "", Number.isFinite(exMs) ? exMs : nowMs);
          resetMs = info.resetAtMs;
          quotaType = quotaType || info.quotaType;
          quotaResetAt = info.quotaResetAt;
        }
        if (resetMs > nowMs) {
          this.accountQuotaCooldownUntil.set(id, resetMs);
        } else {
          // Quota reset window has genuinely passed -> unlock automatically
          quotaStatus = "ok";
          quotaType = null;
          quotaMessage = null;
          quotaExhaustedAt = null;
          quotaResetAt = null;
          this.accountQuotaCooldownUntil.delete(id);
        }
      }

      const rawName = String(a.name || "").trim();
      const resolvedAccName = String(a.accountName || "").trim();
      const effectiveName =
        resolvedAccName && (!a.customNamed || isGenericMusePlaceholderName(rawName))
          ? resolvedAccName
          : !rawName || (/^Muse-Pain\s+\d+$/i.test(rawName) && a.lastLoginStatus !== "logged_in")
            ? `Tài khoản ${idx + 1}`
            : rawName;

      const hasEssential = ESSENTIAL_COOKIES.every((k) => !!a.cookies?.[k]);
      const hadLoggedIn = Boolean(
        a.hadLoggedIn ||
          a.isDead ||
          quotaStatus === "account_dead" ||
          quotaStatus === "token_expired" ||
          a.lastLoginStatus === "logged_in" ||
          resolvedAccName ||
          a.vmId ||
          a.savedAccountId ||
          a.contact ||
          a.email ||
          Number(a.successCount) > 0 ||
          hasEssential
      );
      let isDead = Boolean(a.isDead || quotaStatus === "account_dead");
      let lastLoginStatus = a.lastLoginStatus || "logged_out";

      if (
        hadLoggedIn &&
        lastLoginStatus !== "checking" &&
        (isDead ||
          quotaStatus === "token_expired" ||
          (lastLoginStatus === "logged_out" && !hasEssential))
      ) {
        isDead = true;
        quotaStatus = "account_dead";
        lastLoginStatus = "logged_out";
        quotaMessage = quotaMessage || "TK Die — Tài khoản đã bị tự động đăng xuất khỏi Muse.ai";
      }

      return {
        id,
        provider: "muse",
        name: effectiveName,
        accountName: resolvedAccName,
        contact: a.contact || "",
        savedAccountId: a.savedAccountId || "",
        customNamed: !!a.customNamed,
        email: a.email && !String(a.email).includes("*") ? a.email : "",
        vmId: a.vmId || null,
        profileDir,
        active: !!a.active,
        createdAt: a.createdAt || new Date().toISOString(),
        updatedAt: a.updatedAt || new Date().toISOString(),
        hadLoggedIn,
        isDead,
        lastLoginStatus,
        quotaStatus,
        quotaType,
        quotaMessage,
        quotaExhaustedAt,
        quotaResetAt,
        lastErrorNote: a.lastErrorNote || null,
        lastErrorAt: a.lastErrorAt || null,
        successCount: Number(a.successCount) || 0,
        cookies: a.cookies || {},
        cookies_exp: a.cookies_exp || {}
      };
    });
    if (out.length > 0 && !out.some((a) => a.active)) {
      out[0].active = true;
    }
    return out;
  }

  _saveAccounts(list = this.accounts) {
    this.accounts = list;
    const tmp = `${this.accountsFile}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.accounts, null, 2), "utf8");
      fs.renameSync(tmp, this.accountsFile);
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
    }
  }

  listPublicAccounts() {
    const nowMs = Date.now();
    let needsSave = false;

    // Detect duplicate slots logged into the exact same Meta/Muse identity (vmId or savedAccountId)
    const identityGroups = new Map();
    this.accounts.forEach((acc, slotIdx) => {
      const idKey = String(acc.vmId || acc.savedAccountId || "").trim();
      if (!idKey) return;
      if (!identityGroups.has(idKey)) identityGroups.set(idKey, []);
      identityGroups.get(idKey).push({ id: acc.id, slotNum: slotIdx + 1 });
    });

    const list = this.accounts.map((acc, slotIdx) => {
      const { cookies, cookies_exp, ...pub } = acc;
      let quotaStatus = pub.quotaStatus || "ok";
      let quotaType = pub.quotaType || null;
      let quotaMessage = pub.quotaMessage || null;
      let quotaResetAt = pub.quotaResetAt || null;
      let quotaRemainingMs = 0;
      let isDead = Boolean(pub.isDead || quotaStatus === "account_dead");
      let lastLoginStatus = pub.lastLoginStatus || "logged_out";
      const hasOpenLoginWin = this.loginBrowsers.has(pub.id);

      if (quotaStatus === "quota_exhausted" && !isDead) {
        const resetMs = this._getAccountResetMs(acc);
        if (resetMs > nowMs) {
          quotaRemainingMs = resetMs - nowMs;
          quotaResetAt = new Date(resetMs).toISOString();
          if (!acc.quotaResetAt) {
            acc.quotaResetAt = quotaResetAt;
            needsSave = true;
          }
        } else {
          // Exact reset deadline reached -> unlock back to ok and persist!
          this._clearAccountQuota(acc);
          quotaStatus = "ok";
          quotaType = null;
          quotaMessage = null;
          quotaResetAt = null;
          quotaRemainingMs = 0;
          needsSave = true;
        }
      }

      // Check if hatch_sess cookie expiration timestamp has passed or session was auto-logged-out
      const sessExpSec = Number(cookies_exp?.hatch_sess) || 0;
      const hasSessCookie = !!(cookies && cookies.hatch_sess);
      const hadLoggedIn = Boolean(
        pub.hadLoggedIn ||
          isDead ||
          lastLoginStatus === "logged_in" ||
          pub.accountName ||
          pub.vmId ||
          pub.savedAccountId ||
          Number(pub.successCount) > 0 ||
          hasSessCookie
      );

      if (!hasOpenLoginWin && lastLoginStatus !== "checking") {
        if (hadLoggedIn && (!hasSessCookie || (sessExpSec > 0 && sessExpSec * 1000 < nowMs) || quotaStatus === "token_expired")) {
          isDead = true;
          quotaStatus = "account_dead";
          lastLoginStatus = "logged_out";
          quotaMessage =
            sessExpSec > 0 && sessExpSec * 1000 < nowMs
              ? "TK Die — Phiên đăng nhập đã hết hạn / bị đăng xuất"
              : quotaMessage && quotaMessage.startsWith("TK Die")
                ? quotaMessage
                : "TK Die — Tài khoản đã bị tự động đăng xuất khỏi Muse.ai";
          if (!acc.isDead || acc.quotaStatus !== "account_dead" || acc.lastLoginStatus !== "logged_out") {
            acc.hadLoggedIn = true;
            acc.isDead = true;
            acc.quotaStatus = "account_dead";
            acc.lastLoginStatus = "logged_out";
            acc.quotaMessage = quotaMessage;
            acc.lastErrorNote = acc.lastErrorNote || quotaMessage;
            needsSave = true;
          }
        } else if (isDead) {
          quotaStatus = "account_dead";
          lastLoginStatus = "logged_out";
          quotaMessage = quotaMessage || "TK Die — Tài khoản đã bị tự động đăng xuất khỏi Muse.ai";
        }
      }

      const cooldownUntil = this.accountQuotaCooldownUntil.get(pub.id) || 0;
      if (!isDead && cooldownUntil > nowMs && quotaStatus === "ok") {
        quotaStatus = "quota_exhausted";
        quotaRemainingMs = cooldownUntil - nowMs;
        quotaResetAt = new Date(cooldownUntil).toISOString();
        quotaMessage = quotaMessage || "Hết lượt tạo video (Hết Quota)";
      }

      const idKey = String(pub.vmId || pub.savedAccountId || "").trim();
      const dupGroup = idKey ? identityGroups.get(idKey) : null;
      const isDuplicateAccount = Boolean(dupGroup && dupGroup.length > 1);
      const otherSlots = isDuplicateAccount
        ? dupGroup.filter((x) => x.id !== pub.id).map((x) => `#${x.slotNum}`)
        : [];
      const duplicateSlotLabel = isDuplicateAccount ? `Trùng TK (Ô ${otherSlots.join(", ")})` : null;

      const lockKey = idKey || pub.id;
      return {
        ...pub,
        provider: "muse",
        slotNumber: slotIdx + 1,
        hadLoggedIn,
        isDead,
        lastLoginStatus,
        quotaStatus,
        quotaType,
        quotaMessage,
        quotaResetAt,
        quotaRemainingMs,
        isDuplicateAccount,
        duplicateSlotLabel,
        lastErrorNote: acc.lastErrorNote || null,
        lastErrorAt: acc.lastErrorAt || null,
        activeTaskCount: this.accountActiveCounts.get(lockKey) || this.accountActiveCounts.get(pub.id) || 0
      };
    });

    if (needsSave) {
      try {
        this._saveAccounts();
      } catch {}
    }
    return list;
  }

  getAccount(id) {
    return this.accounts.find((a) => a.id === id) || null;
  }

  getActiveAccount() {
    return this.accounts.find((a) => a.active) || this.accounts[0] || null;
  }

  getProviderState() {
    const active = this.getActiveAccount();
    const hasLoginBrowser = active ? this.loginBrowsers.has(active.id) : false;
    return {
      connected: hasLoginBrowser || !!this.headlessBrowser,
      isLaunching: false,
      hasPage: hasLoginBrowser,
      background: !hasLoginBrowser,
      activeAccountId: active?.id || null,
      activeAccountName: active?.name || null,
      activeAccountEmail: active?.email || null,
      activeProfileDir: active?.profileDir || null,
      sessionAccountId: active?.id || null,
      proxyServer: null,
      urbanVpnProxy: null,
      runtime: {
        useEmbeddedBrowser: false,
        useExternalBrowserHide: false
      }
    };
  }

  createAccount(customName) {
    const nextIdx = this.accounts.length + 1;
    const id = `muse_${crypto.randomUUID()}`;
    const profileDir = path.join(this.profilesRoot, id);
    fs.mkdirSync(profileDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const trimmedCustom = (customName || "").trim();
    const acc = {
      id,
      provider: "muse",
      name: trimmedCustom || `Tài khoản ${nextIdx}`,
      accountName: "",
      contact: "",
      savedAccountId: "",
      customNamed: !!(trimmedCustom && !isGenericMusePlaceholderName(trimmedCustom)),
      email: "",
      profileDir,
      active: this.accounts.length === 0,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastLoginStatus: "logged_out",
      cookies: {},
      cookies_exp: {}
    };
    this.accounts.push(acc);
    this._saveAccounts();
    const { cookies, cookies_exp, ...pub } = acc;
    return pub;
  }

  activateAccount(id) {
    const target = this.getAccount(id);
    if (!target) throw new Error("Không tìm thấy tài khoản Muse-Pain");
    const nowIso = new Date().toISOString();
    for (const a of this.accounts) {
      a.active = a.id === id;
      a.updatedAt = nowIso;
    }
    this._saveAccounts();
    const { cookies, cookies_exp, ...pub } = target;
    return pub;
  }

  renameAccount(id, newName) {
    const target = this.getAccount(id);
    if (!target) throw new Error("Không tìm thấy tài khoản");
    const clean = String(newName || "").trim();
    if (clean) {
      target.name = clean;
      target.customNamed = !isGenericMusePlaceholderName(clean) && clean !== target.accountName;
    }
    target.updatedAt = new Date().toISOString();
    this._saveAccounts();
    const { cookies, cookies_exp, ...pub } = target;
    return pub;
  }

  async deleteAccount(id) {
    const target = this.getAccount(id);
    if (!target) throw new Error("Không tìm thấy tài khoản");
    await this.closeLoginBrowser(id).catch(() => {});
    this.accounts = this.accounts.filter((a) => a.id !== id);
    if (this.accounts.length === 0) {
      this.createAccount("Tài khoản 1");
    } else if (!this.accounts.some((a) => a.active)) {
      this.accounts[0].active = true;
    }
    this._saveAccounts();
    try {
      fs.rmSync(target.profileDir, { recursive: true, force: true });
    } catch {}
    return this.listPublicAccounts();
  }

  async _applyCookiesToPage(page, cookies = {}, expires = {}) {
    if (!cookies || Object.keys(cookies).length === 0) return;
    const client = await page.target().createCDPSession();
    try {
      await client.send("Network.clearBrowserCookies").catch(() => {});
      const nowSec = Math.floor(Date.now() / 1000);
      for (const [name, rawValue] of Object.entries(cookies)) {
        if (!rawValue) continue;
        let value = String(rawValue);
        if (name === "layout_state") {
          try {
            const ls = JSON.parse(decodeURIComponent(value));
            ls.fullChatStatusPanelOpen = false;
            ls.sideChatsExpanded = true;
            if (Array.isArray(ls.sideChatsByUser)) {
              ls.sideChatsByUser = ls.sideChatsByUser.map((row) => [row[0], true, true, true, false]);
            }
            value = encodeURIComponent(JSON.stringify(ls));
          } catch {}
        }
        const rawExp = expires?.[name];
        const expVal =
          rawExp && Number(rawExp) > nowSec + 3600 ? Number(rawExp) : nowSec + 7 * 86400;
        const targets = name.startsWith("__Host-")
          ? [{ url: "https://muse.ai/" }]
          : [{ domain: ".muse.ai" }, { domain: "muse.ai" }];
        for (const t of targets) {
          await client
            .send("Network.setCookie", {
              name,
              value: String(value),
              ...t,
              path: "/",
              secure: true,
              expires: expVal
            })
            .catch(() => {});
        }
      }
    } finally {
      await client.detach().catch(() => {});
    }
  }

  async _harvestCookiesFromPage(page) {
    const client = await page.target().createCDPSession();
    try {
      const res = await client.send("Network.getCookies", {
        urls: ["https://muse.ai/", "https://www.muse.ai/"]
      });
      const cookies = {};
      const cookies_exp = {};
      for (const c of res?.cookies || []) {
        if (c.name && c.value) {
          cookies[c.name] = c.value;
          if (c.expires && Number(c.expires) > 0) {
            cookies_exp[c.name] = Math.floor(Number(c.expires));
          }
        }
      }
      return { cookies, cookies_exp };
    } finally {
      await client.detach().catch(() => {});
    }
  }

  async openLoginBrowser(id, { forLogin = true } = {}) {
    const acc = this.getAccount(id);
    if (!acc) throw new Error("Không tìm thấy tài khoản Muse-Pain");
    this.activateAccount(id);

    const existing = this.loginBrowsers.get(id);
    if (existing && existing.browser.isConnected()) {
      try {
        await existing.page.bringToFront();
        if (forLogin) {
          acc.lastLoginStatus = "checking";
          this._saveAccounts();
        }
        return;
      } catch {
        this.loginBrowsers.delete(id);
      }
    }

    for (const lockName of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
      const lp = path.join(acc.profileDir, lockName);
      try {
        if (fs.existsSync(lp)) fs.unlinkSync(lp);
      } catch {}
    }

    const chromePath = detectChromiumPath();
    const browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: false,
      userDataDir: acc.profileDir,
      defaultViewport: null,
      args: [
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-blink-features=AutomationControlled",
        "--window-size=1280,860"
      ]
    });

    const pages = await browser.pages();
    const page = pages[0] || (await browser.newPage());

    if (acc.cookies && Object.keys(acc.cookies).length > 0) {
      await this._applyCookiesToPage(page, acc.cookies, acc.cookies_exp).catch(() => {});
    }

    this.loginBrowsers.set(id, { browser, page });
    browser.on("disconnected", async () => {
      this.loginBrowsers.delete(id);
    });

    if (forLogin) {
      acc.lastLoginStatus = "checking";
      acc.updatedAt = new Date().toISOString();
      this._saveAccounts();
    }

    await page.goto("https://muse.ai/", { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
  }

  async checkLogin(id, { passive = false, manual = false } = {}) {
    const acc = id ? this.getAccount(id) : this.getActiveAccount();
    if (!acc) throw new Error("Không tìm thấy tài khoản Muse-Pain");

    const live = this.loginBrowsers.get(acc.id);
    if (live && live.browser.isConnected() && !live.page.isClosed()) {
      try {
        const { cookies, cookies_exp } = await this._harvestCookiesFromPage(live.page);
        const hasEssential = ESSENTIAL_COOKIES.every((k) => !!cookies[k]);
        const hasTextarea = await live.page
          .evaluate(() => !!document.querySelector("textarea"))
          .catch(() => false);

        if (hasEssential && hasTextarea) {
          const prevVmId = acc.vmId || null;
          acc.cookies = { ...(acc.cookies || {}), ...cookies };
          acc.cookies_exp = { ...(acc.cookies_exp || {}), ...cookies_exp };
          let newVmId = null;
          try {
            const sessionInfo = await renewSessionHttp(acc.cookies, acc.cookies_exp, true);
            if (sessionInfo.cookies) acc.cookies = sessionInfo.cookies;
            if (sessionInfo.cookies_exp) acc.cookies_exp = sessionInfo.cookies_exp;
            if (sessionInfo.vm_id) {
              newVmId = sessionInfo.vm_id;
              acc.vmId = newVmId;
            }
          } catch {}
          acc.hadLoggedIn = true;
          acc.isDead = false;
          acc.lastLoginStatus = "logged_in";
          // Only clear quota_exhausted if the user switched to a DIFFERENT Muse account or if it was dead/expired or reset time passed
          const switchedAccount = !!(prevVmId && newVmId && prevVmId !== newVmId);
          if (
            acc.quotaStatus === "token_expired" ||
            acc.quotaStatus === "account_dead" ||
            switchedAccount ||
            !this._isAccountQuotaActive(acc)
          ) {
            this._clearAccountQuota(acc);
          } else {
            acc.lastErrorNote = null;
            acc.lastErrorAt = null;
          }
          acc.updatedAt = new Date().toISOString();
          this._saveAccounts();
          await this._syncAccountProfileIdentity(acc, { force: true }).catch(() => {});
          return "logged_in";
        }
        return "checking";
      } catch {
        return "checking";
      }
    }

    // No open login browser
    if (acc.isDead || acc.quotaStatus === "account_dead") {
      acc.lastLoginStatus = "logged_out";
      this._saveAccounts();
      return "logged_out";
    }
    const hasEssential = ESSENTIAL_COOKIES.every((k) => !!acc.cookies?.[k]);
    if (!hasEssential) {
      if (acc.hadLoggedIn || acc.accountName || acc.vmId || Number(acc.successCount) > 0) {
        this._markAccountDead(acc, "Thiếu phiên đăng nhập (Bị tự động đăng xuất khỏi Muse.ai)");
      } else {
        acc.lastLoginStatus = "logged_out";
        this._saveAccounts();
      }
      return "logged_out";
    }

    if (acc.lastLoginStatus !== "logged_in") {
      acc.hadLoggedIn = true;
      acc.lastLoginStatus = "logged_in";
      acc.updatedAt = new Date().toISOString();
      this._saveAccounts();
    }
    await this._renewAccountSessionSafe(acc).catch(() => {});
    if (acc.isDead || acc.quotaStatus === "account_dead") {
      return "logged_out";
    }
    return "logged_in";
  }

  async closeLoginBrowser(id) {
    const live = this.loginBrowsers.get(id);
    if (!live) return false;
    this.loginBrowsers.delete(id);
    try {
      if (live.browser.isConnected() && !live.page.isClosed()) {
        const { cookies, cookies_exp } = await this._harvestCookiesFromPage(live.page);
        const acc = this.getAccount(id);
        if (acc && ESSENTIAL_COOKIES.every((k) => !!cookies[k])) {
          const prevVmId = acc.vmId || null;
          acc.cookies = { ...(acc.cookies || {}), ...cookies };
          acc.cookies_exp = { ...(acc.cookies_exp || {}), ...cookies_exp };
          let newVmId = null;
          try {
            const sessionInfo = await renewSessionHttp(acc.cookies, acc.cookies_exp, false);
            if (sessionInfo.vm_id) {
              newVmId = sessionInfo.vm_id;
              acc.vmId = newVmId;
            }
          } catch {}
          acc.hadLoggedIn = true;
          acc.isDead = false;
          acc.lastLoginStatus = "logged_in";
          const switchedAccount = !!(prevVmId && newVmId && prevVmId !== newVmId);
          if (
            acc.quotaStatus === "token_expired" ||
            acc.quotaStatus === "account_dead" ||
            switchedAccount ||
            !this._isAccountQuotaActive(acc)
          ) {
            this._clearAccountQuota(acc);
          } else {
            acc.lastErrorNote = null;
            acc.lastErrorAt = null;
          }
          acc.updatedAt = new Date().toISOString();
          this._saveAccounts();
          await this._syncAccountProfileIdentity(acc, { force: true }).catch(() => {});
        } else if (acc && acc.lastLoginStatus === "checking") {
          acc.lastLoginStatus = "logged_out";
          if (acc.hadLoggedIn || acc.isDead) {
            acc.isDead = true;
            acc.quotaStatus = "account_dead";
          }
          this._saveAccounts();
        }
      }
    } catch {}
    try {
      await live.browser.close();
    } catch {}
    return true;
  }

  async _ensureHeadlessBrowser() {
    if (this.headlessBrowser && this.headlessBrowser.isConnected()) {
      return this.headlessBrowser;
    }
    if (this.headlessLaunchPromise) {
      return this.headlessLaunchPromise;
    }
    this.headlessLaunchPromise = (async () => {
      const workerProfileDir = path.join(this.profilesRoot, "_headless_worker");
      fs.mkdirSync(workerProfileDir, { recursive: true });
      for (const lockName of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
        const lp = path.join(workerProfileDir, lockName);
        try {
          if (fs.existsSync(lp)) fs.unlinkSync(lp);
        } catch {}
      }
      const chromePath = detectChromiumPath();
      const browser = await puppeteer.launch({
        executablePath: chromePath,
        headless: "new",
        userDataDir: workerProfileDir,
        defaultViewport: { width: 1440, height: 2400 },
        args: [
          "--headless=new",
          "--no-sandbox",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--disable-background-networking",
          "--disable-renderer-backgrounding",
          "--disable-background-timer-throttling",
          "--disable-backgrounding-occluded-windows",
          "--no-first-run",
          "--no-default-browser-check",
          "--autoplay-policy=no-user-gesture-required",
          "--window-size=1440,2400"
        ]
      });
      browser.on("disconnected", () => {
        if (this.headlessBrowser === browser) {
          this.headlessBrowser = null;
        }
      });
      this.headlessBrowser = browser;
      return browser;
    })();

    try {
      return await this.headlessLaunchPromise;
    } finally {
      this.headlessLaunchPromise = null;
    }
  }

  async _waitWsReady(page, timeoutMs = 15000, signal) {
    const deadline = Date.now() + timeoutMs;
    const t0 = Date.now();
    while (Date.now() < deadline) {
      const st = await page
        .evaluate(() => {
          if (document.readyState !== "complete") return "loading";
          const ta = document.querySelector("textarea");
          if (!ta) return "no-ta";
          if (ta.disabled || ta.getAttribute("aria-disabled") === "true") return "ta-disabled";
          const h = document.querySelector("[data-hatch-shell-hydration-state]");
          if (h && h.getAttribute("data-hatch-shell-hydration-state") !== "hydrated") return "hydrating";
          const skel = document.querySelector('[data-testid="hatch-side-chats-list-skeleton"]');
          if (skel) return "side-chats-loading";
          const mainEl = document.querySelector("main") || document.body;
          const b = mainEl ? mainEl.innerText || "" : "";
          if (
            b.indexOf("Connecting...") !== -1 ||
            /(?:assistant\s+is\s+)?warming\s+up|is\s+connecting|connection\s+error|\bdisconnected\b/i.test(b)
          ) {
            return "connecting";
          }
          return "ready";
        })
        .catch(() => "loading");

      if (st === "ready") return true;
      if (st === "side-chats-loading" && Date.now() - t0 > 6000) return true;
      await sleep(150, signal);
    }
    return false;
  }

  async _openFreshSideChat(page, signal) {
    await this._waitWsReady(page, 10000, signal);
    await page
      .evaluate(() => {
        const d = document.querySelector('[role="dialog"]');
        if (d) {
          const b = d.querySelector('button[aria-label*="close" i], button');
          if (b) b.click();
        }
      })
      .catch(() => {});

    const alreadyClean = await page
      .evaluate(() => {
        const bubbles = Array.from(document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]')).filter(
          (b) => !b.closest('[data-testid*="status-panel"], [data-testid*="side-chats"]')
        );
        const atts = Array.from(
          document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')
        ).filter((a) => !a.closest('[data-testid*="status-panel"], [data-testid*="side-chats"]'));
        return (
          window.location.pathname === "/thread/new" &&
          !!document.querySelector("textarea") &&
          bubbles.length === 0 &&
          atts.length === 0
        );
      })
      .catch(() => false);
    if (alreadyClean) return;

    const pt = await page
      .evaluate(() => {
        const b =
          document.querySelector('[data-testid="hatch-chat-compose"]') ||
          document.querySelector('button[aria-label*="New side chat" i]') ||
          document.querySelector('button[aria-label*="chat phụ" i]') ||
          document.querySelector('button[aria-label*="side chat" i]:not([data-testid="hatch-side-chats-options"])');
        if (!b) return null;
        const r = b.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })
      .catch(() => null);

    if (pt) {
      await page.mouse.click(pt.x, pt.y).catch(() => {});
      await sleep(350, signal);
    }

    let cleanNew = false;
    const tCheck = Date.now() + 3500;
    while (Date.now() < tCheck) {
      const isClean = await page
        .evaluate(() => {
          const bubbles = Array.from(document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]')).filter(
            (b) => !b.closest('[data-testid*="status-panel"], [data-testid*="side-chats"]')
          );
          const atts = Array.from(
            document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')
          ).filter((a) => !a.closest('[data-testid*="status-panel"], [data-testid*="side-chats"]'));
          return (
            window.location.pathname === "/thread/new" &&
            !!document.querySelector("textarea") &&
            bubbles.length === 0 &&
            atts.length === 0
          );
        })
        .catch(() => false);
      if (isClean) {
        cleanNew = true;
        break;
      }
      await sleep(120, signal);
    }

    if (!cleanNew) {
      await page.goto("https://muse.ai/thread/new", { waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
      const tEnd = Date.now() + 10000;
      while (Date.now() < tEnd) {
        await sleep(120, signal);
        const ready = await page
          .evaluate(() => {
            const bubbles = Array.from(document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]')).filter(
              (b) => !b.closest('[data-testid*="status-panel"], [data-testid*="side-chats"]')
            );
            return document.readyState === "complete" && !!document.querySelector("textarea") && bubbles.length === 0;
          })
          .catch(() => false);
        if (ready) break;
      }
      await this._waitWsReady(page, 10000, signal);
    }
  }

  async _clearAttachments(page, signal) {
    await page
      .evaluate(() => {
        const btns = Array.from(document.querySelectorAll("button[aria-label]")).filter((b) => {
          const al = b.getAttribute("aria-label") || "";
          return /remove\s*attachment|移除附件|删除附件|移除|删除|xóa\s*tệp/i.test(al);
        });
        btns.forEach((b) => b.click());
        Array.from(document.querySelectorAll('input[type="file"]')).forEach((inp) => {
          inp.value = "";
        });
      })
      .catch(() => {});
    await sleep(300, signal);
  }

  async _attachImage(page, { base64, mime = "image/png" }, signal) {
    if (!base64) return;
    await this._clearAttachments(page, signal);

    const injected = await page.evaluate(
      (b64, mimeType) => {
        try {
          const byteChars = atob(b64);
          const byteNumbers = new Array(byteChars.length);
          for (let i = 0; i < byteChars.length; i++) {
            byteNumbers[i] = byteChars.charCodeAt(i);
          }
          const byteArray = new Uint8Array(byteNumbers);
          const blob = new Blob([byteArray], { type: mimeType });
          let ext = (mimeType.split("/")[1] || "png").toLowerCase();
          if (ext === "jpeg") ext = "jpg";
          const file = new File([blob], "reference_image." + ext, { type: mimeType });

          const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
          if (!inputs.length) return { ok: false, err: "no-file-input" };
          const ov = document.querySelector('[data-testid="hatch-composer-placeholder-overlay"]');
          const composer = ov ? ov.closest("form") : null;
          let input = null;
          if (composer) {
            input = inputs.find((x) => composer.contains(x)) || null;
          }
          if (!input) {
            input = inputs.find((x) => !x.closest('[class*=chat-user-bubble], [class*="group/msg"]')) || inputs[0];
          }
          if (!input.getAttribute("accept")) input.setAttribute("accept", "image/*");
          const dt = new DataTransfer();
          dt.items.add(file);
          input.files = dt.files;
          input.dispatchEvent(new Event("change", { bubbles: true }));
          input.dispatchEvent(new Event("input", { bubbles: true }));
          return { ok: true };
        } catch (e) {
          return { ok: false, err: String(e) };
        }
      },
      base64,
      mime
    );

    if (!injected?.ok) {
      throw new Error(`Không đính kèm được ảnh tham chiếu vào Muse-Pain (${injected?.err || "unknown"})`);
    }

    const deadline = Date.now() + 15000;
    let confirmed = false;
    while (Date.now() < deadline) {
      const hasAttached = await page
        .evaluate(() => {
          const btns = Array.from(document.querySelectorAll("button[aria-label]"));
          const hasRemove = btns.some((b) =>
            /remove\s*attachment|移除附件|删除附件|xóa\s*tệp/i.test(b.getAttribute("aria-label") || "")
          );
          if (hasRemove) return "remove";
          const ov = document.querySelector('[data-testid="hatch-composer-placeholder-overlay"]');
          const composer = ov ? ov.closest("form") || ov.parentElement?.parentElement?.parentElement : null;
          if (composer && composer.querySelectorAll("img, video").length > 0) return "thumb";
          return "";
        })
        .catch(() => "");
      if (hasAttached) {
        confirmed = true;
        break;
      }
      await sleep(300, signal);
    }
    if (!confirmed) {
      throw new Error("Tải ảnh tham chiếu lên Muse-Pain quá thời gian chờ.");
    }
    await sleep(500, signal);
  }

  async _paceAccountSend(accountId, minGapMs = 1500, signal) {
    if (!accountId) return;
    const now = Date.now();
    const last = this.lastSendTsByAccount.get(accountId) || 0;
    const target = Math.max(now, last + minGapMs);
    this.lastSendTsByAccount.set(accountId, target);
    const waitMs = target - now;
    if (waitMs > 20) {
      await sleep(Math.min(waitMs, 10000), signal);
    }
  }

  async _sendPrompt(page, promptText, signal) {
    await page
      .evaluate(() => {
        const ta = document.querySelector("textarea");
        if (ta) {
          ta.scrollIntoView({ block: "center", inline: "nearest" });
          ta.focus();
        }
      })
      .catch(() => {});
    await sleep(100, signal);

    const rect = await page
      .evaluate(() => {
        const t = document.querySelector("textarea");
        if (!t) return null;
        const r = t.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })
      .catch(() => null);

    if (!rect) {
      throw new Error("Không tìm thấy ô nhập prompt trên Muse-Pain.");
    }
    await page.mouse.click(rect.x, rect.y).catch(() => {});
    await sleep(100, signal);

    await page.evaluate((text) => {
      const ta = document.querySelector("textarea");
      if (!ta) return 0;
      ta.focus();
      try {
        if (ta._valueTracker && typeof ta._valueTracker.setValue === "function") {
          ta._valueTracker.setValue("");
        }
      } catch {}
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (setter) setter.call(ta, text);
      else ta.value = text;
      try {
        ta.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      } catch {
        ta.dispatchEvent(new Event("input", { bubbles: true }));
      }
      ta.dispatchEvent(new Event("change", { bubbles: true }));
      return (ta.value || "").length;
    }, promptText);

    let clicked = "no-button";
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const res = await page
        .evaluate(() => {
          const b = Array.from(document.querySelectorAll("button,[role=button]"))
            .filter((x) => x.offsetParent !== null)
            .find(
              (x) =>
                /发送|send|gửi/i.test(x.getAttribute("aria-label") || "") ||
                /发送|send|gửi/i.test(x.getAttribute("data-testid") || "") ||
                /send|gửi/i.test(x.innerText || "")
            );
          if (!b) return "no-button";
          if (b.disabled || b.getAttribute("aria-disabled") === "true") return "disabled";
          b.click();
          return "clicked";
        })
        .catch(() => "no-button");

      if (res === "clicked") {
        clicked = "clicked";
        break;
      }
      await sleep(80, signal);
    }

    if (clicked !== "clicked") {
      await page.keyboard.press("Enter").catch(() => {});
      const enterDeadline = Date.now() + 2500;
      while (Date.now() < enterDeadline) {
        await sleep(200, signal);
        const sentOk = await page
          .evaluate(() => {
            const taVal = (document.querySelector("textarea") || { value: "" }).value || "";
            if (!taVal.trim()) return true;
            const ubs = document.querySelectorAll('div[class*="chat-user-bubble"]');
            return ubs.length > 0;
          })
          .catch(() => false);
        if (sentOk) {
          clicked = "enter-sent";
          break;
        }
      }
    }

    await sleep(300, signal);
    return clicked;
  }

  async _confirmSideChatStarted(page, waitMs = 8500, signal) {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const ok = await page
        .evaluate(() => {
          const p = window.location.pathname || "";
          if (p.indexOf("/thread/") === 0 && p !== "/thread/new") return true;
          const ubs = Array.from(document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]')).filter(
            (b) => {
              if (b.closest('[data-testid*="status-panel"], [data-testid*="side-chats"]')) return false;
              const cls = b.className || "";
              const txt = (b.innerText || "").trim();
              return /chat-user-bubble/.test(cls) || (!/hatch-agent-bubble-bg/.test(cls) && /^You:\s/i.test(txt));
            }
          );
          if (ubs.length > 0) return true;
          const isComposerStopBtn = (el) => {
            if (!el) return false;
            if (el.closest('[data-testid*="status-panel"], [data-testid*="side-chats"]')) return false;
            const al = (el.getAttribute("aria-label") || "").trim();
            if (/^stop\s+task$/i.test(al)) return false;
            return true;
          };
          return Array.from(
            document.querySelectorAll(
              '[data-testid="hatch-composer-stop-button"], [data-testid*="composer-stop" i], button[aria-label*="Stop" i], button[aria-label*="Dừng" i], button[aria-label*="停止"]'
            )
          ).some(isComposerStopBtn);
        })
        .catch(() => false);
      if (ok) return true;
      await sleep(300, signal);
    }
    return false;
  }

  async _scrollBottom(page) {
    await page
      .evaluate(() => {
        const els = Array.from(document.querySelectorAll("*")).filter((e) => {
          const s = getComputedStyle(e);
          return (s.overflowY === "auto" || s.overflowY === "scroll") && e.scrollHeight > e.clientHeight + 100;
        });
        els.sort((a, b) => b.scrollHeight - a.scrollHeight);
        if (els[0]) els[0].scrollTop = els[0].scrollHeight;
        const s = document.scrollingElement || document.body;
        if (s) s.scrollTop = s.scrollHeight;
        const el = document.querySelector("textarea");
        if (el) el.scrollIntoView({ block: "end" });
      })
      .catch(() => {});
  }

  async _collectPageAttachments(page) {
    return (await page.evaluate(collectMuseAttachmentsInDom).catch(() => [])) || [];
  }

  _isMuseAvatarOrUiUrl(u = "") {
    if (!u) return false;
    const s = String(u);
    let dec = s;
    try {
      dec = decodeURIComponent(s);
    } catch {}
    const re =
      /\/videos\/avatars\/|workspace\/avatars\/|assets\/avatar|generate_avatar|video_variants|-(?:working|making_something|connecting|waiting_for_subagents|idle|resume)\.(?:mp4|webm|mov)|hatch_(?:connecting|working)|jollybot|avatar|emoji|mascot/i;
    return re.test(s) || re.test(dec);
  }

  _isExplicitDeliverableVideoUrl(u = "") {
    if (!u || this._isMuseAvatarOrUiUrl(u)) return false;
    let dec = u;
    try {
      dec = decodeURIComponent(u);
    } catch {}
    if (/\/api\/video-proxy/i.test(u)) return true;
    if (
      /\/api\/session\/fileserver-read/i.test(u) &&
      /workspace\/(?:artifacts|your_files|goals)\//i.test(dec) &&
      /\.(mp4|webm|mov|m4v)/i.test(dec)
    ) {
      return true;
    }
    return false;
  }

  _isVideoUrlLike(u = "") {
    if (!u || this._isMuseAvatarOrUiUrl(u)) return false;
    let dec = u;
    try {
      dec = decodeURIComponent(u);
    } catch {}
    if (/\.(mp4|webm|mov|m4v)(?:[?#&]|$)/i.test(u) || /\.(mp4|webm|mov|m4v)(?:[?#&]|$)/i.test(dec)) return true;
    if (/\/api\/video-proxy/i.test(u)) return true;
    if (/\/api\/session\/fileserver-read/i.test(u) && /\.(mp4|webm|mov|m4v)|video/i.test(dec)) return true;
    return false;
  }

  _normalizeMuseDeliverableUrl(rawUrl = "") {
    if (!rawUrl || typeof rawUrl !== "string") return "";
    let s = rawUrl.trim().replace(/\\u0026/gi, "&").replace(/\\\//g, "/");
    if (!s || /^data:/i.test(s) || this._isMuseAvatarOrUiUrl(s)) return "";
    if (/^sandbox:\/\//i.test(s)) {
      let p = s.slice(10).split(/[?#]/)[0] || "";
      try {
        p = decodeURIComponent(p);
      } catch {}
      p = p.replace(/^\/+/, "").replace(/\/{2,}/g, "/");
      if (/^(?:artifacts|your_files)\//i.test(p)) p = "workspace/" + p;
      if (/^workspace\/(?:artifacts|your_files|goals)\//i.test(p) && /\.(?:mp4|webm|mov|m4v)$/i.test(p)) {
        return `https://muse.ai/api/session/fileserver-read?path=${encodeURIComponent(p)}`;
      }
      return "";
    }
    const bareWs = s.match(
      /^(?:\/)?(workspace\/(?:artifacts|your_files|goals)\/[^\s"'<>\\]+\.(?:mp4|webm|mov|m4v))(?:[?#].*)?$/i
    );
    if (bareWs) {
      return `https://muse.ai/api/session/fileserver-read?path=${encodeURIComponent(bareWs[1])}`;
    }
    if (/\/api\/session\/fileserver-read/i.test(s)) {
      let dec = s;
      try {
        dec = decodeURIComponent(s);
      } catch {}
      if (this._isMuseAvatarOrUiUrl(dec)) return "";
      if (!/\.(?:mp4|webm|mov|m4v)/i.test(dec)) return "";
      return s.startsWith("/") ? `https://muse.ai${s}` : s;
    }
    if (/\/api\/video-proxy/i.test(s)) {
      return s.startsWith("/") ? `https://muse.ai${s}` : s;
    }
    if (
      /^https?:\/\//i.test(s) &&
      /\.(?:mp4|webm|mov|m4v)(?:[?#&]|$)/i.test(s) &&
      !/\/_next\/static\//i.test(s)
    ) {
      return s;
    }
    return "";
  }

  async _installPageVideoCapture(page) {
    const capture = {
      active: false,
      deliverableReady: false,
      urls: [],
      wsDeliverableUrls: [],
      buffers: new Map()
    };

    const scanTextForDeliverableUrls = (txt) => {
      if (!capture.active || !txt || typeof txt !== "string") return;
      if (
        txt.indexOf(".mp4") === -1 &&
        txt.indexOf(".webm") === -1 &&
        txt.indexOf(".mov") === -1 &&
        txt.indexOf("video-proxy") === -1 &&
        txt.indexOf("fileserver-read") === -1 &&
        txt.indexOf("sandbox://") === -1
      ) {
        return;
      }
      const patterns = [
        /sandbox:\/\/[^\s"'\\<>`]+/gi,
        /(?:\/)?workspace\/(?:artifacts|your_files|goals)\/[^\s"'\\<>`]+?\.(?:mp4|webm|mov|m4v)/gi,
        /\/api\/session\/fileserver-read\?[^\s"'\\<>`]+/gi,
        /\/api\/video-proxy\?[^\s"'\\<>`]+/gi,
        /https?:\/\/[^\s"'\\<>`]+?\.(?:mp4|webm|mov|m4v)(?:\?[^\s"'\\<>`]*)?/gi
      ];
      for (const re of patterns) {
        for (const m of txt.matchAll(re)) {
          const norm = this._normalizeMuseDeliverableUrl(m[0]);
          if (norm) {
            if (!capture.wsDeliverableUrls.includes(norm)) {
              capture.wsDeliverableUrls.push(norm);
              if (capture.wsDeliverableUrls.length > 16) capture.wsDeliverableUrls.shift();
            }
            if (!capture.urls.includes(norm)) {
              capture.urls.push(norm);
            }
          }
        }
      }
    };

    try {
      const wsCdp = await page.createCDPSession();
      await wsCdp.send("Network.enable").catch(() => {});
      wsCdp.on("Network.webSocketFrameReceived", (ev) => {
        try {
          if (capture.active && typeof ev?.response?.payloadData === "string") {
            scanTextForDeliverableUrls(ev.response.payloadData);
          }
        } catch {}
      });
      page.once("close", () => {
        wsCdp.detach().catch(() => {});
      });
    } catch {}

    await page
      .evaluateOnNewDocument(() => {
        try {
          window.__painCapturedDownloadBlobs = [];
          window.__painCapturedDownloads = [];
          window.__painBlobMap = new Map();
          window.__painAvatarBlobUrls = new Set();

          const isAvatarUrl = (s) => {
            if (!s) return false;
            let dec = String(s);
            try {
              dec = decodeURIComponent(dec);
            } catch {}
            const re =
              /\/videos\/avatars\/|workspace\/avatars\/|assets\/avatar|generate_avatar|-(?:working|making_something|connecting|waiting_for_subagents|idle|resume)\.(?:mp4|webm|mov)|hatch_(?:connecting|working)|jollybot|avatar|emoji|mascot/i;
            return re.test(s) || re.test(dec);
          };

          window.__painRefreshAvatarBlobUrls = () => {
            try {
              const vids = document.querySelectorAll("video");
              for (let i = 0; i < vids.length; i++) {
                const v = vids[i];
                const isAv =
                  v.getAttribute("data-hatch-media-owner") === "avatar-layer" ||
                  v.hasAttribute("data-hatch-avatar-layer") ||
                  v.hasAttribute("data-hatch-avatar-slot") ||
                  v.getAttribute("aria-hidden") === "true" ||
                  !!v.closest(
                    '[data-hatch-avatar-interaction], [data-hatch-avatar-stage], [data-hatch-avatar-host], [class*="hatch-muse-charm"], [class*="status-avatar"], [aria-hidden="true"]'
                  ) ||
                  (v.videoWidth > 0 &&
                    v.videoHeight > 0 &&
                    ((v.videoWidth === v.videoHeight && v.videoWidth <= 600) ||
                      Math.max(v.videoWidth, v.videoHeight) < 600));
                if (isAv) {
                  const s1 = v.currentSrc || "";
                  const s2 = v.src || v.getAttribute("src") || "";
                  if (s1) {
                    window.__painAvatarBlobUrls.add(s1);
                    window.__painBlobMap?.delete(s1);
                  }
                  if (s2) {
                    window.__painAvatarBlobUrls.add(s2);
                    window.__painBlobMap?.delete(s2);
                  }
                }
              }
            } catch {}
          };

          const origCreateObjectURL = URL.createObjectURL.bind(URL);
          URL.createObjectURL = function (obj) {
            const url = origCreateObjectURL(obj);
            try {
              if (obj && typeof obj.size === "number" && obj.size > 8192 && typeof obj.slice === "function") {
                const mime = String(obj.type || "").toLowerCase();
                if (
                  mime.startsWith("video/") ||
                  mime === "application/octet-stream" ||
                  mime === "binary/octet-stream" ||
                  mime === ""
                ) {
                  // Index by exact blob: URL ONLY — NEVER push into an unattributed array because Muse's HatchBlobCache
                  // continuously calls URL.createObjectURL(video/mp4) for 480x480 mascot animations at random times!
                  if (window.__painBlobMap) {
                    window.__painBlobMap.set(url, {
                      url,
                      blob: obj,
                      size: obj.size,
                      type: mime || "video/mp4",
                      ts: Date.now()
                    });
                    if (window.__painBlobMap.size > 48) {
                      const oldestKey = window.__painBlobMap.keys().next().value;
                      if (oldestKey) window.__painBlobMap.delete(oldestKey);
                    }
                  }
                }
              }
            } catch {}
            return url;
          };

          const origAnchorClick = HTMLAnchorElement.prototype.click;
          HTMLAnchorElement.prototype.click = function (...args) {
            try {
              if (typeof window.__painRefreshAvatarBlobUrls === "function") {
                window.__painRefreshAvatarBlobUrls();
              }
              const href = this.href || this.getAttribute("href") || "";
              const dl = this.getAttribute("download");
              const isKnownAvatar = window.__painAvatarBlobUrls && window.__painAvatarBlobUrls.has(href);
              if (
                href &&
                !isKnownAvatar &&
                !isAvatarUrl(href) &&
                !isAvatarUrl(dl || "") &&
                (dl !== null || /\.(mp4|webm|mov|m4v)|video-proxy|fileserver-read|^blob:/i.test(href))
              ) {
                if (dl !== null && /^blob:/i.test(href) && window.__painBlobMap && window.__painBlobMap.has(href)) {
                  const blobRec = window.__painBlobMap.get(href);
                  if (blobRec && blobRec.blob && blobRec.blob.size > 8192) {
                    window.__painCapturedDownloadBlobs.push({
                      ...blobRec,
                      download: dl || "",
                      ts: Date.now()
                    });
                    if (window.__painCapturedDownloadBlobs.length > 8) {
                      window.__painCapturedDownloadBlobs.shift();
                    }
                  }
                }
                window.__painCapturedDownloads.push({
                  href,
                  download: dl || "",
                  ts: Date.now()
                });
                if (window.__painCapturedDownloads.length > 10) {
                  window.__painCapturedDownloads.shift();
                }
              }
            } catch {}
            return origAnchorClick.apply(this, args);
          };
        } catch {}
      })
      .catch(() => {});

    page.on("response", async (resp) => {
      try {
        if (!capture.active) return;
        const status = resp.status();
        if (status < 200 || status >= 300) return;
        const u = resp.url() || "";
        if (!u || /^data:/i.test(u)) return;
        if (
          this._isMuseAvatarOrUiUrl(u) ||
          /\/_next\/static\/|\.(?:js|css|woff2?|ttf|svg|png|jpe?g|webp|gif|ico)(?:[?#]|$)/i.test(u)
        ) {
          return;
        }
        // Before deliverableReady flips true (i.e. while Muse is still generating), ONLY accept explicit workspace/artifacts deliverable URLs or JSON/WS streams!
        const headers = resp.headers() || {};
        const ct = String(headers["content-type"] || "").toLowerCase();
        if (ct.includes("json") || ct.includes("event-stream")) {
          if (!/\/_next\//i.test(u) && /^https:\/\/(?:[^/]+\.)?muse\.ai\//i.test(u)) {
            const clJson = parseInt(headers["content-length"] || "0", 10) || 0;
            if (clJson < 2 * 1024 * 1024) {
              const txt = await resp.text().catch(() => "");
              if (txt) scanTextForDeliverableUrls(txt);
            }
          }
          return;
        }
        if (!capture.deliverableReady && !this._isExplicitDeliverableVideoUrl(u)) {
          return;
        }
        if (ct.includes("text/") || ct.includes("javascript") || ct.startsWith("image/")) {
          return;
        }
        const isVideoResp =
          ct.startsWith("video/") ||
          (this._isVideoUrlLike(u) && (ct === "" || ct.includes("octet-stream") || ct.startsWith("video/")));
        if (!isVideoResp) return;

        if (!capture.urls.includes(u)) {
          capture.urls.push(u);
        }
        // Cache full 200 OK video bodies (>8KB, <180MB) directly in memory for instant zero-re-fetch saving
        if (status === 200) {
          const cl = parseInt(headers["content-length"] || "0", 10) || 0;
          if (cl === 0 || (cl > 8192 && cl < 180 * 1024 * 1024)) {
            const buf = await resp.buffer().catch(() => null);
            if (buf && buf.length > 8192) {
              capture.buffers.set(u, buf);
              if (capture.buffers.size > 4) {
                const oldestKey = capture.buffers.keys().next().value;
                if (oldestKey) capture.buffers.delete(oldestKey);
              }
            }
          }
        }
      } catch {}
    });

    return capture;
  }

  async _streamCapturedWindowBlobToFile(page, dstPath, preferredUrl = "") {
    const slotKey = `__painCapSlot_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const chunkSize = 4 * 1024 * 1024;
    try {
      const meta = await page
        .evaluate(
          (pref, key) => {
            if (typeof window.__painRefreshAvatarBlobUrls === "function") {
              window.__painRefreshAvatarBlobUrls();
            }
            const avatarSet = window.__painAvatarBlobUrls;
            if (pref && avatarSet && avatarSet.has(pref)) {
              return { ok: false, err: "rejected-avatar-blob" };
            }
            const dlArr = Array.isArray(window.__painCapturedDownloadBlobs) ? window.__painCapturedDownloadBlobs : [];
            const mapHit = pref && window.__painBlobMap ? window.__painBlobMap.get(pref) : null;
            let hit = null;
            if (pref) {
              if (mapHit?.blob && mapHit.blob.size > 8192) {
                hit = mapHit;
              } else {
                hit = dlArr.find((x) => x && x.url === pref && x.blob && x.blob.size > 8192) || null;
              }
              if (!hit) return { ok: false, err: "preferred-blob-not-found" };
            } else {
              // When no exact URL is passed, ONLY accept Blobs explicitly downloaded via <a download>.click()!
              for (let i = dlArr.length - 1; i >= 0; i--) {
                const cand = dlArr[i];
                if (cand?.blob && cand.blob.size > 8192 && !(avatarSet && avatarSet.has(cand.url))) {
                  hit = cand;
                  break;
                }
              }
            }
            if (!hit || !hit.blob) return { ok: false, err: dlArr.length ? "captured-blob-empty" : "no-captured-download-blobs" };
            window[key] = hit.blob;
            return { ok: true, size: hit.blob.size, mime: hit.type || hit.blob.type || "video/mp4", url: hit.url };
          },
          preferredUrl,
          slotKey
        )
        .catch((e) => ({ ok: false, err: String(e) }));

      if (!meta?.ok || !meta.size || meta.size <= 8192) {
        throw new Error(meta?.err || "no-captured-blob");
      }

      const tmpPath = `${dstPath}.capblob.part`;
      const fd = fs.openSync(tmpPath, "w");
      try {
        let offset = 0;
        while (offset < meta.size) {
          const end = Math.min(meta.size, offset + chunkSize);
          const chunkRes = await page.evaluate(
            async (key, start, stop) => {
              try {
                const b = window[key];
                if (!b) return { ok: false, err: "missing-cap-slot" };
                const ab = await b.slice(start, stop).arrayBuffer();
                const bytes = new Uint8Array(ab);
                let s = "";
                for (let i = 0; i < bytes.length; i += 32768) {
                  s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
                }
                return { ok: true, b64: btoa(s) };
              } catch (e) {
                return { ok: false, err: String(e) };
              }
            },
            slotKey,
            offset,
            end
          );
          if (!chunkRes?.ok) throw new Error(chunkRes?.err || "cap-chunk-failed");
          fs.writeSync(fd, Buffer.from(chunkRes.b64, "base64"));
          offset = end;
        }
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpPath, dstPath);
      return { size: meta.size, mime: meta.mime };
    } finally {
      await page
        .evaluate((key) => {
          try {
            delete window[key];
          } catch {}
        }, slotKey)
        .catch(() => {});
    }
  }

  async _tryOpenLazyVideoCard(page, videoCapture = null, { allowMouseFallback = false } = {}) {
    if (videoCapture) {
      videoCapture.deliverableReady = true;
    }
    await page
      .evaluate(() => {
        window.__painAllowBlobCapture = true;
      })
      .catch(() => {});

    const target = await page
      .evaluate(() => {
        // Guard #1: If Lightbox ([data-hatch-media-lightbox="true"] / [role="dialog"] / [data-hatch-video-fullscreen]) is ALREADY open, NEVER click again (avoids clicking backdrop & closing it!)
        const openDlgs = Array.from(
          document.querySelectorAll('[data-hatch-media-lightbox="true"], [role="dialog"], dialog[open], [data-hatch-video-fullscreen]')
        );
        for (const dlg of openDlgs) {
          const dr = dlg.getBoundingClientRect();
          if (dr.width > 120 && dr.height > 80) {
            return { found: true, alreadyOpen: true };
          }
        }

        const allBubbles = Array.from(document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]')).filter(
          (b) =>
            !b.closest('[data-testid*="status-panel"], [data-testid*="side-chats"]') &&
            !b.parentElement?.closest('div[class*="hatch-chat-groupable-bubble"]')
        );
        let lastUserBubble = null;
        for (const b of allBubbles) {
          const cls = b.className || "";
          const txt = (b.innerText || "").trim();
          const isUser =
            /chat-user-bubble/.test(cls) || (!/hatch-agent-bubble-bg|chat-agent-bubble/.test(cls) && /^You:\s/i.test(txt));
          if (isUser) lastUserBubble = b;
        }

        const isAfterLastUser = (el) => {
          if (!el || !el.closest) return false;
          if (
            el.closest(
              'form, nav, aside, header, [data-testid*="status-panel"], [data-testid*="side-chats"], [data-hatch-avatar-stage], [data-hatch-avatar-host], [aria-hidden="true"], [class*="chat-user-bubble"], [data-hatch-media-lightbox="true"], [role="dialog"], dialog, [data-hatch-video-fullscreen]'
            )
          ) {
            return false;
          }
          if (!lastUserBubble) return true;
          return Boolean(lastUserBubble.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
        };

        const isToolbarControl = (el) => {
          if (el.getAttribute("data-hatch-video-wrapper") === "true") return false;
          const al = (el.getAttribute("aria-label") || el.getAttribute("title") || "").trim();
          const txt = (el.innerText || "").trim();
          const tid = (el.getAttribute("data-testid") || "").toLowerCase();
          if (tid.includes("copy") || tid.includes("reply") || tid.includes("delete") || tid.includes("more")) {
            return true;
          }
          if (/^(?:reply|copy|copy\s+response|more|more\s+options|delete|pop\s+turn|tùy\s+chọn|sao\s+chép|trả\s+lời|xóa)$/i.test(al || txt)) {
            return true;
          }
          if (/more\s+options|pop\s+turn|copy\s+response/i.test(al)) return true;
          return false;
        };

        // Priority 0: Muse's native <div data-hatch-video-wrapper="true" role="button" aria-label="Open video">
        let chosen = null;
        const videoWrappers = Array.from(document.querySelectorAll('[data-hatch-video-wrapper="true"]')).filter((el) =>
          isAfterLastUser(el)
        );
        if (videoWrappers.length > 0) {
          chosen = videoWrappers[videoWrappers.length - 1];
        }

        // Priority 1: Explicit "Open video" / "Play video" / "View video full screen" / "Video duration:" or .mp4 File/Artifact buttons
        const btnCandidates = !chosen
          ? Array.from(document.querySelectorAll("button, [role=button], a")).filter(
              (el) => isAfterLastUser(el) && !isToolbarControl(el)
            )
          : [];
        for (let i = btnCandidates.length - 1; i >= 0; i--) {
          const b = btnCandidates[i];
          const lbl = [
            b.getAttribute("aria-label") || "",
            b.getAttribute("title") || "",
            b.getAttribute("data-testid") || "",
            b.innerText || ""
          ]
            .join(" ")
            .trim();
          if (/download/i.test(lbl) && !/open\s+video|play\s+video/i.test(lbl)) {
            continue;
          }
          if (
            /open\s+video|play\s+video|view\s+video\s+full\s*screen|video\s+duration\s*:|mở\s+video|phát\s+video|thời\s+lượng\s+video|開啟影片|播放影片|影片長度|打开视频|播放视频|视频时长|فتح الفيديو|تشغيل الفيديو|open\s+file|open\s+media|preview\s+of.*\.(?:mp4|webm|mov)|\b[\w.-]+\.(?:mp4|webm|mov)\b/i.test(
              lbl
            )
          ) {
            chosen = b;
            break;
          }
        }

        // Priority 2: Clickable element inside an agent deliverable card / attachment / artifact containing "Video duration: M:SS" or ".mp4"
        if (!chosen) {
          const deliverables = Array.from(
            document.querySelectorAll(
              'div[class*="hatch-chat-groupable-bubble"], [data-testid^="hatch-chat-attachment-presentation-"], [data-testid*="attachment"], [data-testid*="artifact"]'
            )
          ).filter((b) => {
            if (!isAfterLastUser(b)) return false;
            const txt = b.innerText || "";
            return (
              /(?:video\s+duration|thời\s+lượng\s+video|影片長度|视频时长|مدة الفيديو)\s*[:：]?\s*\d{1,2}:\d{2}/i.test(txt) ||
              /\b[\w.-]+\.(?:mp4|webm|mov)\b/i.test(txt)
            );
          });
          const vb = deliverables[deliverables.length - 1];
          if (vb) {
            const innerOpen = Array.from(vb.querySelectorAll('[aria-label*="Open video" i], [aria-label*="Play video" i]')).find(
              (el) => !isToolbarControl(el)
            );
            const innerPoster = vb.querySelector("img, [class*='cursor-pointer']");
            const innerAction = Array.from(vb.querySelectorAll("button, [role=button], a[href]")).find(
              (el) => !isToolbarControl(el) && !/download/i.test(el.getAttribute("aria-label") || el.innerText || "")
            );
            chosen = innerOpen || innerPoster || innerAction || vb.firstElementChild || vb;
          }
        }

        if (!chosen) return null;
        try {
          chosen.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        } catch {}
        const r = chosen.getBoundingClientRect();
        const coords =
          r.width > 2 && r.height > 2
            ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
            : { x: null, y: null };
        // Try synchronous DOM click first, AND still return exact viewport coordinates for verified CDP click fallback
        try {
          chosen.click();
        } catch {}
        return { found: true, x: coords.x, y: coords.y };
      })
      .catch(() => null);

    if (!target?.found) return false;
    if (target.alreadyOpen) return true;

    await new Promise((r) => setTimeout(r, 220));
    const isNowOpen = await page
      .evaluate(() => {
        const openDlgs = Array.from(
          document.querySelectorAll('[data-hatch-media-lightbox="true"], [role="dialog"], dialog[open], [data-hatch-video-fullscreen]')
        );
        for (const dlg of openDlgs) {
          const dr = dlg.getBoundingClientRect();
          if (dr.width > 120 && dr.height > 80) return true;
        }
        return false;
      })
      .catch(() => false);

    if (!isNowOpen && Number.isFinite(target.x) && Number.isFinite(target.y)) {
      await page.mouse.click(target.x, target.y).catch(() => {});
    }
    return true;
  }

  async _probeVideoFileMeta(filePath) {
    try {
      if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).size < 2048) {
        return { valid: false, w: 0, h: 0, dur: 0 };
      }
      const ffmpegBin = detectFfmpegPath();
      const stderrTxt = await new Promise((resolve) => {
        execFile(ffmpegBin, ["-hide_banner", "-i", filePath], { timeout: 15000, windowsHide: true }, (_err, stdout, stderr) => {
          resolve(`${stderr || ""}\n${stdout || ""}`);
        });
      });
      const dimMatch = stderrTxt.match(/Stream\s+#\d+:\d+[^\n]*Video:[^\n]*?\b(\d{2,5})x(\d{2,5})\b/i);
      const durMatch = stderrTxt.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/i);
      const w = dimMatch ? parseInt(dimMatch[1], 10) || 0 : 0;
      const h = dimMatch ? parseInt(dimMatch[2], 10) || 0 : 0;
      const dur = durMatch
        ? (parseInt(durMatch[1], 10) || 0) * 3600 +
          (parseInt(durMatch[2], 10) || 0) * 60 +
          (parseFloat(durMatch[3]) || 0)
        : 0;
      const hasAudio = /Stream\s+#\d+:\d+[^\n]*Audio:/i.test(stderrTxt);
      return { valid: w > 0 && h > 0, w, h, dur, hasAudio };
    } catch {
      return { valid: false, w: 0, h: 0, dur: 0, hasAudio: false };
    }
  }

  async _verifyValidMp4File(filePath) {
    try {
      if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).size < 4096) {
        return false;
      }
      const meta = await this._probeVideoFileMeta(filePath);
      if (!meta?.valid || meta.w <= 0 || meta.h <= 0) {
        return false;
      }
      // Hard firewall against Muse's 480x480 square mascot avatar animations (real Muse deliverables are always >= 720p, e.g. 1280x720 / 720x1280+)
      if ((meta.w === meta.h && meta.w <= 600) || Math.max(meta.w, meta.h) < 600) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  _filterVideoAttachments(atts = []) {
    return atts.filter((a) => {
      const hasVideo = !!a.hasVideo;
      const src = a.src || "";
      const vSrc = a.vSrc || "";
      return hasVideo || !!vSrc || this._isVideoUrlLike(src);
    });
  }

  async _fetchPageUrlToFile(page, srcUrl, dstPath) {
    const slotKey = `__painBlob_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const chunkSize = 4 * 1024 * 1024;
    try {
      const meta = await page.evaluate(
        async (u, key) => {
          try {
            if (!u) return { ok: false, err: "no-media-src" };
            const resolved = u.startsWith("blob:") || u.startsWith("data:") ? u : new URL(u, window.location.origin).href;
            const opts = resolved.startsWith("blob:") || resolved.startsWith("data:") ? {} : { credentials: "include" };
            const r = await fetch(resolved, opts);
            if (!r.ok) return { ok: false, err: "media-http-" + r.status };
            const ct = (r.headers.get("content-type") || "").toLowerCase();
            if (ct.includes("text/html")) return { ok: false, err: "unexpected-html-response" };
            const b = await r.blob();
            window[key] = b;
            return { ok: true, mime: b.type || ct || "", size: b.size, url: resolved };
          } catch (e) {
            return { ok: false, err: String(e) };
          }
        },
        srcUrl,
        slotKey
      );

      if (!meta?.ok || !meta.size || meta.size <= 1024) {
        throw new Error(meta?.err || "empty-video-blob");
      }

      const tmpPath = `${dstPath}.part`;
      const fd = fs.openSync(tmpPath, "w");
      try {
        let offset = 0;
        while (offset < meta.size) {
          const end = Math.min(meta.size, offset + chunkSize);
          const chunkRes = await page.evaluate(
            async (key, start, stop) => {
              try {
                const b = window[key];
                if (!b) return { ok: false, err: "missing-blob-slot" };
                const ab = await b.slice(start, stop).arrayBuffer();
                const bytes = new Uint8Array(ab);
                let s = "";
                for (let i = 0; i < bytes.length; i += 32768) {
                  s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
                }
                return { ok: true, b64: btoa(s), len: bytes.length };
              } catch (e) {
                return { ok: false, err: String(e) };
              }
            },
            slotKey,
            offset,
            end
          );
          if (!chunkRes?.ok) {
            throw new Error(chunkRes?.err || "chunk-read-failed");
          }
          const buf = Buffer.from(chunkRes.b64, "base64");
          fs.writeSync(fd, buf);
          offset = end;
        }
      } finally {
        fs.closeSync(fd);
      }

      fs.renameSync(tmpPath, dstPath);
      return { size: meta.size, mime: meta.mime };
    } finally {
      await page
        .evaluate((key) => {
          try {
            delete window[key];
          } catch {}
        }, slotKey)
        .catch(() => {});
    }
  }

  async _downloadHttpDirectToFile(srcUrl, dstPath, cookies = {}) {
    if (!srcUrl || /^blob:|^data:/i.test(srcUrl)) {
      throw new Error("not-http-url");
    }
    const targetUrl = srcUrl.startsWith("/") ? `https://muse.ai${srcUrl}` : srcUrl;
    const u = new URL(targetUrl);
    const isMuseHost = /(?:^|\.)muse\.ai$/i.test(u.hostname);
    const cookieHdr = isMuseHost
      ? Object.entries(cookies || {})
          .filter(([, v]) => !!v)
          .map(([k, v]) => `${k}=${v}`)
          .join("; ")
      : "";

    const resp = await fetch(targetUrl, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
        Referer: "https://muse.ai/",
        ...(cookieHdr ? { Cookie: cookieHdr } : {})
      },
      signal: AbortSignal.timeout(90000)
    });
    if (!resp.ok) {
      throw new Error(`direct-http-${resp.status}`);
    }
    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("text/html")) {
      throw new Error("direct-http-html-response");
    }
    const ab = await resp.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.length < 2048) {
      throw new Error("direct-http-too-small");
    }
    const tmpPath = `${dstPath}.http.part`;
    fs.writeFileSync(tmpPath, buf);
    fs.renameSync(tmpPath, dstPath);
    return { size: buf.length, mime: ct };
  }

  async _triggerNativeBrowserVideoDownload(page, dstPath, account = null, videoCapture = null) {
    const dlDir = `${dstPath}_cdpdl_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
    fs.mkdirSync(dlDir, { recursive: true });
    const client = await page.createCDPSession();
    try {
      const browserCtx = typeof page.browserContext === "function" ? page.browserContext() : null;
      const browserContextId = browserCtx?.id || browserCtx?._contextId || undefined;

      // 1) Set native per-context download behavior (Puppeteer v24 API + CDP Browser + CDP Page fallback)
      if (browserCtx && typeof browserCtx.setDownloadBehavior === "function") {
        await browserCtx
          .setDownloadBehavior({
            policy: "allow",
            downloadPath: dlDir
          })
          .catch(() => {});
      }
      await client
        .send("Browser.setDownloadBehavior", {
          behavior: "allow",
          downloadPath: dlDir,
          ...(browserContextId ? { browserContextId } : {}),
          eventsEnabled: true
        })
        .catch(() => {});
      await client
        .send("Page.setDownloadBehavior", {
          behavior: "allow",
          downloadPath: dlDir
        })
        .catch(() => {});

      const clickDownloadInDom = async (preferCoordsOnlyForMenu = false) =>
        page
          .evaluate((coordsOnlyMenu) => {
            const allBubbles = Array.from(document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]')).filter(
              (b) =>
                !b.closest('[data-testid*="status-panel"], [data-testid*="side-chats"]') &&
                !b.parentElement?.closest('div[class*="hatch-chat-groupable-bubble"]')
            );
            let lastUserBubble = null;
            for (const b of allBubbles) {
              const cls = b.className || "";
              const txt = (b.innerText || "").trim();
              const isUser =
                /chat-user-bubble/.test(cls) ||
                (!/hatch-agent-bubble-bg|chat-agent-bubble/.test(cls) && /^You:\s/i.test(txt));
              if (isUser) lastUserBubble = b;
            }

            const isAfterLastUserOrDialog = (el) => {
              if (!el || !el.closest) return false;
              if (el.closest('[data-testid*="status-panel"], [data-testid*="side-chats"], [class*="chat-user-bubble"]')) {
                return false;
              }
              if (el.closest('[data-hatch-media-lightbox="true"], [role="dialog"], dialog, [data-hatch-video-fullscreen]')) {
                return true;
              }
              if (el.closest("form, nav, aside, header")) return false;
              if (!lastUserBubble) return true;
              return Boolean(lastUserBubble.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
            };

            const vids = Array.from(document.querySelectorAll("video")).filter(
              (v) =>
                isAfterLastUserOrDialog(v) &&
                !v.hasAttribute("data-hatch-avatar-layer") &&
                !v.hasAttribute("data-hatch-avatar-slot") &&
                v.getAttribute("aria-hidden") !== "true" &&
                !v.closest('[data-hatch-avatar-stage], [data-hatch-avatar-host], [aria-hidden="true"]') &&
                !/\/videos\/avatars\/|workspace\/avatars\/|avatar/i.test(v.currentSrc || v.src || "")
            );
            const lastVid = vids[vids.length - 1];
            if (lastVid) {
              const msgWrap =
                lastVid.closest('[data-hatch-media-lightbox="true"], [role="dialog"], [data-hatch-video-fullscreen], [data-hatch-video-wrapper="true"], [class*="group/msg"], [class*="group/message"]') ||
                lastVid.parentElement;
              if (msgWrap) {
                msgWrap.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
                msgWrap.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
              }
              lastVid.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
              lastVid.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            }

            const lightboxOpen = Array.from(
              document.querySelectorAll('[data-hatch-media-lightbox="true"], [role="dialog"], dialog[open], [data-hatch-video-fullscreen]')
            ).some((d) => {
              const r = d.getBoundingClientRect();
              return r.width > 120 && r.height > 80;
            });

            const dlCandidates = Array.from(
              document.querySelectorAll('a[download], button, [role="button"], [role="menuitem"], [role="option"], a[href]')
            ).filter((el) => {
              if (el.getAttribute("role") === "menuitem" || el.getAttribute("role") === "option") {
                return !el.closest('[data-testid*="landing-app-download"]');
              }
              return isAfterLastUserOrDialog(el);
            });

            for (let i = dlCandidates.length - 1; i >= 0; i--) {
              const el = dlCandidates[i];
              if (el.closest('[data-testid*="landing-app-download"]')) continue;
              if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
              const rawText = (el.innerText || "").trim();
              const ariaLbl = (el.getAttribute("aria-label") || "").trim();
              const titleLbl = (el.getAttribute("title") || "").trim();
              const tidLbl = (el.getAttribute("data-testid") || "").trim();
              const label = [ariaLbl, titleLbl, tidLbl, rawText].join(" ").trim();
              const cleanTxt = (rawText || ariaLbl || titleLbl).trim();
              if (
                /download\s+app|tải\s*ứng\s*dụng|save\s+this\s+login|more\s+options|pop\s+turn|\b(?:copy|delete|close|share|reply)\b/i.test(
                  label
                )
              ) {
                continue;
              }
              const inDeliverableScope = !!el.closest(
                '[data-hatch-media-lightbox="true"], [role="dialog"], dialog, [data-hatch-video-fullscreen], [data-hatch-video-wrapper="true"], [data-hatch-thread-media], [data-testid*="attachment"], [data-testid*="artifact"]'
              );
              const isMenuItem =
                el.getAttribute("role") === "menuitem" || el.getAttribute("role") === "option";
              const isSaveWord = /^(?:save|save\s+(?:video|file|media)|lưu(?:\s+video)?|保存|حفظ)$/i.test(cleanTxt);
              const isMenuItemDl =
                isMenuItem &&
                (/\b(?:download|tải\s*xuống|tải|下载|下載|تنزيل)\b/i.test(label) || (lightboxOpen && isSaveWord));
              const isExplicitVideoDl =
                /download\s*video|tải\s*video|下载视频|下載影片|تنزيل الفيديو/i.test(label) ||
                (el.tagName === "A" && el.hasAttribute("download"));
              const isGenericDlInCard =
                inDeliverableScope &&
                (/\b(?:download|tải\s*xuống|tải|下载|下載|تنزيل)\b/i.test(label) || isSaveWord);
              if (isExplicitVideoDl || isGenericDlInCard || isMenuItemDl) {
                try {
                  el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
                } catch {}
                const r = el.getBoundingClientRect();
                const coords =
                  el.tagName !== "A" && r.width > 2 && r.height > 2
                    ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
                    : { x: null, y: null };
                if (isMenuItem && coordsOnlyMenu && Number.isFinite(coords.x) && Number.isFinite(coords.y)) {
                  return { clicked: true, coordsOnly: true, x: coords.x, y: coords.y, isMenuItem: true };
                }
                el.click();
                return { clicked: true, x: coords.x, y: coords.y, isMenuItem };
              }
            }
            return null;
          }, preferCoordsOnlyForMenu)
          .catch(() => null);

      // Hover the video wrapper / last agent message via real CDP mouse so Muse's hover-only "Download video" toolbar mounts cleanly
      const hoverPt = await page
        .evaluate(() => {
          const wrappers = Array.from(document.querySelectorAll('[data-hatch-video-wrapper="true"]')).filter(
            (el) => !el.closest('[data-hatch-avatar-stage], [data-hatch-avatar-host], [aria-hidden="true"]')
          );
          const target =
            wrappers[wrappers.length - 1] ||
            Array.from(document.querySelectorAll('div[class*="group/msg"], div[class*="group/message"]')).pop();
          if (!target) return null;
          try {
            target.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
          } catch {}
          const r = target.getBoundingClientRect();
          return r.width > 4 && r.height > 4
            ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(r.height / 2, 40)) }
            : null;
        })
        .catch(() => null);
      if (hoverPt) {
        await page.mouse.move(hoverPt.x, hoverPt.y).catch(() => {});
        await new Promise((r) => setTimeout(r, 180));
      }

      const tryOpenMoreMenuDownload = async () => {
        // Poll up to ~4.5s for Lightbox "More options" trigger to become enabled if media preview is still loading
        let moreInfo = null;
        for (let waitTry = 0; waitTry < 15; waitTry++) {
          moreInfo = await page
            .evaluate(() => {
              const openMenu = document.querySelector('[role="menu"]');
              if (openMenu) {
                const mr = openMenu.getBoundingClientRect();
                if (mr.width > 20 && mr.height > 20) {
                  return { menuAlreadyOpen: true };
                }
              }

              // Priority A: Lightbox header's "More options" button ([data-hatch-media-lightbox="true"] / [role="dialog"] / [data-hatch-video-fullscreen])
              const openDlgs = Array.from(
                document.querySelectorAll('[data-hatch-media-lightbox="true"], [role="dialog"], dialog[open], [data-hatch-video-fullscreen]')
              ).filter((d) => {
                const r = d.getBoundingClientRect();
                return r.width > 120 && r.height > 80;
              });
              const moreRe = /^(?:more\s+options|more|tùy\s+chọn(?:\s+khác)?|更多.*)$/i;
              const isMoreBtn = (el) => {
                const al = (el.getAttribute("aria-label") || "").trim();
                const tt = (el.getAttribute("title") || "").trim();
                const it = (el.innerText || "").trim();
                const tid = (el.getAttribute("data-testid") || "").toLowerCase();
                return moreRe.test(al) || moreRe.test(tt) || moreRe.test(it) || tid.includes("more-options");
              };

              for (let i = openDlgs.length - 1; i >= 0; i--) {
                const dlg = openDlgs[i];
                const dlgBtns = Array.from(dlg.querySelectorAll("button, [role=button]")).filter(isMoreBtn);
                for (const btn of dlgBtns) {
                  const disabled = btn.disabled || btn.getAttribute("aria-disabled") === "true" || btn.getAttribute("aria-busy") === "true";
                  if (disabled) return { waitDisabled: true };
                  try { btn.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }); } catch {}
                  const r = btn.getBoundingClientRect();
                  if (r.width > 2 && r.height > 2) {
                    return {
                      inLightbox: true,
                      x: Math.round(r.left + r.width / 2),
                      y: Math.round(r.top + r.height / 2)
                    };
                  }
                }
              }

              // Priority B: Chat bubble's "More options" button
              const allBubbles = Array.from(document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]')).filter(
                (b) =>
                  !b.closest('[data-testid*="status-panel"], [data-testid*="side-chats"]') &&
                  !b.parentElement?.closest('div[class*="hatch-chat-groupable-bubble"]')
              );
              let lastUserBubble = null;
              for (const b of allBubbles) {
                const cls = b.className || "";
                const txt = (b.innerText || "").trim();
                if (/chat-user-bubble/.test(cls) || (!/hatch-agent-bubble-bg|chat-agent-bubble/.test(cls) && /^You:\s/i.test(txt))) {
                  lastUserBubble = b;
                }
              }
              const agentBubbles = allBubbles.filter(
                (b) => !lastUserBubble || Boolean(lastUserBubble.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
              );
              const lastAgentBubble = agentBubbles[agentBubbles.length - 1];
              if (lastAgentBubble) {
                const wrap = lastAgentBubble.closest('[class*="group/msg"], [class*="group/message"]') || lastAgentBubble;
                wrap.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
                wrap.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
              }
              const btns = Array.from(document.querySelectorAll("button, [role=button]")).filter((el) => {
                if (el.closest('form, nav, aside, header, [data-testid*="status-panel"], [data-testid*="side-chats"], [class*="chat-user-bubble"]')) {
                  return false;
                }
                if (lastUserBubble && !(lastUserBubble.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) {
                  return false;
                }
                return isMoreBtn(el);
              });
              const target = btns[btns.length - 1];
              if (!target) return null;
              if (target.disabled || target.getAttribute("aria-disabled") === "true") return { waitDisabled: true };
              try { target.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }); } catch {}
              const r = target.getBoundingClientRect();
              return r.width > 2 && r.height > 2
                ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
                : null;
            })
            .catch(() => null);

          if (!moreInfo || !moreInfo.waitDisabled) break;
          await new Promise((r) => setTimeout(r, 300));
        }

        if (!moreInfo || moreInfo.waitDisabled) return null;

        if (!moreInfo.menuAlreadyOpen && Number.isFinite(moreInfo.x) && Number.isFinite(moreInfo.y)) {
          // Radix DropdownMenuTrigger opens on pointerdown: send ONE trusted CDP mouse click (do NOT combine DOM .click() + mouse.click!)
          await page.mouse.move(moreInfo.x, moreInfo.y).catch(() => {});
          await page.mouse.click(moreInfo.x, moreInfo.y).catch(() => {});
          await new Promise((r) => setTimeout(r, 350));
        }

        let hit = await clickDownloadInDom(true);
        if (hit && hit.isMenuItem && Number.isFinite(hit.x) && Number.isFinite(hit.y)) {
          if (hit.coordsOnly) {
            await page.mouse.move(hit.x, hit.y).catch(() => {});
            await page.mouse.click(hit.x, hit.y).catch(() => {});
          }
          await new Promise((r) => setTimeout(r, 240));
          const menuStillOpen = await page
            .evaluate(() => {
              const m = document.querySelector('[role="menu"]');
              if (!m) return false;
              const r = m.getBoundingClientRect();
              return r.width > 20 && r.height > 20;
            })
            .catch(() => false);
          if (menuStillOpen) {
            await clickDownloadInDom(false);
          }
        }
        return hit;
      };

      if (videoCapture) {
        videoCapture.deliverableReady = true;
      }

      const dlBlobCountBefore = await page
        .evaluate(() => (Array.isArray(window.__painCapturedDownloadBlobs) ? window.__painCapturedDownloadBlobs.length : 0))
        .catch(() => 0);
      const dlCountBefore = await page
        .evaluate(() => (Array.isArray(window.__painCapturedDownloads) ? window.__painCapturedDownloads.length : 0))
        .catch(() => 0);
      const urlCountBefore = videoCapture?.urls?.length || 0;

      // 1) Try direct visible "Download video" (e.g. Hover toolbar) or explicit Lightbox Save button first
      let clickedMeta = await clickDownloadInDom();
      // 2) Immediately check Lightbox/bubble "More options" -> "Save" / "Download" when no direct button is mounted yet
      if (!clickedMeta) {
        clickedMeta = await tryOpenMoreMenuDownload();
      }
      // 3) Retry opening lazy card + checking direct/menu up to 2 times if Lightbox/DOM was still loading
      for (let retry = 0; !clickedMeta && retry < 2; retry++) {
        await this._tryOpenLazyVideoCard(page, videoCapture);
        await new Promise((r) => setTimeout(r, 1400));
        clickedMeta = await clickDownloadInDom();
        if (!clickedMeta) {
          clickedMeta = await tryOpenMoreMenuDownload();
        }
      }

      if (!clickedMeta) {
        throw new Error("no-download-button-found");
      }

      const startWaitAt = Date.now();
      let tEnd = startWaitAt + 45000;
      const hardMaxEnd = startWaitAt + 120000;
      let lastPartialBytes = 0;
      let lastPartialGrowthAt = startWaitAt;
      let triedMouseDlFallback = false;

      while (Date.now() < tEnd) {
        await new Promise((r) => setTimeout(r, 450));

        // Extend timeout up to 120s while Muse Lightbox / Download button shows active async Noise fetch (aria-busy="true")
        const isBusySaving = await page
          .evaluate(() => {
            const busyEl = document.querySelector(
              '[data-hatch-media-lightbox="true"] [aria-busy="true"], [role="dialog"] [aria-busy="true"], button[aria-busy="true"]'
            );
            if (busyEl) return true;
            const dlgs = document.querySelectorAll('[data-hatch-media-lightbox="true"], [role="dialog"]');
            for (const d of dlgs) {
              if (/\b(?:saving|downloading|preparing|loading\s+video)\b/i.test(d.innerText || "")) return true;
            }
            return false;
          })
          .catch(() => false);
        if (isBusySaving) {
          tEnd = Math.min(hardMaxEnd, Math.max(tEnd, Date.now() + 25000));
        }

        // 1) Check CDP download folder (including active .crdownload progress extension up to 120s)
        const files = fs.readdirSync(dlDir);
        const partialBytes = files
          .filter((f) => f.endsWith(".crdownload") || f.endsWith(".tmp"))
          .reduce((acc, f) => {
            try {
              return acc + fs.statSync(path.join(dlDir, f)).size;
            } catch {
              return acc;
            }
          }, 0);
        if (partialBytes > lastPartialBytes) {
          lastPartialBytes = partialBytes;
          lastPartialGrowthAt = Date.now();
          tEnd = Math.min(hardMaxEnd, Math.max(tEnd, Date.now() + 20000));
        }

        const finished = files.find(
          (f) => !f.endsWith(".crdownload") && !f.endsWith(".tmp") && fs.statSync(path.join(dlDir, f)).size > 4096
        );
        if (finished) {
          fs.copyFileSync(path.join(dlDir, finished), dstPath);
          if (await this._verifyValidMp4File(dstPath)) {
            return { size: fs.statSync(dstPath).size, mime: "video/mp4" };
          }
          try { fs.unlinkSync(dstPath); } catch {}
        }

        // 2) Check if clicking Save/Download captured an explicit <a download href="blob:..."> Blob (survives synchronous revokeObjectURL, immune to avatar loops!)
        const dlBlobCountNow = await page
          .evaluate(() => (Array.isArray(window.__painCapturedDownloadBlobs) ? window.__painCapturedDownloadBlobs.length : 0))
          .catch(() => 0);
        if (dlBlobCountNow > dlBlobCountBefore) {
          try {
            const res = await this._streamCapturedWindowBlobToFile(page, dstPath);
            if (await this._verifyValidMp4File(dstPath)) return res;
            try { fs.unlinkSync(dstPath); } catch {}
          } catch {}
        }

        // 3) Check if clicking Download triggered HTMLAnchorElement.prototype.click with a fetchable href or blob: map entry
        const dlInfo = await page
          .evaluate((prevCnt) => {
            const arr = Array.isArray(window.__painCapturedDownloads) ? window.__painCapturedDownloads : [];
            return {
              len: arr.length,
              href: arr.length > prevCnt ? arr[arr.length - 1]?.href || "" : ""
            };
          }, dlCountBefore)
          .catch(() => ({ len: dlCountBefore, href: "" }));
        const latestDlHref = dlInfo.href || "";
        if (latestDlHref && !this._isMuseAvatarOrUiUrl(latestDlHref)) {
          if (/^blob:/i.test(latestDlHref)) {
            try {
              const res = await this._streamCapturedWindowBlobToFile(page, dstPath, latestDlHref);
              if (await this._verifyValidMp4File(dstPath)) return res;
              try { fs.unlinkSync(dstPath); } catch {}
            } catch {}
          }
          try {
            const res = await this._fetchPageUrlToFile(page, latestDlHref, dstPath);
            if (await this._verifyValidMp4File(dstPath)) return res;
            try { fs.unlinkSync(dstPath); } catch {}
          } catch {
            try {
              const freshCookies =
                (await this._harvestCookiesFromPage(page).catch(() => null))?.cookies || account?.cookies || {};
              const res = await this._downloadHttpDirectToFile(latestDlHref, dstPath, freshCookies);
              if (await this._verifyValidMp4File(dstPath)) return res;
              try { fs.unlinkSync(dstPath); } catch {}
            } catch {}
          }
        }

        // If DOM click on a NON-menu button didn't start any download after 1.5s, click its coordinates via trusted CDP mouse
        // (NEVER fire on menu items because the Radix menu already closed and clicking (x,y) hits the Lightbox backdrop!)
        if (
          !triedMouseDlFallback &&
          !clickedMeta.isMenuItem &&
          !isBusySaving &&
          Date.now() - startWaitAt > 1500 &&
          files.length === 0 &&
          dlBlobCountNow === dlBlobCountBefore &&
          dlInfo.len === dlCountBefore &&
          (videoCapture?.urls?.length || 0) === urlCountBefore &&
          Number.isFinite(clickedMeta.x) &&
          Number.isFinite(clickedMeta.y)
        ) {
          triedMouseDlFallback = true;
          await page.mouse.click(clickedMeta.x, clickedMeta.y).catch(() => {});
        }

        // 4) Check if clicking "Download video" triggered an HTTP video response
        if (videoCapture && videoCapture.urls.length > urlCountBefore) {
          const newestUrl = videoCapture.urls[videoCapture.urls.length - 1];
          if (videoCapture.buffers.has(newestUrl)) {
            const buf = videoCapture.buffers.get(newestUrl);
            if (buf && buf.length > 8192) {
              fs.writeFileSync(dstPath, buf);
              if (await this._verifyValidMp4File(dstPath)) {
                return { size: buf.length, mime: "video/mp4" };
              }
              try { fs.unlinkSync(dstPath); } catch {}
            }
          }
          try {
            const res = await this._fetchPageUrlToFile(page, newestUrl, dstPath);
            if (await this._verifyValidMp4File(dstPath)) return res;
            try { fs.unlinkSync(dstPath); } catch {}
          } catch {
            try {
              const freshCookies =
                (await this._harvestCookiesFromPage(page).catch(() => null))?.cookies || account?.cookies || {};
              const res = await this._downloadHttpDirectToFile(newestUrl, dstPath, freshCookies);
              if (await this._verifyValidMp4File(dstPath)) return res;
              try { fs.unlinkSync(dstPath); } catch {}
            } catch {}
          }
        }
      }
      throw new Error("native-download-timeout");
    } finally {
      await client.detach().catch(() => {});
      try {
        fs.rmSync(dlDir, { recursive: true, force: true });
      } catch {}
    }
  }

  async _extractBlobToFile(page, srcUrl, dstPath, account = null, videoCapture = null) {
    const errors = [];
    const isPlaceholder = !srcUrl || srcUrl === "pending:native-download";

    // Strategy 0a: Instant cached full 200 OK network video buffer (validated by FFmpeg probe!)
    try {
      if (!isPlaceholder && videoCapture?.buffers?.has(srcUrl)) {
        const buf = videoCapture.buffers.get(srcUrl);
        if (buf && buf.length > 8192) {
          fs.writeFileSync(dstPath, buf);
          if (await this._verifyValidMp4File(dstPath)) {
            return { size: buf.length, mime: "video/mp4" };
          }
          try { fs.unlinkSync(dstPath); } catch {}
          errors.push("netBuf:invalid-mp4");
        }
      } else if (isPlaceholder && videoCapture?.buffers?.size > 0) {
        const buffersArr = Array.from(videoCapture.buffers.values());
        const latestBuf = buffersArr[buffersArr.length - 1];
        if (latestBuf && latestBuf.length > 8192) {
          fs.writeFileSync(dstPath, latestBuf);
          if (await this._verifyValidMp4File(dstPath)) {
            return { size: latestBuf.length, mime: "video/mp4" };
          }
          try { fs.unlinkSync(dstPath); } catch {}
          errors.push("netBuf:invalid-mp4");
        }
      }
    } catch (e0a) {
      errors.push(`netBuf:${e0a.message}`);
    }

    const candidateUrls = [];
    if (!isPlaceholder && srcUrl && !this._isMuseAvatarOrUiUrl(srcUrl)) {
      candidateUrls.push(srcUrl);
    }
    if (Array.isArray(videoCapture?.urls)) {
      for (let i = videoCapture.urls.length - 1; i >= 0; i--) {
        const u = videoCapture.urls[i];
        if (u && !this._isMuseAvatarOrUiUrl(u) && !candidateUrls.includes(u)) {
          candidateUrls.push(u);
        }
      }
    }

    // Strategy 1: In-page fetch with credentials: 'include' (handles exact DOM Blob URLs & same-origin /api/session/fileserver-read)
    for (const u of candidateUrls) {
      try {
        const res = await this._fetchPageUrlToFile(page, u, dstPath);
        if (await this._verifyValidMp4File(dstPath)) return res;
        try { fs.unlinkSync(dstPath); } catch {}
        errors.push("pageFetch:invalid-mp4");
      } catch (e1) {
        errors.push(`pageFetch:${e1.message}`);
        if (/^blob:/i.test(u)) {
          try {
            const res = await this._streamCapturedWindowBlobToFile(page, dstPath, u);
            if (await this._verifyValidMp4File(dstPath)) return res;
            try { fs.unlinkSync(dstPath); } catch {}
            errors.push("blobMap:invalid-mp4");
          } catch (e1b) {
            errors.push(`blobMap:${e1b.message}`);
          }
        }
      }
    }

    // Strategy 1b: Explicit <a download> Blob already captured in window.__painCapturedDownloadBlobs
    try {
      const res = await this._streamCapturedWindowBlobToFile(page, dstPath, isPlaceholder ? "" : /^blob:/i.test(srcUrl) ? srcUrl : "");
      if (await this._verifyValidMp4File(dstPath)) return res;
      try { fs.unlinkSync(dstPath); } catch {}
    } catch (e0b) {
      if (!isPlaceholder) errors.push(`capBlob:${e0b.message}`);
    }

    // Strategy 2: Direct Node.js HTTP stream with account cookies (handles CORS-restricted CDN URLs & /api/video-proxy)
    let freshCookies = null;
    for (const u of candidateUrls) {
      if (/^blob:|^data:/i.test(u)) continue;
      try {
        if (!freshCookies) {
          freshCookies = (await this._harvestCookiesFromPage(page).catch(() => null))?.cookies || account?.cookies || {};
        }
        const res = await this._downloadHttpDirectToFile(u, dstPath, freshCookies);
        if (await this._verifyValidMp4File(dstPath)) return res;
        try { fs.unlinkSync(dstPath); } catch {}
        errors.push("directHttp:invalid-mp4");
      } catch (e2) {
        errors.push(`directHttp:${e2.message}`);
      }
    }

    // Strategy 3: Open lazy video card / Media Lightbox and wait up to 4.5s for Lightbox <video src="blob:..."> to mount over Noise
    try {
      await this._tryOpenLazyVideoCard(page, videoCapture);
      let latestSrc = "";
      for (let poll = 0; poll < 9; poll++) {
        await new Promise((r) => setTimeout(r, 500));
        const latestAtts = this._filterVideoAttachments(await this._collectPageAttachments(page));
        const last = latestAtts[latestAtts.length - 1];
        const candSrc =
          (last ? last.vSrc || last.src || "" : "") ||
          (videoCapture?.urls?.length ? videoCapture.urls[videoCapture.urls.length - 1] : "");
        if (candSrc && !this._isMuseAvatarOrUiUrl(candSrc)) {
          latestSrc = candSrc;
          break;
        }
      }

      if (videoCapture?.buffers?.size > 0) {
        const buffersArr = Array.from(videoCapture.buffers.values());
        const latestBuf = buffersArr[buffersArr.length - 1];
        if (latestBuf && latestBuf.length > 8192) {
          fs.writeFileSync(dstPath, latestBuf);
          if (await this._verifyValidMp4File(dstPath)) {
            return { size: latestBuf.length, mime: "video/mp4" };
          }
          try { fs.unlinkSync(dstPath); } catch {}
        }
      }

      if (latestSrc) {
        try {
          const res = await this._fetchPageUrlToFile(page, latestSrc, dstPath);
          if (await this._verifyValidMp4File(dstPath)) return res;
          try { fs.unlinkSync(dstPath); } catch {}
        } catch {
          if (/^blob:/i.test(latestSrc)) {
            try {
              const res = await this._streamCapturedWindowBlobToFile(page, dstPath, latestSrc);
              if (await this._verifyValidMp4File(dstPath)) return res;
              try { fs.unlinkSync(dstPath); } catch {}
            } catch {}
          } else {
            const cookiesNow =
              freshCookies || (await this._harvestCookiesFromPage(page).catch(() => null))?.cookies || account?.cookies || {};
            const res = await this._downloadHttpDirectToFile(latestSrc, dstPath, cookiesNow);
            if (await this._verifyValidMp4File(dstPath)) return res;
            try { fs.unlinkSync(dstPath); } catch {}
          }
        }
      }
    } catch (e3) {
      errors.push(`refreshDom:${e3.message}`);
    }

    // Strategy 4: Trigger Muse.ai's native "Download video" button via isolated-context BrowserContext/CDP download
    try {
      return await this._triggerNativeBrowserVideoDownload(page, dstPath, account, videoCapture);
    } catch (e4) {
      errors.push(`nativeDl:${e4.message}`);
    }

    throw new Error(`Không tải được file video từ Muse.ai (${errors.join(" | ")})`);
  }

  async _runSingleSideChatAttempt({
    account,
    fullPrompt,
    resolution = "",
    refImage,
    outputDir,
    customSaveDir,
    deterministicFilename,
    sceneIndex,
    signal,
    onProgress
  }) {
    const browser = await this._ensureHeadlessBrowser();
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    const videoCapture = await this._installPageVideoCapture(page);

    let pageClosedEarly = false;
    try {
      await page.setViewport({ width: 1440, height: 2400 });
      await this._applyCookiesToPage(page, account.cookies, account.cookies_exp);

      // Serialize initial /thread/new cold navigation + hydration to at most 4 concurrent tabs
      // so opening 20 accounts at once never starves Chrome main thread!
      await this._withNavigationSlot(async () => {
        onProgress(10, `[${account.name}] Đang mở phiên Muse-Pain (/thread/new)...`);
        await page.goto("https://muse.ai/thread/new", { waitUntil: "domcontentloaded", timeout: 45000 });

        let hasTa = false;
        for (let reloadTry = 0; reloadTry < 2 && !hasTa; reloadTry++) {
          if (reloadTry > 0) {
            await page.reload({ waitUntil: "domcontentloaded", timeout: 40000 }).catch(() => {});
          }
          for (let i = 0; i < 140; i++) {
            if (await page.evaluate(() => !!document.querySelector("textarea")).catch(() => false)) {
              hasTa = true;
              break;
            }
            if (i > 12) {
              const bodyTxtEarly = await page
                .evaluate(() => (document.body?.innerText || "").slice(0, 600).toLowerCase())
                .catch(() => "");
              if (/log in|sign in|create an account|đăng nhập|account disabled|account suspended|checkpoint|your account has been locked/i.test(bodyTxtEarly)) {
                const err = new Error(`Tài khoản ${account.name} đã bị tự động đăng xuất khỏi Muse.ai (TK Die).`);
                err.isAuthError = true;
                throw err;
              }
            }
            await sleep(250, signal);
          }
        }
        if (!hasTa) {
          const bodyTxt = await page
            .evaluate(() => (document.body?.innerText || "").slice(0, 1000).toLowerCase())
            .catch(() => "");
          if (/log in|sign in|create an account|đăng nhập|account disabled|account suspended|checkpoint|your account has been locked/i.test(bodyTxt)) {
            const err = new Error(`Tài khoản ${account.name} đã bị tự động đăng xuất khỏi Muse.ai (TK Die).`);
            err.isAuthError = true;
            throw err;
          }
          throw new Error(`Tải trang Muse.ai (${account.name}) quá thời gian chờ.`);
        }

        await this._waitWsReady(page, 30000, signal);
      }, 4);

      // Serialize the Side Chat creation + attachment + prompt submission per-account
      // so concurrent tasks on the SAME account never collide on /thread/new!
      const baselineSources = new Set();
      let attsBeforeCount = 0;
      let matchingBeforeCount = 0;

      // If another parallel scene just marked this account quota_exhausted while this page was loading, abort immediately
      if (this._isAccountQuotaActive(account)) {
        const err = new Error(`Tài khoản ${account.name} đang trong thời gian chờ reset lượt tạo video.`);
        err.isQuotaError = true;
        err.alreadyMarkedQuota = true;
        err.isRetryableSideChat = true;
        throw err;
      }

      const sendLockKey = String(account.vmId || account.savedAccountId || account.id).trim();
      await this._withAccountSendLock(sendLockKey, async () => {
        if (this._isAccountQuotaActive(account)) {
          const err = new Error(`Tài khoản ${account.name} đang trong thời gian chờ reset lượt tạo video.`);
          err.isQuotaError = true;
          err.alreadyMarkedQuota = true;
          err.isRetryableSideChat = true;
          throw err;
        }
        onProgress(16, `[${account.name}] Đang khởi tạo đoạn chat phụ mới (New Side Chat)...`);
        await this._openFreshSideChat(page, signal);
        await this._scrollBottom(page);

        if (refImage && refImage.base64) {
          onProgress(22, `[${account.name}] Đang đính kèm ảnh tham chiếu...`);
          await this._attachImage(page, refImage, signal);
        } else {
          await this._clearAttachments(page, signal);
        }

        const attsBefore = await this._collectPageAttachments(page);
        attsBeforeCount = attsBefore.length;
        const matchingBefore = this._filterVideoAttachments(attsBefore);
        matchingBeforeCount = matchingBefore.length;
        for (const a of attsBefore) {
          if (a.src) baselineSources.add(a.src);
          if (a.vSrc) baselineSources.add(a.vSrc);
          if (a.iSrc) baselineSources.add(a.iSrc);
        }

        const allDomVidSrcsBefore = await page
          .evaluate(() =>
            Array.from(document.querySelectorAll("video"))
              .map((v) => v.currentSrc || v.src || v.getAttribute("src") || "")
              .filter(Boolean)
          )
          .catch(() => []);
        for (const s of allDomVidSrcsBefore) baselineSources.add(s);

        await page
          .evaluate(() => {
            if (typeof window.__painRefreshAvatarBlobUrls === "function") {
              window.__painRefreshAvatarBlobUrls();
            }
            window.__painCapturedDownloadBlobs = [];
            window.__painCapturedDownloads = [];
          })
          .catch(() => {});

        videoCapture.urls.length = 0;
        videoCapture.wsDeliverableUrls.length = 0;
        videoCapture.buffers.clear();
        videoCapture.deliverableReady = false;
        videoCapture.active = true;

        onProgress(26, `[${account.name}] Đang gửi yêu cầu tạo video...`);
        await this._paceAccountSend(account.id, 1800, signal);
        const sendRes = await this._sendPrompt(page, fullPrompt, signal);
        if (sendRes !== "clicked" && sendRes !== "enter-sent") {
          throw new Error(`Không nhấn được nút gửi prompt trên ${account.name}.`);
        }

        if (!(await this._confirmSideChatStarted(page, 8500, signal))) {
          await this._openFreshSideChat(page, signal);
          if (refImage && refImage.base64) {
            await this._attachImage(page, refImage, signal);
          } else {
            await this._clearAttachments(page, signal);
          }
          await page
          .evaluate(() => {
            if (typeof window.__painRefreshAvatarBlobUrls === "function") {
              window.__painRefreshAvatarBlobUrls();
            }
            window.__painCapturedDownloadBlobs = [];
            window.__painCapturedDownloads = [];
          })
          .catch(() => {});

        videoCapture.urls.length = 0;
          videoCapture.wsDeliverableUrls.length = 0;
          videoCapture.buffers.clear();
          videoCapture.deliverableReady = false;
          videoCapture.active = true;
          await this._paceAccountSend(account.id, 1200, signal);
          const retrySend = await this._sendPrompt(page, fullPrompt, signal);
          if (retrySend !== "clicked" && retrySend !== "enter-sent") {
            throw new Error(`Không gửi được prompt sau khi tạo lại đoạn chat phụ trên ${account.name}.`);
          }
          if (!(await this._confirmSideChatStarted(page, 8500, signal))) {
            const err = new Error(`[${account.name}] Không khởi tạo được phiên chat phụ trên Muse.ai.`);
            err.isRetryableSideChat = true;
            throw err;
          }
        }
      });

      // Poll for video attachment & inspect agent reply bubbles AFTER the last user bubble
      const requestedSec = parseRequestedDurationSeconds(fullPrompt);
      const requestedRes = parseRequestedResolution(fullPrompt, resolution);
      const isMultiClipRequest = requestedSec > 10;
      const noReplyTimeoutSec = isMultiClipRequest ? 360 : 210;
      const tStart = Date.now();
      const deadline = tStart + (isMultiClipRequest ? 600000 : 360000);
      let stableSrc = "";
      let stableN = 0;
      let noStopWithVideoTicks = 0;
      let lastTxt = "";
      let txtStable = 0;
      let postStopSince = null;
      let wrongModalitySince = null;
      let lastCardOpenClickAt = 0;
      let cardOpenClicks = 0;
      let lightboxFirstSeenAt = 0;
      let nudgedForVideoOnce = false;
      let foundAtt = null;
      let foundMultiAtts = null;

      while (Date.now() < deadline) {
        await sleep(650, signal);
        await this._scrollBottom(page);

        let atts = await this._collectPageAttachments(page);
        let matchingAtts = this._filterVideoAttachments(atts);

        const st = await page
          .evaluate(() => {
            const allBubbles = Array.from(
              document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]')
            ).filter(
              (b) =>
                !b.closest('[data-testid*="status-panel"], [data-testid*="side-chats"]') &&
                !b.parentElement?.closest('div[class*="hatch-chat-groupable-bubble"]')
            );

            let lastUserIdx = -1;
            allBubbles.forEach((b, idx) => {
              const cls = b.className || "";
              const txt = (b.innerText || "").trim();
              const isUser =
                /chat-user-bubble/.test(cls) ||
                (!/hatch-agent-bubble-bg|chat-agent-bubble/.test(cls) && /^You:\s/i.test(txt));
              if (isUser) {
                lastUserIdx = idx;
              }
            });

            const lastUserBubble = lastUserIdx >= 0 ? allBubbles[lastUserIdx] : null;
            const agentBubblesAfterUser = allBubbles
              .slice(lastUserIdx + 1)
              .filter((b) => !/chat-user-bubble/.test(b.className || ""));

            const replyTexts = agentBubblesAfterUser
              .map((b) => (b.innerText || "").trim())
              .filter(Boolean);

            const lastReplyTxt = replyTexts.length ? replyTexts[replyTexts.length - 1] : "";
            const fullReplyTxt = replyTexts.join("\n");

            // Detect Muse.ai's lazy video poster cards ("Video duration: 0:10" / "Open video") AND .mp4 File/Artifact cards!
            let videoCardCount = 0;
            let maxCardDurSec = 0;
            const parseDur = (txt) => {
              const m = String(txt || "").match(
                /(?:video\s+duration|thời\s+lượng\s+video|影片長度|视频时长|مدة الفيديو)\s*[:：]?\s*(\d{1,2}):(\d{2})/i
              );
              if (!m) return 0;
              return (parseInt(m[1], 10) || 0) * 60 + (parseInt(m[2], 10) || 0);
            };
            const deliverableLblRe =
              /open\s+(?:animated\s+)?video|play\s+video|view\s+video\s+full\s*screen|video\s+duration\s*:|mở\s+video|phát\s+video|thời\s+lượng\s+video|開啟影片|播放影片|影片長度|打开视频|播放视频|视频时长|فتح الفيديو|تشغيل الفيديو|open\s+file|open\s+media|preview\s+of.*\.(?:mp4|webm|mov)|\b[\w.-]+\.(?:mp4|webm|mov)\b/i;

            for (const b of agentBubblesAfterUser) {
              const bTxt = (b.innerText || "").trim();
              const dSec = parseDur(bTxt);
              const hasMp4ArtifactText = /\b[\w.-]+\.(?:mp4|webm|mov)\b/i.test(bTxt) && !/ffmpeg|running|executing/i.test(bTxt);
              const hasVideoWrapper =
                b.getAttribute("data-hatch-video-wrapper") === "true" ||
                !!b.querySelector('[data-hatch-video-wrapper="true"]');
              const selfLbl = [
                b.getAttribute("aria-label") || "",
                b.getAttribute("title") || "",
                b.getAttribute("data-testid") || ""
              ].join(" ");
              const hasOpenVideoBtn =
                hasVideoWrapper ||
                deliverableLblRe.test(selfLbl) ||
                Array.from(b.querySelectorAll("button, [role=button], a")).some((el) => {
                  const lbl = [
                    el.getAttribute("aria-label") || "",
                    el.getAttribute("title") || "",
                    el.getAttribute("data-testid") || "",
                    el.innerText || ""
                  ].join(" ");
                  return deliverableLblRe.test(lbl);
                });
              if (dSec > 0 || hasOpenVideoBtn || hasMp4ArtifactText) {
                videoCardCount += 1;
                if (dSec > maxCardDurSec) maxCardDurSec = dSec;
              }
            }

            // Also catch standalone deliverable / file-artifact cards following lastUserBubble outside hatch-chat-groupable-bubble
            if (videoCardCount === 0 && lastUserBubble) {
              const extraOpenBtns = Array.from(
                document.querySelectorAll(
                  '[data-hatch-video-wrapper="true"], button, [role=button], a[href], [data-testid^="hatch-chat-attachment-presentation-"], [data-testid*="artifact"]'
                )
              ).filter((el) => {
                if (
                  el.closest(
                    'form, nav, aside, header, [data-testid*="status-panel"], [data-testid*="side-chats"], [data-hatch-avatar-stage], [data-hatch-avatar-host], [aria-hidden="true"], [class*="chat-user-bubble"]'
                  )
                ) {
                  return false;
                }
                if (!(lastUserBubble.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
                if (el.getAttribute("data-hatch-video-wrapper") === "true") return true;
                const lbl = [
                  el.getAttribute("aria-label") || "",
                  el.getAttribute("title") || "",
                  el.getAttribute("data-testid") || "",
                  el.innerText || ""
                ].join(" ");
                return deliverableLblRe.test(lbl);
              });
              if (extraOpenBtns.length > 0) {
                videoCardCount = extraOpenBtns.length;
                for (const eb of extraOpenBtns) {
                  const dSec = parseDur(eb.innerText || eb.getAttribute("aria-label") || "");
                  if (dSec > maxCardDurSec) maxCardDurSec = dSec;
                }
              }
            }

            const openDlg = Array.from(
              document.querySelectorAll('[data-hatch-media-lightbox="true"], [role="dialog"], dialog[open], [data-hatch-video-fullscreen]')
            ).find((dlg) => {
              const dr = dlg.getBoundingClientRect();
              return dr.width > 120 && dr.height > 80;
            });
            const isLightboxOpen = !!openDlg;
            const hasLightboxMountedVideo =
              isLightboxOpen &&
              Array.from(openDlg.querySelectorAll("video")).some((v) => {
                const s = v.currentSrc || v.src || v.getAttribute("src") || "";
                return !!s && v.getAttribute("data-hatch-media-owner") !== "avatar-layer";
              });
            const isLightboxLoading =
              isLightboxOpen &&
              (!hasLightboxMountedVideo ||
                /loading\s+video|loading\s+preview|preparing|đang\s+tải/i.test(openDlg.innerText || ""));

            const hasDownloadBtn = Array.from(
              document.querySelectorAll("a[download], button, [role=button], [role=menuitem]")
            ).some((el) => {
              if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
              if (el.closest('[data-testid*="status-panel"], [data-testid*="side-chats"], [class*="chat-user-bubble"]')) {
                return false;
              }
              const inDlg = !!el.closest(
                '[data-hatch-media-lightbox="true"], [role="dialog"], dialog, [data-hatch-video-fullscreen], [data-testid*="attachment"], [data-testid*="artifact"]'
              );
              if (!inDlg && el.closest("form, nav, aside, header")) {
                return false;
              }
              if (!inDlg && lastUserBubble && !(lastUserBubble.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) {
                return false;
              }
              const rawTxt = (el.innerText || "").trim();
              const ariaLbl = (el.getAttribute("aria-label") || "").trim();
              const titleLbl = (el.getAttribute("title") || "").trim();
              const lbl = [ariaLbl, titleLbl, rawTxt].join(" ").trim();
              const cleanTxt = (rawTxt || ariaLbl || titleLbl).trim();
              const inDelivBub =
                inDlg ||
                (() => {
                  const b = el.closest('div[class*="hatch-chat-groupable-bubble"]');
                  return !!(
                    b &&
                    (deliverableLblRe.test(b.innerText || "") ||
                      b.getAttribute("data-hatch-video-wrapper") === "true" ||
                      b.querySelector('[data-hatch-video-wrapper="true"]'))
                  );
                })();
              return (
                /download\s*video|tải\s*video|下载视频|下載影片|تنزيل الفيديو/i.test(lbl) ||
                (inDelivBub && /\b(?:download|tải\s*xuống|tải|下载|下載|تنزيل)\b/i.test(lbl)) ||
                (inDlg && /^(?:save|save\s+(?:video|file|media)|lưu(?:\s+video)?|保存|حفظ)$/i.test(cleanTxt)) ||
                (el.tagName === "A" && el.hasAttribute("download"))
              );
            });

            const capturedBlobCount = Array.isArray(window.__painCapturedDownloadBlobs)
              ? window.__painCapturedDownloadBlobs.length
              : 0;
            const dlArr = Array.isArray(window.__painCapturedDownloads) ? window.__painCapturedDownloads : [];
            const capturedDlHref = dlArr.length > 0 ? dlArr[dlArr.length - 1].href || "" : "";

            const composerRoot =
              document.querySelector("textarea")?.closest("form") ||
              document.querySelector('[data-testid="hatch-composer-placeholder-overlay"]')?.closest("form") ||
              document.querySelector("form");
            const isComposerStopBtn = (el) => {
              if (!el || el.offsetParent === null) return false;
              if (
                el.closest(
                  '[data-testid*="status-panel"], [data-testid*="side-chats"], video, [data-hatch-video-fullscreen], [role="dialog"]'
                )
              ) {
                return false;
              }
              const tid = (el.getAttribute("data-testid") || "").toLowerCase();
              if (tid === "hatch-composer-stop-button" || tid.includes("composer-stop")) return true;
              const al = (el.getAttribute("aria-label") || "").trim();
              if (/^stop\s+task$/i.test(al) || /playback|video|audio|mute|share|call|record/i.test(al)) return false;
              if (composerRoot && composerRoot.contains(el)) return true;
              return /^(?:stop\s+generating|stop\s+response)$/i.test(al);
            };
            const hasStop = Array.from(
              document.querySelectorAll(
                '[data-testid="hatch-composer-stop-button"], [data-testid*="composer-stop" i], button[aria-label*="Stop" i], button[aria-label*="Dừng" i], button[aria-label*="停止"]'
              )
            ).some(isComposerStopBtn);

            const hasStopTaskBtn = Array.from(
              document.querySelectorAll(
                'button[aria-label="Stop task" i], button[aria-label^="Stop task:" i], [aria-label*="Stop task" i]'
              )
            ).some((el) => {
              if (!el || el.offsetParent === null) return false;
              if (el.closest('[data-testid*="side-chats"]')) return false;
              return true;
            });
            const hasWorkingStatusBadge = Array.from(
              document.querySelectorAll('span, div, p, button, [role="status"]')
            ).some((el) => {
              if (!el || el.offsetParent === null || el.children.length > 2) return false;
              if (el.closest('[data-testid*="side-chats"], [class*="chat-user-bubble"]')) return false;
              const t = (el.innerText || "").trim();
              if (t.length === 0 || t.length > 32) return false;
              return /^(?:working\.{0,3}|responding\.{0,3}|making(?:\s+something)?\.{0,3}|waiting\s+for\s+agents\.{0,3}|in\s+progress)$/i.test(
                t
              );
            });
            const hasActiveVmTask = hasStopTaskBtn || hasWorkingStatusBadge;

            // Collect any non-deliverable / UI / avatar <video> srcs currently mounted so they get dynamically blacklisted
            const nonDeliverableVideoSrcs = Array.from(document.querySelectorAll("video"))
              .filter((v) => {
                const isExplicitAvatar =
                  v.getAttribute("data-hatch-media-owner") === "avatar-layer" ||
                  v.hasAttribute("data-hatch-avatar-layer") ||
                  v.hasAttribute("data-hatch-avatar-slot") ||
                  v.getAttribute("aria-hidden") === "true" ||
                  !!v.closest(
                    '[data-hatch-avatar-interaction], [data-hatch-avatar-stage], [data-hatch-avatar-host], [class*="hatch-muse-charm"], [class*="status-avatar"], [aria-hidden="true"]'
                  ) ||
                  (v.videoWidth > 0 &&
                    v.videoHeight > 0 &&
                    ((v.videoWidth === v.videoHeight && v.videoWidth <= 600) ||
                      Math.max(v.videoWidth, v.videoHeight) < 600));
                if (isExplicitAvatar) return true;
                if (
                  v.closest(
                    '[data-hatch-video-wrapper="true"], [data-hatch-thread-media], [data-hatch-media-lightbox="true"], [role="dialog"], dialog, [data-hatch-video-fullscreen], [data-testid^="hatch-chat-attachment-presentation-"]'
                  )
                ) {
                  return false;
                }
                if (v.controls || v.hasAttribute("controls")) return false;
                const bub = v.closest('div[class*="hatch-chat-groupable-bubble"]');
                if (
                  bub &&
                  /(?:video\s+duration|thời\s+lượng\s+video|影片長度|视频时长|مدة الفيديو)\s*[:：]?\s*\d{1,2}:\d{2}/i.test(
                    bub.innerText || ""
                  )
                ) {
                  return false;
                }
                return true;
              })
              .map((v) => v.currentSrc || v.src || v.getAttribute("src") || "")
              .filter(Boolean);

            return {
              hasUserBubble: lastUserIdx >= 0,
              replyCnt: agentBubblesAfterUser.length,
              txt: lastReplyTxt,
              fullReplyTxt: fullReplyTxt.slice(-900),
              stop: hasStop,
              hasActiveVmTask,
              videoCardCount,
              maxCardDurSec,
              hasDownloadBtn,
              isLightboxOpen,
              isLightboxLoading,
              capturedBlobCount,
              capturedDlHref,
              nonDeliverableVideoSrcs
            };
          })
          .catch(() => ({}));

        const replyCnt = st.replyCnt || 0;
        const curTxt = st.txt || "";
        const fullReplyTxt = st.fullReplyTxt || "";
        const hasStop = !!st.stop;
        const hasActiveVmTask = !!st.hasActiveVmTask;
        const isBusyGenerating = hasStop || hasActiveVmTask;
        const videoCardCount = st.videoCardCount || 0;
        const maxCardDurSec = st.maxCardDurSec || 0;

        // Dynamically blacklist any avatar/UI <video> (e.g. Muse's fluffy "making_something.mp4" / "working.mp4" / "resume.mp4" mascot!)
        // on EVERY tick whenever it is outside Lightbox / attachment cards and lacks playback controls!
        if (Array.isArray(st.nonDeliverableVideoSrcs)) {
          for (const uiSrc of st.nonDeliverableVideoSrcs) {
            if (uiSrc) baselineSources.add(uiSrc);
          }
        }

        const WORKING_PHRASE_RE =
          /(?:creating|generating|rendering|working\s+on|making|producing|preparing|putting\s+together|starting|stitching|concatenating)\b[^\n]{0,90}\b(?:video|clip|shot|scene|footage|animation|render|visual|deliverable|mp4|it|this|that|for\s+you|now)\b|(?:video|clip|shot|scene|footage|animation)\s+.*(?:now|moment|shortly)|(?:on\s+it|hang\s+tight|one\s+moment|just\s+a\s+moment|give\s+me\s+a\s+moment|right\s+away|let\s+me\s+(?:create|generate|render|make|produce))|sẽ\s+làm\s+ngay|đang\s+làm|đang\s+tạo|đang\s+xử\s+lý|正在/i;

        const isCurrentlyGeneratingOnly =
          videoCardCount === 0 &&
          !st.hasDownloadBtn &&
          (hasActiveVmTask || WORKING_PHRASE_RE.test(curTxt)) &&
          !/here['’]?s\s+your|here\s+is\s+your|video\s+is\s+ready|video\s+duration\s*:/i.test(curTxt);

        if (videoCardCount > 0 || st.hasDownloadBtn) {
          videoCapture.deliverableReady = true;
        }

        const buildNewVideoAtts = (curMatchingAtts) => {
          const list = [];
          const seenResolved = new Set();
          for (const a of curMatchingAtts) {
            const checkSrc = a.vSrc || (this._isVideoUrlLike(a.src || "") ? a.src : "");
            if (
              checkSrc &&
              !this._isMuseAvatarOrUiUrl(checkSrc) &&
              !baselineSources.has(checkSrc) &&
              !seenResolved.has(checkSrc)
            ) {
              seenResolved.add(checkSrc);
              list.push({ ...a, dur: a.dur || maxCardDurSec || 0, resolvedSrc: checkSrc });
            }
          }
          for (const wsUrl of videoCapture.wsDeliverableUrls || []) {
            if (
              wsUrl &&
              !this._isMuseAvatarOrUiUrl(wsUrl) &&
              !baselineSources.has(wsUrl) &&
              !seenResolved.has(wsUrl)
            ) {
              seenResolved.add(wsUrl);
              list.push({
                tid: "ws-deliverable",
                hasVideo: true,
                src: wsUrl,
                vSrc: wsUrl,
                resolvedSrc: wsUrl,
                dur: maxCardDurSec || 0,
                w: 0,
                h: 0
              });
            }
          }
          for (const netUrl of videoCapture.urls) {
            if (
              netUrl &&
              !this._isMuseAvatarOrUiUrl(netUrl) &&
              !baselineSources.has(netUrl) &&
              !seenResolved.has(netUrl)
            ) {
              seenResolved.add(netUrl);
              list.push({
                tid: "network-video",
                hasVideo: true,
                src: netUrl,
                vSrc: netUrl,
                resolvedSrc: netUrl,
                dur: maxCardDurSec || 0,
                w: 0,
                h: 0
              });
            }
          }
          if (
            st.capturedDlHref &&
            !this._isMuseAvatarOrUiUrl(st.capturedDlHref) &&
            !baselineSources.has(st.capturedDlHref) &&
            !seenResolved.has(st.capturedDlHref)
          ) {
            seenResolved.add(st.capturedDlHref);
            list.push({
              tid: "captured-download-link",
              hasVideo: true,
              src: st.capturedDlHref,
              vSrc: st.capturedDlHref,
              resolvedSrc: st.capturedDlHref,
              dur: maxCardDurSec || 0,
              w: 0,
              h: 0
            });
          }
          return list;
        };

        let newVideoAtts = isCurrentlyGeneratingOnly ? [] : buildNewVideoAtts(matchingAtts);

        // If Muse rendered its lazy "Video duration: 0:10" / "Open video" / ".mp4" card without mounting <video src> yet,
        // click the card once (NEVER close an already-open Lightbox!) and wait patiently while Lightbox loads under 20-tab bandwidth!
        if (st.isLightboxOpen && lightboxFirstSeenAt === 0) {
          lightboxFirstSeenAt = Date.now();
        } else if (!st.isLightboxOpen) {
          lightboxFirstSeenAt = 0;
        }
        const lightboxLoadWaitMs = lightboxFirstSeenAt ? Date.now() - lightboxFirstSeenAt : 0;

        if (
          newVideoAtts.length === 0 &&
          (videoCardCount > 0 || st.isLightboxOpen) &&
          (!isMultiClipRequest || !isBusyGenerating || maxCardDurSec >= requestedSec - 2)
        ) {
          if (!st.isLightboxOpen && Date.now() - lastCardOpenClickAt > 2400 && cardOpenClicks < 5) {
            lastCardOpenClickAt = Date.now();
            cardOpenClicks += 1;
            const opened = await this._tryOpenLazyVideoCard(page, videoCapture);
            if (opened) {
              await sleep(1100, signal);
              atts = await this._collectPageAttachments(page);
              matchingAtts = this._filterVideoAttachments(atts);
              newVideoAtts = buildNewVideoAtts(matchingAtts);
            }
          }

          // While Lightbox is streaming <video src="blob:..."> over Noise (takes 1-15s under 20-tab load), wait up to 22s before falling back to native Save menu!
          const waitingForLightboxMount = st.isLightboxOpen && st.isLightboxLoading && lightboxLoadWaitMs < 22000;
          if (
            newVideoAtts.length === 0 &&
            !isBusyGenerating &&
            !waitingForLightboxMount &&
            (st.hasDownloadBtn || cardOpenClicks >= 4 || lightboxLoadWaitMs >= 22000)
          ) {
            foundAtt = {
              tid: "lazy-video-card",
              hasVideo: true,
              resolvedSrc:
                videoCapture.wsDeliverableUrls[videoCapture.wsDeliverableUrls.length - 1] ||
                videoCapture.urls[videoCapture.urls.length - 1] ||
                st.capturedDlHref ||
                "pending:native-download",
              dur: maxCardDurSec || (requestedSec > 0 ? requestedSec : 10),
              w: 0,
              h: 0
            };
            break;
          }
        }

        const att = newVideoAtts[newVideoAtts.length - 1] || null;
        const elapsedSec = (Date.now() - tStart) / 1000;
        const prog = Math.min(92, Math.floor(28 + elapsedSec * (isMultiClipRequest ? 0.45 : 0.75)));

        if (att) {
          const checkSrc = att.resolvedSrc;
          if (checkSrc === stableSrc) {
            stableN += 1;
          } else {
            stableSrc = checkSrc;
            stableN = 0;
          }

          if (!isMultiClipRequest && !requestedRes) {
            if ((att.w || 0) > 0 && (att.h || 0) > 0) {
              foundAtt = att;
              break;
            }
            if (stableN >= 1 || !isBusyGenerating) {
              foundAtt = att;
              break;
            }
          } else if (!isMultiClipRequest && requestedRes) {
            const bestResAtt =
              [...newVideoAtts].sort((a, b) => (b.w || 0) * (b.h || 0) - (a.w || 0) * (a.h || 0))[0] || att;
            const maxSide = Math.max(bestResAtt.w || 0, bestResAtt.h || 0);
            if (maxSide >= requestedRes.longSide - 64 && (!isBusyGenerating || stableN >= 6)) {
              foundAtt = bestResAtt;
              break;
            }
            if (!isBusyGenerating) {
              noStopWithVideoTicks += 1;
              if (noStopWithVideoTicks >= 2) {
                foundAtt = bestResAtt;
                break;
              }
            } else {
              noStopWithVideoTicks = 0;
              // Safety net: if the generated video src has been completely stable for ~8s, take it even if a stop indicator lingered
              if (stableN >= 12) {
                foundAtt = bestResAtt;
                break;
              }
            }
          } else {
            // For >10s requests (e.g. 20s):
            const stitchedHit = [...newVideoAtts].reverse().find((x) => (x.dur || 0) >= requestedSec - 2);
            if (stitchedHit && (!isBusyGenerating || stableN >= 10)) {
              foundAtt = stitchedHit;
              break;
            }
            if (!isBusyGenerating) {
              noStopWithVideoTicks += 1;
              if (noStopWithVideoTicks >= 3) {
                if (stitchedHit) {
                  foundAtt = stitchedHit;
                } else if (newVideoAtts.length >= 2) {
                  foundMultiAtts = newVideoAtts;
                  foundAtt = att;
                } else {
                  foundAtt = att;
                }
                break;
              }
            } else {
              noStopWithVideoTicks = 0;
            }
          }
        } else {
          noStopWithVideoTicks = 0;
          stableN = 0;
        }

        // 1) Immediate Quota / Refusal detection on agent reply AFTER user bubble (only when no video card or attachment exists!)
        if (newVideoAtts.length === 0 && videoCardCount === 0 && replyCnt > 0 && (curTxt || fullReplyTxt)) {
          const hardQuotaHit = isHardSystemQuotaText(curTxt) || isHardSystemQuotaText(fullReplyTxt);
          const agentQuotaHit = !isBusyGenerating && (isQuotaExhaustedText(curTxt) || isQuotaExhaustedText(fullReplyTxt));
          const isAlsoWorking =
            hasActiveVmTask ||
            WORKING_PHRASE_RE.test(curTxt || fullReplyTxt) ||
            /(?:here['’]?s\s+your|here\s+is\s+your|video\s+duration|đang\s+tạo)/i.test(curTxt || fullReplyTxt);
          const refusalHit =
            !isBusyGenerating &&
            !hardQuotaHit &&
            !agentQuotaHit &&
            !isAlsoWorking &&
            txtStable >= 3 &&
            (REFUSAL_RE.test(curTxt) || REFUSAL_RE.test(fullReplyTxt));

          if (hardQuotaHit || agentQuotaHit) {
            const rawReply = (curTxt || fullReplyTxt).replace(/^Muse:\s*/i, "");
            const scNum = Number.isFinite(Number(sceneIndex)) ? Number(sceneIndex) + 1 : null;
            this._markAccountQuotaExhausted(account, rawReply, Date.now(), scNum);
            const cleanMsg = stripBidiControls(rawReply).slice(0, 180);
            const err = new Error(`Hết giới hạn tạo video 24h: ${cleanMsg}`);
            err.isQuotaError = true;
            err.alreadyMarkedQuota = true;
            err.isRetryableSideChat = true;
            throw err;
          }

          if (refusalHit) {
            const cleanMsg = stripBidiControls((curTxt || fullReplyTxt).replace(/^Muse:\s*/i, "")).slice(0, 180);
            const err = new Error(`[${account.name}] Muse từ chối tạo cảnh này (tài khoản vẫn còn lượt): ${cleanMsg}`);
            err.isRefusalError = true;
            err.isRetryableSideChat = true;
            throw err;
          }
        }

        // Stream live log message to UI
        if (isMultiClipRequest && (newVideoAtts.length > 0 || videoCardCount > 0) && isBusyGenerating) {
          const clipCnt = Math.max(newVideoAtts.length, videoCardCount);
          const targetClips = Math.min(6, Math.ceil(requestedSec / 10));
          onProgress(
            prog,
            `[${account.name}] Đã tạo ${clipCnt}/${targetClips} phân cảnh, đang xử lý ghép nối video ${requestedSec}s...`
          );
        } else if (videoCardCount > 0) {
          onProgress(
            Math.max(prog, 93),
            `[${account.name}] Muse đã tạo xong video${maxCardDurSec ? ` (${maxCardDurSec}s)` : ""}, đang mở trình phát để tải MP4...`
          );
        } else if (replyCnt > 0 && curTxt) {
          const oneLine = curTxt.replace(/\s+/g, " ").trim().slice(0, 95);
          onProgress(prog, `[${account.name}] Muse: ${oneLine}`);
        } else {
          onProgress(
            prog,
            `[${account.name}] Đang render video${isMultiClipRequest ? ` ${requestedSec}s` : ""} trên Muse.ai (${prog}% · ${Math.floor(elapsedSec)}s)...`
          );
        }

        // 2) Fast failover if cloud VM hangs with ZERO agent reply at all (even if composer Stop spinner is stuck)
        const fastNoReplySec = isMultiClipRequest ? 150 : 105;
        if (elapsedSec > fastNoReplySec && replyCnt === 0 && videoCardCount === 0 && newVideoAtts.length === 0) {
          const err = new Error(`[${account.name}] Quá ${fastNoReplySec}s không nhận được phản hồi từ Muse.ai.`);
          err.isRetryableSideChat = true;
          throw err;
        }

        // 3) If Muse only attached a static image instead of a video and stopped generating (never trigger when a video card exists!)
        if (
          newVideoAtts.length === 0 &&
          videoCardCount === 0 &&
          !st.hasDownloadBtn &&
          matchingAtts.length <= matchingBeforeCount &&
          atts.length > attsBeforeCount &&
          !isBusyGenerating
        ) {
          if (wrongModalitySince === null) wrongModalitySince = Date.now();
          else if (Date.now() - wrongModalitySince > 10000) {
            const err = new Error(`[${account.name}] Muse chỉ tạo ảnh tĩnh thay vì video.`);
            err.isRetryableSideChat = true;
            throw err;
          }
        } else {
          wrongModalitySince = null;
        }

        // 4) If agent has replied and Stop button + VM task disappeared (!isBusyGenerating), but still no <video src> collected
        if (replyCnt > 0 && !isBusyGenerating && newVideoAtts.length === 0) {
          if (postStopSince === null) postStopSince = Date.now();
          const combinedTxt = `${curTxt}\n${fullReplyTxt}`;
          const hasVideoDeliverableSignal =
            videoCardCount > 0 ||
            !!st.hasDownloadBtn ||
            (st.capturedBlobCount || 0) > 0 ||
            /video\s+duration\s*:|thời\s+lượng\s+video\s*:|影片長度|视频时长|here['’]?s\s+your\s+.*video|here\s+is\s+your\s+.*video|your\s+.*video\s+is\s+ready|(?:generated|created|rendered|finished|completed|verified)\s+.*video|\.(?:mp4|webm|mov)|imagine_media|deliverable|video\s+của\s+bạn|đã\s+tạo\s+xong/i.test(
              combinedTxt
            );
          const isStillWorkingSignal =
            WORKING_PHRASE_RE.test(combinedTxt) || /artifact|xong\s+rồi|正在/i.test(combinedTxt);

          if (!hasVideoDeliverableSignal && !isStillWorkingSignal) {
            if (curTxt === lastTxt) txtStable += 1;
            else {
              lastTxt = curTxt;
              txtStable = 0;
            }
            // Wait ~12s after Stop/VM task disappears before classifying conversational text (never interrupt delayed background render!)
            if (txtStable >= 15 && Date.now() - postStopSince > 12000) {
              const cleanMsg = stripBidiControls(curTxt.replace(/^Muse:\s*/i, "")).slice(0, 160);
              const realQuota = isQuotaExhaustedText(cleanMsg);
              if (realQuota) {
                const scNum = Number.isFinite(Number(sceneIndex)) ? Number(sceneIndex) + 1 : null;
                this._markAccountQuotaExhausted(account, cleanMsg, Date.now(), scNum);
              } else if (!nudgedForVideoOnce && !REFUSAL_RE.test(cleanMsg)) {
                // Self-healing in-thread nudge on warmed-up VM: force tool call instead of throwing away a healthy session!
                nudgedForVideoOnce = true;
                postStopSince = null;
                txtStable = 0;
                lastTxt = "";
                onProgress(
                  Math.max(prog, 45),
                  `[${account.name}] Muse chỉ mới phản hồi chữ, đang nhắc AI gọi công cụ tạo video ngay...`
                );
                await this._sendPrompt(
                  page,
                  "Call your native video generation tool right now and return the playable .mp4 video deliverable for the scene above. Do not reply with text only.",
                  signal
                ).catch(() => {});
                continue;
              }
              const err = new Error(`[${account.name}] Muse chỉ trả lời văn bản (không tạo video): ${cleanMsg}`);
              err.isQuotaError = realQuota;
              err.alreadyMarkedQuota = realQuota;
              err.isRetryableSideChat = true;
              throw err;
            }
          } else if (hasVideoDeliverableSignal && !isCurrentlyGeneratingOnly) {
            txtStable = 0;
            const waitElapsed = Date.now() - postStopSince;
            if (!st.isLightboxOpen && Date.now() - lastCardOpenClickAt > 2400 && cardOpenClicks < 6) {
              lastCardOpenClickAt = Date.now();
              cardOpenClicks += 1;
              await this._tryOpenLazyVideoCard(page, videoCapture);
            }
            const waitingForLightboxMount = st.isLightboxOpen && st.isLightboxLoading && lightboxLoadWaitMs < 22000;
            if (
              waitElapsed > 5500 &&
              !waitingForLightboxMount &&
              (videoCardCount > 0 || st.hasDownloadBtn || st.isLightboxOpen || (st.capturedBlobCount || 0) > 0)
            ) {
              foundAtt = {
                tid: "lazy-video-card",
                hasVideo: true,
                resolvedSrc:
                  videoCapture.wsDeliverableUrls[videoCapture.wsDeliverableUrls.length - 1] ||
                  videoCapture.urls[videoCapture.urls.length - 1] ||
                  st.capturedDlHref ||
                  "pending:native-download",
                dur: maxCardDurSec || (requestedSec > 0 ? requestedSec : 10),
                w: 0,
                h: 0
              };
              break;
            }
            if (waitElapsed > 40000) {
              const err = new Error(`[${account.name}] Muse đã kết thúc phản hồi nhưng không đính kèm file video.`);
              err.isRetryableSideChat = true;
              throw err;
            }
          } else {
            // isStillWorkingSignal === true (e.g., "Generating your ... shot/video now." while background VM task renders)
            txtStable = 0;
            const waitElapsed = Date.now() - postStopSince;
            if (waitElapsed > 180000) {
              const err = new Error(`[${account.name}] Quá thời gian chờ Muse hoàn tất render video nền.`);
              err.isRetryableSideChat = true;
              throw err;
            }
          }
        } else {
          txtStable = 0;
          postStopSince = null;
        }
      }

      if (!foundAtt) {
        // Final DOM & network capture sweep before failing
        await this._tryOpenLazyVideoCard(page, videoCapture).catch(() => {});
        await sleep(900, signal).catch(() => {});
        const finalAtts = this._filterVideoAttachments(await this._collectPageAttachments(page));
        for (const a of finalAtts) {
          const checkSrc = a.vSrc || (this._isVideoUrlLike(a.src || "") ? a.src : "");
          if (checkSrc && !this._isMuseAvatarOrUiUrl(checkSrc) && !baselineSources.has(checkSrc)) {
            foundAtt = { ...a, resolvedSrc: checkSrc };
          }
        }
        if (!foundAtt && (videoCapture.wsDeliverableUrls.length > 0 || videoCapture.urls.length > 0)) {
          const lastNet =
            videoCapture.wsDeliverableUrls[videoCapture.wsDeliverableUrls.length - 1] ||
            videoCapture.urls[videoCapture.urls.length - 1];
          if (!this._isMuseAvatarOrUiUrl(lastNet)) {
            foundAtt = {
              tid: "network-video",
              hasVideo: true,
              resolvedSrc: lastNet,
              dur: requestedSec > 0 ? requestedSec : 10,
              w: 0,
              h: 0
            };
          }
        }
      }

      if (!foundAtt) {
        const err = new Error(`[${account.name}] Hết thời gian chờ tạo video trên Muse-Pain.`);
        err.isRetryableSideChat = true;
        throw err;
      }

      onProgress(96, `[${account.name}] Đang tải & lưu file MP4 về ổ cứng...`);
      fs.mkdirSync(outputDir, { recursive: true });
      const sceneTag = sceneIndex !== undefined ? `_scene${sceneIndex}` : "";
      const filename =
        deterministicFilename || `muse_${Date.now()}${sceneTag}_${crypto.randomUUID().slice(0, 6)}.mp4`;
      const dstPath = path.join(outputDir, filename);

      if (Array.isArray(foundMultiAtts) && foundMultiAtts.length >= 2) {
        // Extract all generated segments and concatenate seamlessly with bundled FFmpeg
        const partPaths = [];
        const concatTxtPath = path.join(outputDir, `_stitch_${Date.now()}_${crypto.randomUUID().slice(0, 5)}.txt`);
        try {
          for (let i = 0; i < foundMultiAtts.length; i++) {
            const pPath = path.join(outputDir, `_part_${Date.now()}_${i}.mp4`);
            await this._extractBlobToFile(page, foundMultiAtts[i].resolvedSrc, pPath, account, videoCapture);
            partPaths.push(pPath);
          }
          const listContent = partPaths
            .map((p) => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`)
            .join("\n");
          fs.writeFileSync(concatTxtPath, listContent, "utf8");
          const ffmpegBin = detectFfmpegPath();
          await this._withFfmpegSlot(async () => {
            const runFf = (args) =>
              new Promise((resolve) => {
                execFile(ffmpegBin, args, { timeout: 180000, windowsHide: true }, (err) => resolve(!err));
              });
            let ok = await runFf(["-y", "-f", "concat", "-safe", "0", "-i", concatTxtPath, "-c", "copy", dstPath]);
            if (!ok || !fs.existsSync(dstPath) || fs.statSync(dstPath).size < 4096) {
              await runFf([
                "-y",
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
                concatTxtPath,
                "-threads",
                "4",
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                "22",
                "-c:a",
                "aac",
                "-movflags",
                "+faststart",
                dstPath
              ]);
            }
          });
          if (!fs.existsSync(dstPath) || fs.statSync(dstPath).size < 4096) {
            fs.copyFileSync(partPaths[partPaths.length - 1], dstPath);
          }
        } finally {
          for (const p of partPaths) {
            try {
              if (fs.existsSync(p)) fs.unlinkSync(p);
            } catch {}
          }
          try {
            if (fs.existsSync(concatTxtPath)) fs.unlinkSync(concatTxtPath);
          } catch {}
        }
      } else {
        await this._extractBlobToFile(page, foundAtt.resolvedSrc, dstPath, account, videoCapture);
      }

      // Harvest any refreshed cookies back to the account BEFORE releasing browser tab memory!
      try {
        const harvested = await this._harvestCookiesFromPage(page);
        if (harvested.cookies && ESSENTIAL_COOKIES.every((k) => !!harvested.cookies[k])) {
          account.cookies = { ...(account.cookies || {}), ...harvested.cookies };
          account.cookies_exp = { ...(account.cookies_exp || {}), ...harvested.cookies_exp };
          this._saveAccounts();
        }
      } catch {}

      // Release headless Chromium tab & isolated BrowserContext BEFORE heavy local FFmpeg upscaling!
      pageClosedEarly = true;
      await page.close().catch(() => {});
      await context.close().catch(() => {});

      // Probe actual video dimensions & duration from saved MP4 if DOM metadata was lazy/unloaded
      if (fs.existsSync(dstPath) && (!foundAtt.w || !foundAtt.h || !foundAtt.dur)) {
        const probed = await this._probeVideoFileMeta(dstPath);
        if (probed.w > 0 && probed.h > 0) {
          foundAtt.w = probed.w;
          foundAtt.h = probed.h;
        }
        if (probed.dur > 0 && !foundAtt.dur) {
          foundAtt.dur = probed.dur;
        }
      }

      // If prompt explicitly requested 4K / 2K / 1080p and the video returned by Muse's base generator is lower resolution,
      // master/upscale to exact target resolution using bundled FFmpeg (throttled to max 2 concurrent x 4 threads)!
      if (requestedRes && fs.existsSync(dstPath) && fs.statSync(dstPath).size > 4096) {
        const curMaxSide = Math.max(Number(foundAtt.w) || 0, Number(foundAtt.h) || 0);
        if (curMaxSide < requestedRes.longSide - 64) {
          const isVert =
            (Number(foundAtt.h) || 0) > (Number(foundAtt.w) || 0) ||
            (["9:16", "9/16", "portrait", "竖屏"].some((k) => fullPrompt.toLowerCase().includes(k)) &&
              !((Number(foundAtt.w) || 0) > (Number(foundAtt.h) || 0)));
          const targetW = isVert ? requestedRes.shortSide : requestedRes.longSide;
          const targetH = isVert ? requestedRes.longSide : requestedRes.shortSide;
          onProgress(98, `[${account.name}] Đang xuất chuẩn độ phân giải ${requestedRes.label} (${targetW}x${targetH})...`);
          const upTmpPath = `${dstPath}.${requestedRes.label}.mp4`;
          const ffmpegBin = detectFfmpegPath();
          const upOk = await this._withFfmpegSlot(
            () =>
              new Promise((resolve) => {
                execFile(
                  ffmpegBin,
                  [
                    "-y",
                    "-i",
                    dstPath,
                    "-vf",
                    `scale=${targetW}:${targetH}:flags=lanczos,setsar=1`,
                    "-threads",
                    "4",
                    "-c:v",
                    "libx264",
                    "-preset",
                    "veryfast",
                    "-crf",
                    "18",
                    "-c:a",
                    "copy",
                    "-movflags",
                    "+faststart",
                    upTmpPath
                  ],
                  { timeout: 180000, windowsHide: true },
                  (err) => resolve(!err)
                );
              })
          );
          if (upOk && fs.existsSync(upTmpPath) && fs.statSync(upTmpPath).size > 4096) {
            try {
              fs.renameSync(upTmpPath, dstPath);
            } catch {}
          } else {
            try {
              if (fs.existsSync(upTmpPath)) fs.unlinkSync(upTmpPath);
            } catch {}
          }
        }
      }

      // Invalidate any stale cached JPEG thumbnail if this deterministic filename existed from an earlier run
      try {
        const staleThumb = path.join(path.dirname(outputDir), ".meta", "thumbs", `${filename}.jpg`);
        if (fs.existsSync(staleThumb)) fs.unlinkSync(staleThumb);
      } catch {}

      let savedPath = dstPath;
      if (customSaveDir && path.resolve(customSaveDir) !== path.resolve(outputDir)) {
        try {
          fs.mkdirSync(customSaveDir, { recursive: true });
          const customDst = path.join(customSaveDir, filename);
          fs.copyFileSync(dstPath, customDst);
          savedPath = customDst;
        } catch {}
      }

      const rawDur = Array.isArray(foundMultiAtts) && foundMultiAtts.length >= 2
        ? foundMultiAtts.reduce((acc, x) => acc + (Number(x.dur) || 10), 0)
        : Number(foundAtt.dur) || (requestedSec > 0 ? requestedSec : 10);
      const actualDuration = Math.max(1, Math.round(rawDur));
      const maxDim = requestedRes
        ? requestedRes.longSide
        : Math.max(Number(foundAtt.w) || 0, Number(foundAtt.h) || 0);
      const actualResolution =
        maxDim >= 3800
          ? "4K"
          : maxDim >= 2500
            ? "2K"
            : maxDim >= 1900
              ? "1080p"
              : "720p";

      return {
        filename,
        localPath: dstPath,
        savedPath,
        actualDuration,
        actualResolution,
        accountId: account.id,
        accountLabel: account.accountName || account.email || account.name
      };
    } finally {
      if (!pageClosedEarly) {
        await page.close().catch(() => {});
        await context.close().catch(() => {});
      }
    }
  }

  _pickCandidateAccounts(preferredAccountId, selectedAccountIds = [], sceneIndex = 0) {
    const isUsableCookies = (a) =>
      !a.isDead &&
      a.quotaStatus !== "account_dead" &&
      a.quotaStatus !== "token_expired" &&
      ESSENTIAL_COOKIES.every((k) => !!a.cookies?.[k]);

    const loggedIn = this.accounts.filter((a) => a.lastLoginStatus === "logged_in" && isUsableCookies(a));
    const rawPool = loggedIn.length > 0 ? loggedIn : this.accounts.filter(isUsableCookies);
    if (rawPool.length === 0) return [];

    // Deduplicate slots logged into the exact same Meta/Muse identity (vmId / savedAccountId)
    // Prefer preferredAccountId or active slot so two duplicate profiles never collide on 1 cloud VM!
    const dedupByIdentity = (arr) => {
      const byKey = new Map();
      for (const acc of arr) {
        const key = String(acc.vmId || acc.savedAccountId || acc.id).trim();
        const existing = byKey.get(key);
        if (!existing) {
          byKey.set(key, acc);
        } else if (acc.id === preferredAccountId || (acc.active && existing.id !== preferredAccountId)) {
          byKey.set(key, acc);
        }
      }
      return Array.from(byKey.values());
    };

    const pool = dedupByIdentity(rawPool);

    let basePool = pool;
    if (Array.isArray(selectedAccountIds) && selectedAccountIds.length > 0) {
      const selectedRaw = rawPool.filter((a) => selectedAccountIds.includes(a.id));
      const selectedPool = dedupByIdentity(selectedRaw);
      if (selectedPool.length > 0) {
        basePool = selectedPool;
      }
    }

    // Divide accounts across scenes by deterministic index + least active load
    const startIdx = Math.abs(Number(sceneIndex) || 0) % basePool.length;
    let rotated = [...basePool.slice(startIdx), ...basePool.slice(0, startIdx)];
    if (preferredAccountId) {
      let pref = basePool.find((a) => a.id === preferredAccountId) || pool.find((a) => a.id === preferredAccountId);
      if (!pref) {
        const prefRaw = rawPool.find((a) => a.id === preferredAccountId);
        if (prefRaw) {
          const prefIdentity = String(prefRaw.vmId || prefRaw.savedAccountId || "").trim();
          if (prefIdentity) {
            pref =
              basePool.find((a) => String(a.vmId || a.savedAccountId || "").trim() === prefIdentity) ||
              pool.find((a) => String(a.vmId || a.savedAccountId || "").trim() === prefIdentity);
          }
        }
      }
      if (pref) {
        rotated = [pref, ...rotated.filter((a) => a.id !== pref.id)];
      }
    }
    const now = Date.now();

    // Prioritize accounts not currently in quota cooldown or marked exhausted, sorted by active task count
    const getQuotaPenalty = (acc) => {
      if (acc.isDead || acc.quotaStatus === "account_dead" || acc.quotaStatus === "token_expired") return 3;
      if (this._isAccountQuotaActive(acc, now)) return 2;
      return 0;
    };

    const getActiveLoad = (acc) => {
      const lockKey = String(acc.vmId || acc.savedAccountId || acc.id).trim();
      return this.accountActiveCounts.get(lockKey) || this.accountActiveCounts.get(acc.id) || 0;
    };

    const compareAccounts = (a, b) => {
      const aPen = getQuotaPenalty(a);
      const bPen = getQuotaPenalty(b);
      if (aPen !== bPen) return aPen - bPen;
      return getActiveLoad(a) - getActiveLoad(b);
    };

    // If a specific account was assigned 1-to-1 for this prompt and is healthy, lock it as primary (#0)
    // and sort the rest as fallback candidates by least active load
    if (preferredAccountId && rotated.length > 0 && rotated[0].id === preferredAccountId && getQuotaPenalty(rotated[0]) === 0) {
      const primary = rotated[0];
      const fallbacks = rotated.slice(1).sort(compareAccounts);
      rotated = [primary, ...fallbacks];
    } else {
      rotated.sort(compareAccounts);
    }

    const remaining = pool.filter((a) => !rotated.some((r) => r.id === a.id));
    remaining.sort(compareAccounts);
    return [...rotated, ...remaining];
  }

  async generateVideoForProject({
    projectId,
    prompt,
    rawPrompt,
    aspectRatio = "9:16",
    resolution = "",
    generationMode = "text",
    duration = 6,
    referenceImages = [],
    startImage = null,
    localImagePath = "",
    sourceName = "",
    sceneNumber,
    sceneIndex,
    preferredAccountId,
    selectedAccountIds = [],
    outputDir,
    customSaveDir,
    registerVideo,
    sendEvent,
    signal
  }) {
    const candidates = this._pickCandidateAccounts(
      preferredAccountId,
      selectedAccountIds,
      sceneIndex ?? (sceneNumber ? sceneNumber - 1 : 0)
    );
    if (candidates.length === 0) {
      const deadAccounts = this.accounts.filter((a) => a.isDead || a.quotaStatus === "account_dead");
      const errText =
        deadAccounts.length > 0
          ? `Tất cả tài khoản Muse-Pain đã bị tự động đăng xuất (TK Die: ${deadAccounts.map((a) => a.accountName || a.name).join(", ")}). Vui lòng đăng nhập lại hoặc thêm tài khoản mới.`
          : "Chưa có tài khoản Muse-Pain nào đăng nhập. Vui lòng vào mục Tài khoản -> Muse-Pain để đăng nhập.";
      sendEvent({
        step: "need_login",
        provider: "muse",
        error: errText,
        message: errText,
        sceneIndex
      });
      return;
    }

    // Pick reference image (from localImagePath, startImage, or referenceImages[0])
    let refImage = null;
    if (localImagePath && fs.existsSync(localImagePath)) {
      const ext = path.extname(localImagePath).toLowerCase();
      const mime =
        ext === ".jpg" || ext === ".jpeg"
          ? "image/jpeg"
          : ext === ".webp"
            ? "image/webp"
            : "image/png";
      const buf = fs.readFileSync(localImagePath);
      refImage = {
        base64: buf.toString("base64"),
        mime,
        filename: path.basename(localImagePath)
      };
    } else if (generationMode === "start_end" && startImage?.base64) {
      refImage = {
        base64: startImage.base64,
        mime: startImage.mime || "image/png",
        filename: startImage.filename
      };
    } else if (Array.isArray(referenceImages) && referenceImages.length > 0 && referenceImages[0]?.base64) {
      refImage = {
        base64: referenceImages[0].base64,
        mime: referenceImages[0].mime || "image/png",
        filename: referenceImages[0].filename
      };
    }

    const effectiveSceneNumber =
      Number.isFinite(Number(sceneNumber)) && Number(sceneNumber) > 0
        ? Number(sceneNumber)
        : Number.isFinite(Number(sceneIndex))
          ? Number(sceneIndex) + 1
          : null;

    const deterministicFilename = effectiveSceneNumber
      ? buildDeterministicFilename({
          sceneNumber: effectiveSceneNumber,
          sourceName: sourceName || refImage?.filename || "",
          prompt
        })
      : null;

    const fullPrompt = buildMuseVideoPrompt({
      prompt,
      aspectRatio,
      resolution,
      duration,
      hasRefImage: !!refImage
    });

    // Allow trying all distinct healthy candidate accounts when failing over (up to 4 real execution retries on transient errors)
    const nowInit = Date.now();
    const maxAttempts = Math.max(4, candidates.length);
    const maxRealExecRetries = 4;
    let realExecCount = 0;
    const quotaExhaustedAccountIds = new Set(
      candidates
        .filter(
          (a) =>
            a.isDead ||
            a.quotaStatus === "account_dead" ||
            a.quotaStatus === "token_expired" ||
            this._isAccountQuotaActive(a, nowInit)
        )
        .map((a) => a.id)
    );
    const triedAccountIds = new Set();
    let lastErr = null;
    let lastFailedAccount = null;
    const failedAttemptNotes = [];

    if (quotaExhaustedAccountIds.size === candidates.length) {
      let earliestAcc = null;
      let earliestMs = Infinity;
      for (const a of candidates) {
        if (!a.isDead && a.quotaStatus !== "account_dead" && a.quotaStatus !== "token_expired") {
          const rMs = this._getAccountResetMs(a);
          if (rMs > nowInit && rMs < earliestMs) {
            earliestMs = rMs;
            earliestAcc = a;
          }
        }
      }
      if (earliestAcc && Number.isFinite(earliestMs)) {
        const remainStr = formatDurationShortVi(earliestMs - nowInit);
        const dt = new Date(earliestMs);
        const hh = String(dt.getHours()).padStart(2, "0");
        const mm = String(dt.getMinutes()).padStart(2, "0");
        const dd = String(dt.getDate()).padStart(2, "0");
        const mo = String(dt.getMonth() + 1).padStart(2, "0");
        const earlyName = earliestAcc.accountName || earliestAcc.email || earliestAcc.name;
        const errAll = new Error(
          `[TK: ${earlyName}] Tất cả tài khoản Muse-Pain đang chọn đều đã hết lượt tạo video 24h. Mở lại sớm nhất (${earlyName}) sau ${remainStr} (lúc ${hh}:${mm} ${dd}/${mo}).`
        );
        errAll.accountId = earliestAcc.id;
        errAll.accountLabel = earlyName;
        throw errAll;
      }
    }

    const getLockKey = (acc) => String(acc.vmId || acc.savedAccountId || acc.id).trim();
    const getActiveLoad = (acc) => this.accountActiveCounts.get(getLockKey(acc)) || 0;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (signal?.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }

      const availableCandidates = candidates.filter(
        (a) =>
          !quotaExhaustedAccountIds.has(a.id) &&
          !a.isDead &&
          a.quotaStatus !== "account_dead" &&
          a.quotaStatus !== "token_expired" &&
          !this._isAccountQuotaActive(a)
      );
      if (availableCandidates.length === 0) {
        break;
      }

      const untriedSorted = availableCandidates
        .filter((a) => !triedAccountIds.has(a.id))
        .sort((a, b) => getActiveLoad(a) - getActiveLoad(b));
      const allSorted = [...availableCandidates].sort((a, b) => getActiveLoad(a) - getActiveLoad(b));
      // Preserve initial primary candidate on attempt 0 if it is untried; on failovers pick the least-loaded idle healthy account
      const account =
        attempt === 0 && availableCandidates[0] && !triedAccountIds.has(availableCandidates[0].id)
          ? availableCandidates[0]
          : untriedSorted[0] || allSorted[attempt % allSorted.length];

      const accLabel = account.accountName || account.email || account.name;
      const lockKey = getLockKey(account);
      triedAccountIds.add(account.id);
      this.accountActiveCounts.set(lockKey, (this.accountActiveCounts.get(lockKey) || 0) + 1);
      this.accountLastUsed.set(account.id, Date.now());

      sendEvent({
        step: "generating",
        progress: 8,
        message: `[${accLabel}] Đang chuẩn bị phiên tạo video...`,
        provider: "muse",
        accountId: account.id,
        accountLabel: accLabel,
        sceneIndex
      });

      try {
        // Pre-renew session and wake cloud VM via serialized 10-min cached HTTP call
        await this._renewAccountSessionSafe(account);
        if (account.isDead || account.quotaStatus === "account_dead") {
          const deadErr = new Error(account.quotaMessage || `Tài khoản ${accLabel} bị tự động đăng xuất (TK Die).`);
          deadErr.isAuthError = true;
          throw deadErr;
        }
        realExecCount += 1;

        const result = await this._withAccountTaskLock(lockKey, () =>
          this._runSingleSideChatAttempt({
            account,
            fullPrompt,
            resolution,
            refImage,
            outputDir,
            customSaveDir,
            deterministicFilename,
            sceneIndex,
            signal,
            onProgress: (progress, message) => {
              sendEvent({
                step: progress >= 95 ? "downloading" : "generating",
                progress,
                message,
                provider: "muse",
                accountId: account.id,
                accountLabel: accLabel,
                sceneIndex
              });
            }
          })
        );

        if (account.quotaStatus !== "ok" || account.quotaMessage || account.quotaResetAt || account.lastErrorNote) {
          this._clearAccountQuota(account);
        }
        account.isDead = false;
        account.hadLoggedIn = true;
        account.lastErrorNote = null;
        account.lastErrorAt = null;
        account.successCount = (Number(account.successCount) || 0) + 1;
        this._saveAccounts();

        const imageFilenames = [
          ...(Array.isArray(referenceImages) ? referenceImages.map((x) => x?.filename).filter(Boolean) : []),
          startImage?.filename,
          refImage?.filename
        ].filter(Boolean);

        if (typeof registerVideo === "function") {
          registerVideo(projectId, result.filename, {
            prompt: String(prompt),
            rawPrompt: String(rawPrompt || prompt),
            provider: "muse",
            type: refImage ? "I2V" : "T2V",
            ...(imageFilenames.length > 0 ? { images: imageFilenames } : {}),
            downloadQuality: "720",
            accountId: result.accountId,
            accountLabel: result.accountLabel,
            createdAt: new Date().toISOString()
          });
        }

        const videoUrl = `/__projects/${encodeURIComponent(projectId)}/videos/${encodeURIComponent(result.filename)}?t=${Date.now()}`;
        const qual = result.actualResolution || "720p";
        sendEvent({
          step: "done",
          progress: 100,
          filename: result.filename,
          localPath: result.localPath,
          savedPath: result.savedPath || result.localPath,
          videoUrl,
          actualDuration: result.actualDuration,
          actualResolution: result.actualResolution,
          downloadQuality: qual,
          actualDownloadQuality: qual,
          provider: "muse",
          accountId: result.accountId,
          accountLabel: result.accountLabel,
          sceneIndex
        });
        return;
      } catch (err) {
        if (err.name === "AbortError" || signal?.aborted) {
          throw err;
        }
        lastErr = err;
        lastFailedAccount = account;

        if (err.isQuotaError || err.isAuthError) {
          quotaExhaustedAccountIds.add(account.id);
          for (const sib of this._getSiblingSameIdentityAccounts(account)) {
            quotaExhaustedAccountIds.add(sib.id);
          }
          if (err.isQuotaError) {
            if (!err.alreadyMarkedQuota) {
              this._markAccountQuotaExhausted(
                account,
                err.message || "Hết lượt tạo video (Hết Quota)",
                Date.now(),
                effectiveSceneNumber
              );
            }
          } else if (err.isAuthError) {
            this._markAccountDead(
              account,
              err.message || "Bị tự động đăng xuất khỏi Muse.ai",
              effectiveSceneNumber
            );
          }
        } else {
          this._recordAccountErrorNote(account, err.message || "Lỗi tạo video", effectiveSceneNumber);
        }

        const shortReason = err.isAuthError
          ? "TK Die (bị tự đăng xuất)"
          : err.isQuotaError
            ? "Hết lượt video 24h"
            : err.isRefusalError
              ? "Từ chối tạo cảnh này"
              : stripBidiControls(String(err.message || "Lỗi tạm thời"))
                  .replace(/^\[[^\]]+\]\s*/, "")
                  .slice(0, 110);
        failedAttemptNotes.push(`${accLabel}: ${shortReason}`);

        const remainingHealthy = candidates.filter(
          (a) =>
            !quotaExhaustedAccountIds.has(a.id) &&
            !a.isDead &&
            a.quotaStatus !== "account_dead" &&
            !this._isAccountQuotaActive(a) &&
            a.quotaStatus !== "token_expired"
        );
        const untriedHealthy = remainingHealthy
          .filter((a) => !triedAccountIds.has(a.id))
          .sort((a, b) => getActiveLoad(a) - getActiveLoad(b));
        if (
          remainingHealthy.length === 0 ||
          (!err.isQuotaError && !err.isAuthError && realExecCount >= maxRealExecRetries)
        ) {
          break;
        }
        if (untriedHealthy.length === 0 && realExecCount >= 2) {
          break;
        }

        if (attempt + 1 < maxAttempts) {
          const nextAcc = untriedHealthy[0] || remainingHealthy[0];
          const nextLabel = nextAcc.accountName || nextAcc.email || nextAcc.name;
          const reasonTag = err.isQuotaError
            ? "hết lượt 24h"
            : err.isAuthError
              ? "TK Die (tự logout)"
              : err.isRefusalError
                ? "từ chối cảnh"
                : "lỗi tạm thời";
          sendEvent({
            step: "generating",
            progress: 12,
            message: `[TK: ${accLabel} — ${reasonTag}] Tự động chuyển sang TK ${nextLabel} (lần thử ${attempt + 2})...`,
            provider: "muse",
            accountId: nextAcc.id,
            accountLabel: nextLabel,
            sceneIndex
          });
          await sleep(1000, signal);
        }
      } finally {
        const cur = this.accountActiveCounts.get(lockKey) || 1;
        if (cur <= 1) this.accountActiveCounts.delete(lockKey);
        else this.accountActiveCounts.set(lockKey, cur - 1);
      }
    }

    const finalAccLabel = lastFailedAccount
      ? lastFailedAccount.accountName || lastFailedAccount.email || lastFailedAccount.name
      : "";
    const rawFinalMsg = stripBidiControls(
      String(lastErr?.message || "Không tạo được video Muse-Pain. Vui lòng kiểm tra hạn mức tài khoản Muse.ai.")
    ).replace(new RegExp(`^\\[\\s*(?:TK:\\s*)?${(finalAccLabel || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\]\\s*`, "i"), "");

    const trailNote =
      failedAttemptNotes.length > 1
        ? ` (Lịch sử thử TK: ${failedAttemptNotes.join(" -> ")})`
        : "";
    const formattedMsg = finalAccLabel
      ? `[TK: ${finalAccLabel}] ${rawFinalMsg}${trailNote}`
      : `${rawFinalMsg}${trailNote}`;

    const finalError = new Error(formattedMsg);
    if (lastFailedAccount) {
      finalError.accountId = lastFailedAccount.id;
      finalError.accountLabel = finalAccLabel;
    }
    throw finalError;
  }

  attachToExpress(app, { getCoreAccounts, getProjectVideosDir, registerProjectVideo, createSseSender }) {
    // 1. Intercept JSON responses ONLY on /__browser/status and /__browser/accounts* (NEVER touch /__browser/gpt-accounts!)
    app.use("/__browser", (req, res, next) => {
      const subPath = String(req.path || "").split("?")[0];
      const origJson = res.json.bind(res);
      res.json = (body) => {
        if (body && typeof body === "object") {
          const isUnifiedAccountsRoute =
            subPath === "/status" || subPath === "/accounts" || subPath.startsWith("/accounts/");
          if (isUnifiedAccountsRoute && Array.isArray(body.accounts)) {
            const baseList = typeof getCoreAccounts === "function" ? getCoreAccounts() : body.accounts;
            const nonMuse = baseList.filter((a) => a.provider !== "muse");
            body.accounts = [...nonMuse, ...this.listPublicAccounts()];
          }
          if (subPath === "/status" && !body.muse) {
            body.muse = this.getProviderState();
          }
        }
        return origJson(body);
      };
      next();
    });

    // 2. Handle POST /__browser/accounts for provider === "muse"
    app.post("/__browser/accounts", (req, res, next) => {
      const { provider, name } = req.body || {};
      if (provider !== "muse") return next();
      try {
        const account = this.createAccount(name);
        return res.json({
          ok: true,
          account,
          accounts: this.listPublicAccounts()
        });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    // 3. Handle POST /__browser/accounts/mark-stale for provider === "muse"
    app.post("/__browser/accounts/mark-stale", (req, res, next) => {
      const { provider, accountId } = req.body || {};
      if (provider !== "muse") return next();
      try {
        const acc = accountId ? this.getAccount(accountId) : this.getActiveAccount();
        if (acc) {
          if (acc.hadLoggedIn || acc.accountName || acc.vmId || Number(acc.successCount) > 0) {
            this._markAccountDead(acc, "Tài khoản bị tự động đăng xuất khỏi phiên");
          } else {
            acc.lastLoginStatus = "logged_out";
            this._saveAccounts();
          }
        }
        return res.json({ ok: true, account: acc, accounts: this.listPublicAccounts() });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    // 3b. Handle POST /__browser/accounts/reset-all-quota and /__browser/accounts/:id/reset-quota
    app.post("/__browser/accounts/reset-all-quota", (req, res) => {
      try {
        for (const acc of this.accounts) {
          if (acc.isDead || acc.quotaStatus === "account_dead") {
            continue;
          }
          if (acc.lastLoginStatus === "logged_in" || acc.quotaStatus === "quota_exhausted") {
            this._clearAccountQuota(acc);
          } else {
            this.accountQuotaCooldownUntil.delete(acc.id);
          }
        }
        this._saveAccounts();
        return res.json({ ok: true, accounts: this.listPublicAccounts() });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    app.post("/__browser/accounts/:id/reset-quota", (req, res, next) => {
      if (!String(req.params.id).startsWith("muse_")) return next();
      try {
        const acc = this.getAccount(req.params.id);
        if (!acc) return res.status(404).json({ error: "Account not found" });
        this._clearAccountQuota(acc);
        this._saveAccounts();
        return res.json({ ok: true, account: acc, accounts: this.listPublicAccounts() });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    // 4. Handle /__browser/accounts/:id/* when :id starts with "muse_"
    app.post("/__browser/accounts/:id/activate", (req, res, next) => {
      if (!String(req.params.id).startsWith("muse_")) return next();
      try {
        const account = this.activateAccount(req.params.id);
        return res.json({ ok: true, account, accounts: this.listPublicAccounts() });
      } catch (err) {
        return res.status(404).json({ error: err.message });
      }
    });

    app.patch("/__browser/accounts/:id", (req, res, next) => {
      if (!String(req.params.id).startsWith("muse_")) return next();
      try {
        const account = this.renameAccount(req.params.id, req.body?.name);
        return res.json({ ok: true, account, accounts: this.listPublicAccounts() });
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }
    });

    app.post("/__browser/accounts/:id/open-login", async (req, res, next) => {
      if (!String(req.params.id).startsWith("muse_")) return next();
      try {
        await this.openLoginBrowser(req.params.id, { forLogin: true });
        return res.json({
          ok: true,
          message: "Đang mở trang đăng nhập Muse-Pain...",
          accounts: this.listPublicAccounts()
        });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    app.post("/__browser/accounts/:id/open-browser", async (req, res, next) => {
      if (!String(req.params.id).startsWith("muse_")) return next();
      try {
        await this.openLoginBrowser(req.params.id, { forLogin: false });
        return res.json({
          ok: true,
          message: "Đang mở trình duyệt Muse-Pain...",
          account: this.getAccount(req.params.id),
          accounts: this.listPublicAccounts()
        });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    app.post("/__browser/accounts/:id/check-login", async (req, res, next) => {
      if (!String(req.params.id).startsWith("muse_")) return next();
      try {
        const passive = req.query.passive === "1" || req.query.passive === "true" || req.body?.passive === true;
        const manual = req.query.manual === "1" || req.query.manual === "true" || req.body?.manual === true;
        const status = await this.checkLogin(req.params.id, { passive, manual });
        const hasOpenWin = this.loginBrowsers.has(req.params.id);
        return res.json({
          ok: true,
          status,
          providerState: {
            ...this.getProviderState(),
            hasPage: hasOpenWin,
            isLaunching: false
          },
          closedAfterLogout: false,
          accounts: this.listPublicAccounts()
        });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    app.post("/__browser/accounts/:id/close-browser", async (req, res, next) => {
      if (!String(req.params.id).startsWith("muse_")) return next();
      try {
        const closed = await this.closeLoginBrowser(req.params.id);
        return res.json({
          ok: true,
          closed,
          accounts: this.listPublicAccounts()
        });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    app.delete("/__browser/accounts/:id", async (req, res, next) => {
      if (!String(req.params.id).startsWith("muse_")) return next();
      try {
        const accounts = await this.deleteAccount(req.params.id);
        return res.json({ ok: true, accounts });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    // 5. MoonReel / PAIN Studio Info & Folder Endpoints
    app.get("/__projects/:id/muse-studio-info", (req, res) => {
      const projectId = String(req.params.id);
      const defaultDir = getProjectVideosDir(projectId);
      const activeSaveDir = this.getActiveSaveDir(projectId, defaultDir);
      return res.json({
        ok: true,
        projectId,
        defaultSaveDir: defaultDir,
        saveDir: activeSaveDir,
        accounts: this.listPublicAccounts()
      });
    });

    app.post("/__projects/:id/muse-select-save-folder", async (req, res) => {
      const projectId = String(req.params.id);
      const defaultDir = getProjectVideosDir(projectId);
      const curDir = this.getActiveSaveDir(projectId, defaultDir);
      try {
        if (req.body?.reset === true) {
          this.setCustomSaveDir(projectId, "");
          return res.json({ ok: true, saveDir: defaultDir });
        }
        if (req.body?.customDir) {
          this.setCustomSaveDir(projectId, String(req.body.customDir));
          return res.json({ ok: true, saveDir: this.getActiveSaveDir(projectId, defaultDir) });
        }
        const chosen = await openNativeFolderDialog("PAIN Studio — Chọn thư mục tự động lưu Video", curDir);
        if (!chosen) {
          return res.json({ ok: false, cancelled: true, saveDir: curDir });
        }
        this.setCustomSaveDir(projectId, chosen);
        return res.json({ ok: true, saveDir: this.getActiveSaveDir(projectId, defaultDir) });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    });

    app.post("/__projects/:id/muse-open-folder", (req, res) => {
      const projectId = String(req.params.id);
      const defaultDir = getProjectVideosDir(projectId);
      const targetDir = this.getActiveSaveDir(projectId, defaultDir);
      try {
        fs.mkdirSync(targetDir, { recursive: true });
        spawn("explorer.exe", [targetDir], { detached: true, stdio: "ignore" }).unref();
        return res.json({ ok: true, saveDir: targetDir });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    });

    app.post("/__projects/:id/muse-select-input-folder", async (req, res) => {
      try {
        let folder = String(req.body?.folder || "").trim();
        if (!folder) {
          folder = await openNativeFolderDialog("PAIN Studio — Chọn thư mục chứa Ảnh đầu vào (Image-to-Video)");
        }
        if (!folder) {
          return res.json({ ok: false, cancelled: true });
        }
        const resolvedFolder = path.resolve(folder);
        if (!fs.existsSync(resolvedFolder) || !fs.statSync(resolvedFolder).isDirectory()) {
          return res.status(400).json({ ok: false, error: "Thư mục không hợp lệ" });
        }
        const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
        const entries = fs
          .readdirSync(resolvedFolder, { withFileTypes: true })
          .filter((d) => d.isFile() && /\.(png|jpe?g|webp)$/i.test(d.name))
          .sort((a, b) => collator.compare(a.name, b.name));

        const files = entries.map((d) => {
          const fullPath = path.join(resolvedFolder, d.name);
          let size = 0;
          try {
            size = fs.statSync(fullPath).size;
          } catch {}
          return {
            name: d.name,
            path: fullPath,
            size
          };
        });

        return res.json({
          ok: true,
          folder: resolvedFolder,
          count: files.length,
          files
        });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    });

    app.get("/__projects/:id/muse-local-image", (req, res) => {
      const rawPath = String(req.query.path || "").trim();
      if (!rawPath) return res.status(404).end();
      try {
        const resolved = path.resolve(rawPath);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
          return res.status(404).end();
        }
        const ext = path.extname(resolved).toLowerCase();
        if (![".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"].includes(ext)) {
          return res.status(403).end();
        }
        const mime =
          ext === ".jpg" || ext === ".jpeg"
            ? "image/jpeg"
            : ext === ".webp"
              ? "image/webp"
              : ext === ".gif"
                ? "image/gif"
                : "image/png";
        res.setHeader("Content-Type", mime);
        res.setHeader("Cache-Control", "public, max-age=3600");
        fs.createReadStream(resolved).pipe(res);
      } catch {
        res.status(404).end();
      }
    });

    // Ultra-lightweight (~15KB) JPEG thumbnail extractor & cache for completed videos
    // Prevents Chromium Renderer from mounting 200+ 4K <video> hardware decoders (which causes 4GB OOM crashes)!
    let activeThumbJobs = 0;
    const thumbQueue = [];
    const inFlightThumbs = new Map();
    const runNextThumbJob = () => {
      while (activeThumbJobs < 2 && thumbQueue.length > 0) {
        const job = thumbQueue.shift();
        activeThumbJobs++;
        job().finally(() => {
          activeThumbJobs--;
          runNextThumbJob();
        });
      }
    };

    app.get("/__projects/:id/muse-video-thumb", async (req, res) => {
      const projectId = String(req.params.id || "");
      const rawFile = path.basename(String(req.query.file || "").trim());
      if (!projectId || !rawFile || !/\.mp4$/i.test(rawFile)) {
        return res.status(404).end();
      }
      try {
        const defaultDir = getProjectVideosDir(projectId);
        const activeSaveDir = this.getActiveSaveDir(projectId, defaultDir);
        const p1 = path.join(defaultDir, rawFile);
        const p2 = path.join(activeSaveDir, rawFile);
        const videoPath = fs.existsSync(p1) ? p1 : fs.existsSync(p2) ? p2 : null;
        if (!videoPath) return res.status(404).end();

        const thumbsDir = path.join(path.dirname(defaultDir), ".meta", "thumbs");
        fs.mkdirSync(thumbsDir, { recursive: true });
        const thumbPath = path.join(thumbsDir, `${rawFile}.jpg`);

        const videoStat = fs.statSync(videoPath);
        const thumbStat = fs.existsSync(thumbPath) ? fs.statSync(thumbPath) : null;
        if (thumbStat && thumbStat.size > 512 && thumbStat.mtimeMs >= videoStat.mtimeMs) {
          res.setHeader("Content-Type", "image/jpeg");
          res.setHeader("Cache-Control", "no-cache");
          return fs.createReadStream(thumbPath).pipe(res);
        }

        if (!inFlightThumbs.has(thumbPath)) {
          const p = new Promise((resolve) => {
            thumbQueue.push(
              () =>
                new Promise((done) => {
                  const ffmpegBin = detectFfmpegPath();
                  execFile(
                    ffmpegBin,
                    ["-y", "-ss", "0.05", "-i", videoPath, "-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "5", thumbPath],
                    { timeout: 15000, windowsHide: true },
                    () => {
                      resolve();
                      done();
                    }
                  );
                })
            );
            runNextThumbJob();
          }).finally(() => {
            inFlightThumbs.delete(thumbPath);
          });
          inFlightThumbs.set(thumbPath, p);
        }

        await inFlightThumbs.get(thumbPath);
        if (fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 512) {
          res.setHeader("Content-Type", "image/jpeg");
          res.setHeader("Cache-Control", "no-cache");
          return fs.createReadStream(thumbPath).pipe(res);
        }
        return res.status(404).end();
      } catch {
        return res.status(404).end();
      }
    });

    app.post("/__projects/:id/muse-reconcile", (req, res) => {
      const projectId = String(req.params.id);
      const defaultDir = getProjectVideosDir(projectId);
      const activeSaveDir = this.getActiveSaveDir(projectId, defaultDir);
      const { mode = "i2v", items = [] } = req.body || {};

      try {
        fs.mkdirSync(defaultDir, { recursive: true });
        fs.mkdirSync(activeSaveDir, { recursive: true });

        // Collect all valid .mp4 files (>4KB) from both activeSaveDir and defaultDir
        const byPrefix = new Map();
        const byExact = new Map();

        for (const dir of [activeSaveDir, defaultDir]) {
          if (!fs.existsSync(dir)) continue;
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          for (const d of entries) {
            if (!d.isFile() || !/\.mp4$/i.test(d.name)) continue;
            const fullPath = path.join(dir, d.name);
            let st;
            try {
              st = fs.statSync(fullPath);
            } catch {
              continue;
            }
            if (!st || st.size <= 4096) continue;

            // Ensure file also exists in defaultDir so /__projects/:id/videos/:filename can serve it
            const projectVideoPath = path.join(defaultDir, d.name);
            if (!fs.existsSync(projectVideoPath)) {
              try {
                fs.copyFileSync(fullPath, projectVideoPath);
              } catch {}
            }

            const info = {
              filename: d.name,
              savedPath: path.join(activeSaveDir, d.name),
              size: st.size,
              mtimeMs: st.mtimeMs,
              videoUrl: `/__projects/${encodeURIComponent(projectId)}/videos/${encodeURIComponent(d.name)}`
            };
            byExact.set(d.name.toLowerCase(), info);
            const m = d.name.match(/^(\d{3})_/);
            if (m) {
              const pref = m[1];
              const prev = byPrefix.get(pref);
              if (!prev || info.mtimeMs >= prev.mtimeMs) {
                byPrefix.set(pref, info);
              }
            }
          }
        }

        const matched = {};
        for (const it of items) {
          const idx = Number(it.index);
          if (!Number.isFinite(idx) || idx < 0) continue;
          const sceneNumber = idx + 1;
          const expectedName = buildDeterministicFilename({
            sceneNumber,
            sourceName: mode === "t2v" ? "" : it.name || "",
            prompt: it.prompt || ""
          });
          const pref = String(sceneNumber).padStart(3, "0");
          const hit = byExact.get(expectedName.toLowerCase()) || byPrefix.get(pref);
          if (hit) {
            matched[String(idx)] = {
              filename: hit.filename,
              savedPath: hit.savedPath,
              size: hit.size,
              videoUrl: hit.videoUrl
            };
          }
        }

        return res.json({
          ok: true,
          saveDir: activeSaveDir,
          matchedCount: Object.keys(matched).length,
          matched
        });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    });

    app.post("/__projects/:id/muse-merge-videos", async (req, res) => {
      const projectId = String(req.params.id);
      const defaultDir = getProjectVideosDir(projectId);
      const activeSaveDir = this.getActiveSaveDir(projectId, defaultDir);
      const { files = [], outputName = "pain_merged.mp4" } = req.body || {};

      try {
        const validPaths = [];
        for (const f of files) {
          const base = path.basename(String(f || ""));
          if (!base) continue;
          const p1 = path.join(activeSaveDir, base);
          const p2 = path.join(defaultDir, base);
          if (fs.existsSync(p1) && fs.statSync(p1).size > 4096) {
            validPaths.push(p1);
          } else if (fs.existsSync(p2) && fs.statSync(p2).size > 4096) {
            validPaths.push(p2);
          }
        }

        if (validPaths.length < 2) {
          return res.status(400).json({
            ok: false,
            error: "Cần ít nhất 2 video hoàn tất để ghép nối (Merge)"
          });
        }

        const outClean = `${safeFilename(path.basename(outputName, ".mp4"), 64)}_${Date.now().toString().slice(-5)}.mp4`;
        const outProjectPath = path.join(defaultDir, outClean);
        const concatListPath = path.join(defaultDir, `_concat_${Date.now()}.txt`);
        const listBody = validPaths
          .map((p) => {
            const norm = p.replace(/\\/g, "/").replace(/'/g, "'\\''");
            return `file '${norm}'`;
          })
          .join("\n");
        fs.writeFileSync(concatListPath, listBody, "utf8");

        const ffmpegBin = detectFfmpegPath();
        const runFfmpeg = (args) =>
          new Promise((resolve) => {
            execFile(ffmpegBin, args, { timeout: 300000, windowsHide: true }, (err, stdout, stderr) => {
              resolve({ ok: !err, err, stderr });
            });
          });

        let ffRes = await runFfmpeg([
          "-y",
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          concatListPath,
          "-c",
          "copy",
          outProjectPath
        ]);

        if (!ffRes.ok || !fs.existsSync(outProjectPath) || fs.statSync(outProjectPath).size < 4096) {
          ffRes = await runFfmpeg([
            "-y",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            concatListPath,
            "-c:v",
            "libx264",
            "-preset",
            "fast",
            "-crf",
            "22",
            "-c:a",
            "aac",
            "-movflags",
            "+faststart",
            outProjectPath
          ]);
        }

        try {
          if (fs.existsSync(concatListPath)) fs.unlinkSync(concatListPath);
        } catch {}

        if (!ffRes.ok || !fs.existsSync(outProjectPath)) {
          return res.status(500).json({
            ok: false,
            error: `FFmpeg ghép video thất bại: ${(ffRes.stderr || "").slice(-250)}`
          });
        }

        let savedPath = outProjectPath;
        if (path.resolve(activeSaveDir) !== path.resolve(defaultDir)) {
          try {
            const customOut = path.join(activeSaveDir, outClean);
            fs.copyFileSync(outProjectPath, customOut);
            savedPath = customOut;
          } catch {}
        }

        if (typeof registerProjectVideo === "function") {
          registerProjectVideo(projectId, outClean, {
            prompt: `Merged ${validPaths.length} videos (${outClean})`,
            rawPrompt: `Merged ${validPaths.length} videos`,
            provider: "muse",
            type: "MERGED",
            downloadQuality: "720",
            createdAt: new Date().toISOString()
          });
        }

        return res.json({
          ok: true,
          filename: outClean,
          savedPath,
          videoUrl: `/__projects/${encodeURIComponent(projectId)}/videos/${encodeURIComponent(outClean)}`,
          count: validPaths.length
        });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    });

    // Helper: Cryptographically verify Ed25519 generationLease + HWID binding against Public Key
    // Automatically refreshes an expired 30-min lease via /session/validate so long multi-hour runs never fail!
    const verifyGenerationLeaseFromReq = async (req) => {
      try {
        const pubKeyPem = process.env.GENERATION_LEASE_PUBLIC_KEY;
        if (!pubKeyPem) return { ok: false, error: "Thiếu khóa xác thực hệ thống." };
        const lease =
          req.headers["x-phoma-generation-lease"] ||
          req.body?.generationLease ||
          "";
        if (!lease || typeof lease !== "string") {
          return { ok: false, error: "Bạn cần đăng nhập tài khoản PAIN-AiO hợp lệ để tạo video." };
        }

        let devInfo = null;
        const rawDevHeader = req.headers["x-phoma-device-info"];
        if (rawDevHeader) {
          try {
            devInfo = JSON.parse(decodeURIComponent(String(rawDevHeader)));
          } catch {}
        }

        const verifySignedLease = (rawLease) => {
          const parts = String(rawLease || "").split(".");
          if (parts.length !== 3 || parts[0] !== "v1") {
            return { ok: false, reason: "invalid_format", error: "Phiên xác thực (Lease) không hợp lệ." };
          }
          const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
          const sigBuf = Buffer.from(parts[2], "base64url");
          const isValidSig = crypto.verify(null, signingInput, pubKeyPem, sigBuf);
          if (!isValidSig) {
            return { ok: false, reason: "invalid_sig", error: "Chữ ký số Ed25519 không hợp lệ (Phát hiện giả mạo License)." };
          }
          const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
          if (devInfo && devInfo.machineId && devInfo.installationId) {
            const expectedBinding = crypto
              .createHash("sha256")
              .update(`${devInfo.machineId}:${devInfo.installationId}`, "utf8")
              .digest("hex");
            if (claims.deviceBinding !== expectedBinding) {
              return { ok: false, reason: "hwid_mismatch", error: "Tài khoản không khớp với mã phần cứng máy tính này (HWID Mismatch)." };
            }
          }
          if (!claims || claims.licenseStatus !== "active") {
            return { ok: false, reason: "inactive", error: "Tài khoản PAIN-AiO không hoạt động." };
          }
          const nowSec = Math.floor(Date.now() / 1000);
          if (!claims.exp || claims.exp < nowSec) {
            return { ok: false, reason: "expired", claims, error: "Phiên đăng nhập PAIN-AiO đã hết hạn, vui lòng đăng nhập lại." };
          }
          return { ok: true, claims };
        };

        const initialCheck = verifySignedLease(lease);
        if (initialCheck.ok) {
          return initialCheck;
        }
        if (initialCheck.reason !== "expired") {
          return initialCheck;
        }

        // The Ed25519 signature & HWID binding are 100% genuine, only the 30-min exp elapsed -> auto-refresh silently!
        const authHeader = String(req.headers["authorization"] || "");
        const authToken = authHeader.replace(/^Bearer\s+/i, "").trim();
        if (!authToken) {
          return initialCheck;
        }

        const cacheKey = `${authToken}:${initialCheck.claims?.deviceBinding || ""}`;
        const nowSec = Math.floor(Date.now() / 1000);
        const cached = this.refreshedLeaseCache.get(cacheKey);
        if (cached && cached.exp > nowSec + 30) {
          return {
            ok: true,
            claims: cached.claims,
            refreshedLease: cached.lease,
            refreshedLeaseExpiresAt: cached.leaseExpiresAt
          };
        }

        let inflight = this.refreshedLeaseInflight.get(cacheKey);
        if (!inflight) {
          const licenseOrigin = (process.env.LICENSE_API_ORIGIN || "https://pain-aio-auth.nd-thngg.workers.dev").replace(/\/+$/, "");
          inflight = (async () => {
            let lastNetErr = null;
            for (let attempt = 0; attempt < 2; attempt++) {
              try {
                const resp = await fetch(`${licenseOrigin}/session/validate`, {
                  method: "POST",
                  headers: {
                    Authorization: `Bearer ${authToken}`,
                    "Content-Type": "application/json"
                  },
                  body: JSON.stringify({
                    deviceInfo: devInfo || {},
                    issueGenerationLease: true
                  }),
                  signal: AbortSignal.timeout(10000)
                });
                const data = await resp.json().catch(() => null);
                if (resp.ok && data?.generationLease) {
                  const freshCheck = verifySignedLease(data.generationLease);
                  if (freshCheck.ok) {
                    const entry = {
                      lease: data.generationLease,
                      leaseExpiresAt: data.leaseExpiresAt || null,
                      claims: freshCheck.claims,
                      exp: freshCheck.claims.exp
                    };
                    this.refreshedLeaseCache.set(cacheKey, entry);
                    return {
                      ok: true,
                      claims: entry.claims,
                      refreshedLease: entry.lease,
                      refreshedLeaseExpiresAt: entry.leaseExpiresAt
                    };
                  }
                  return freshCheck;
                }
                if (resp.status === 401 || resp.status === 403) {
                  this.refreshedLeaseCache.delete(cacheKey);
                  return {
                    ok: false,
                    error: data?.message || "Phiên đăng nhập PAIN-AiO đã hết hạn, vui lòng đăng nhập lại."
                  };
                }
                lastNetErr = new Error(`HTTP ${resp.status}`);
              } catch (e) {
                lastNetErr = e;
              }
              if (attempt === 0) {
                await new Promise((r) => setTimeout(r, 400));
              }
            }
            return {
              ok: false,
              error: `Không kết nối được máy chủ gia hạn phiên PAIN-AiO (${lastNetErr?.message || "network"}). Vui lòng thử lại.`
            };
          })().finally(() => {
            this.refreshedLeaseInflight.delete(cacheKey);
          });
          this.refreshedLeaseInflight.set(cacheKey, inflight);
        }

        return await inflight;
      } catch (err) {
        return { ok: false, error: "Lỗi xác thực bản quyền PAIN-AiO: " + err.message };
      }
    };

    // 6. Non-blocking Background Task Runner Endpoints (zero SSE connection starvation, survives tab switches!)
    app.post("/__projects/:id/muse-tasks/start", async (req, res) => {
      const leaseCheck = await verifyGenerationLeaseFromReq(req);
      if (!leaseCheck.ok) {
        return res.status(403).json({ ok: false, code: "AUTH_REQUIRED", error: leaseCheck.error });
      }
      const projectId = String(req.params.id);
      const {
        taskKey,
        prompt = "",
        rawPrompt,
        aspectRatio = "9:16",
        resolution = "",
        generationMode = "text",
        referenceImages = [],
        startImage = null,
        localImagePath = "",
        sourceName = "",
        sceneNumber,
        veo3Duration,
        duration,
        sceneIndex,
        preferredAccountId,
        selectedAccountIds = []
      } = req.body || {};

      if (!String(prompt).trim()) {
        return res.status(400).json({ ok: false, error: "prompt required" });
      }

      const key = String(taskKey || `scene_${sceneIndex ?? Date.now()}`);
      if (!this.projectTasks.has(projectId)) {
        this.projectTasks.set(projectId, new Map());
      }
      const pMap = this.projectTasks.get(projectId);

      // Abort previous task on same key if still running
      const existing = pMap.get(key);
      if (existing && existing.status === "running" && existing.abortController) {
        try {
          existing.abortController.abort();
        } catch {}
      }

      const abortController = new AbortController();
      const taskState = {
        taskKey: key,
        itemId: req.body?.itemId ? String(req.body.itemId) : null,
        runId: req.body?.runId ? String(req.body.runId) : null,
        prompt: String(rawPrompt || prompt || ""),
        sceneIndex: sceneIndex !== undefined ? Number(sceneIndex) : undefined,
        status: "running",
        progress: 6,
        message: "Đang khởi tạo đoạn chat phụ mới...",
        accountId: preferredAccountId || null,
        accountLabel: null,
        videoUrl: null,
        filename: null,
        savedPath: null,
        error: null,
        updatedAt: Date.now(),
        abortController
      };
      pMap.set(key, taskState);

      const outputDir = getProjectVideosDir(projectId);
      const customSaveDir = this.getActiveSaveDir(projectId, outputDir);

      // Run asynchronously in background
      (async () => {
        try {
          await this.generateVideoForProject({
            projectId,
            prompt: String(prompt),
            rawPrompt: String(rawPrompt || prompt),
            aspectRatio: String(aspectRatio || "9:16"),
            resolution: String(resolution || ""),
            generationMode: String(generationMode || "text"),
            duration: Number(veo3Duration || duration || 6),
            referenceImages: Array.isArray(referenceImages) ? referenceImages : [],
            startImage,
            localImagePath: String(localImagePath || ""),
            sourceName: String(sourceName || ""),
            sceneNumber: sceneNumber !== undefined ? Number(sceneNumber) : undefined,
            sceneIndex: sceneIndex !== undefined ? Number(sceneIndex) : undefined,
            preferredAccountId: preferredAccountId ? String(preferredAccountId) : undefined,
            selectedAccountIds: Array.isArray(selectedAccountIds) ? selectedAccountIds : [],
            outputDir,
            customSaveDir,
            registerVideo: registerProjectVideo,
            sendEvent: (ev) => {
              taskState.updatedAt = Date.now();
              if (ev.accountId) taskState.accountId = ev.accountId;
              if (ev.accountLabel) taskState.accountLabel = ev.accountLabel;

              if (ev.step === "generating" || ev.step === "downloading") {
                taskState.status = "running";
                taskState.progress = Math.max(8, Math.min(98, Number(ev.progress) || 20));
                taskState.message = ev.message || "Đang tạo video...";
              } else if (ev.step === "done") {
                taskState.status = "completed";
                taskState.progress = 100;
                taskState.message = "Hoàn tất & Đã lưu";
                taskState.filename = ev.filename;
                taskState.savedPath = ev.savedPath || ev.localPath;
                taskState.videoUrl = ev.videoUrl;
                taskState.actualDuration = ev.actualDuration || null;
                taskState.actualResolution = ev.actualResolution || null;
                taskState.error = null;
              } else if (ev.step === "need_login" || ev.step === "error") {
                taskState.status = "failed";
                taskState.progress = 0;
                taskState.error = ev.error || "Lỗi tạo video Muse-Pain";
                taskState.message = taskState.error;
              }
            },
            signal: abortController.signal
          });
        } catch (err) {
          taskState.updatedAt = Date.now();
          if (err.accountId) taskState.accountId = err.accountId;
          if (err.accountLabel) taskState.accountLabel = err.accountLabel;
          if (err.name === "AbortError" || abortController.signal.aborted) {
            taskState.status = "idle";
            taskState.progress = 0;
            taskState.message = "Đã dừng";
            taskState.error = null;
          } else {
            taskState.status = "failed";
            taskState.progress = 0;
            const rawErr = err.message || "Lỗi tạo video Muse-Pain";
            taskState.error =
              taskState.accountLabel && !/^\[TK:\s*/i.test(rawErr)
                ? `[TK: ${taskState.accountLabel}] ${rawErr}`
                : rawErr;
            taskState.message = taskState.error;
          }
        } finally {
          taskState.abortController = null;
        }
      })();

      return res.json({
        ok: true,
        taskKey: key,
        status: "running",
        ...(leaseCheck.refreshedLease
          ? {
              refreshedLease: leaseCheck.refreshedLease,
              refreshedLeaseExpiresAt: leaseCheck.refreshedLeaseExpiresAt || null
            }
          : {})
      });
    });

    app.get("/__projects/:id/muse-tasks/status", (req, res) => {
      const projectId = String(req.params.id);
      const pMap = this.projectTasks.get(projectId);
      const tasks = {};
      if (pMap) {
        for (const [k, v] of pMap.entries()) {
          const { abortController, ...pub } = v;
          tasks[k] = pub;
        }
      }
      return res.json({
        ok: true,
        tasks,
        museAccounts: this.listPublicAccounts()
      });
    });

    app.post("/__projects/:id/muse-tasks/stop", (req, res) => {
      const projectId = String(req.params.id);
      const { taskKey, clearFinished } = req.body || {};
      const pMap = this.projectTasks.get(projectId);
      let stopped = 0;
      if (pMap) {
        for (const [k, v] of pMap.entries()) {
          if (taskKey && k !== String(taskKey)) continue;
          if (v.status === "running" && v.abortController) {
            try {
              v.abortController.abort();
              v.status = "idle";
              v.progress = 0;
              v.message = "Đã dừng";
              v.abortController = null;
              stopped++;
            } catch {}
          } else if (clearFinished && v.status !== "running") {
            pMap.delete(k);
          }
        }
      }
      return res.json({ ok: true, stopped });
    });

    // 7. Handle POST /__projects/:id/generate-muse-video (legacy SSE compatibility)
    app.post("/__projects/:id/generate-muse-video", async (req, res) => {
      const projectId = String(req.params.id);
      const {
        prompt = "",
        rawPrompt,
        aspectRatio = "9:16",
        generationMode = "text",
        referenceImages = [],
        startImage = null,
        localImagePath = "",
        sourceName = "",
        sceneNumber,
        veo3Duration,
        duration,
        sceneIndex,
        preferredAccountId,
        selectedAccountIds = []
      } = req.body || {};

      if (!String(prompt).trim()) {
        return res.status(400).json({ error: "prompt required" });
      }

      const outputDir = getProjectVideosDir(projectId);
      const customSaveDir = this.getActiveSaveDir(projectId, outputDir);
      const sendSse = createSseSender(res);
      const abortController = new AbortController();
      let finished = false;

      res.on("close", () => {
        if (!finished) {
          abortController.abort();
        }
      });

      try {
        await this.generateVideoForProject({
          projectId,
          prompt: String(prompt),
          rawPrompt: String(rawPrompt || prompt),
          aspectRatio: String(aspectRatio || "9:16"),
          generationMode: String(generationMode || "text"),
          duration: Number(veo3Duration || duration || 6),
          referenceImages: Array.isArray(referenceImages) ? referenceImages : [],
          startImage,
          localImagePath: String(localImagePath || ""),
          sourceName: String(sourceName || ""),
          sceneNumber: sceneNumber !== undefined ? Number(sceneNumber) : undefined,
          sceneIndex: sceneIndex !== undefined ? Number(sceneIndex) : undefined,
          preferredAccountId: preferredAccountId ? String(preferredAccountId) : undefined,
          selectedAccountIds: Array.isArray(selectedAccountIds) ? selectedAccountIds : [],
          outputDir,
          customSaveDir,
          registerVideo: registerProjectVideo,
          sendEvent: (ev) => sendSse({ ...ev, provider: "muse" }),
          signal: abortController.signal
        });
      } catch (err) {
        if (err.name !== "AbortError") {
          sendSse({
            step: "error",
            provider: "muse",
            error: err.message || "Lỗi tạo video Muse-Pain",
            sceneIndex
          });
        }
      } finally {
        finished = true;
        await new Promise((r) => setTimeout(r, 250));
        res.end();
      }
    });

    // 8. Attach Authorized-User PAIN-AiO MCP Bridge (Documentary & Envato Source Supplement Pipeline)
    try {
      const { PainMcpBridge } = require("./pain-mcp-bridge.cjs");
      this.mcpBridge = new PainMcpBridge({ museEngine: this, userDataDir: this.userDataDir });
      this.mcpBridge.attachRoutes(app);
    } catch (mcpErr) {
      console.error("[PainMcpBridge] init error:", mcpErr);
    }
  }
}

module.exports = {
  MusePainEngine,
  isQuotaExhaustedText,
  isHardSystemQuotaText,
  parseMuseQuotaReset
};
