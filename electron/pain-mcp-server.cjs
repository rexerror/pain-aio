#!/usr/bin/env node
"use strict";

/**
 * PAIN-AiO Stdio MCP Server (Zero external npm dependencies)
 * Connects AI Agents (Antigravity, Claude Desktop, Cursor) to the local running PAIN-AiO app.
 * Enforces per-user MCP authorization managed by PAIN-AiO Admin.
 */

const fs = require("node:fs");
const path = require("node:path");

const SERVER_INFO = {
  name: "pain-aio-mcp",
  version: "1.9.2"
};

function logErr(...args) {
  process.stderr.write(`[pain-aio-mcp] ${args.join(" ")}\n`);
}

function getDataDir() {
  if (process.env.PAIN_AIO_DATA_DIR && fs.existsSync(process.env.PAIN_AIO_DATA_DIR)) {
    return path.resolve(process.env.PAIN_AIO_DATA_DIR);
  }
  return path.resolve(__dirname, "..", ".pain-aio-data");
}

function loadLocalConnection() {
  const connPath = path.join(getDataDir(), "mcp-connection.json");
  if (!fs.existsSync(connPath)) {
    throw new Error(
      "Không tìm thấy phiên chạy của PAIN-AiO (mcp-connection.json). Hãy mở ứng dụng PAIN-AiO và đăng nhập tài khoản được cấp phép MCP trước."
    );
  }
  const conn = JSON.parse(fs.readFileSync(connPath, "utf8"));
  if (!conn || !conn.apiOrigin || !conn.sessionToken) {
    throw new Error("Thông tin kết nối PAIN-AiO không hợp lệ. Hãy khởi động lại ứng dụng PAIN-AiO.");
  }
  return conn;
}

async function callPainBridge(urlPath, { method = "GET", body = null, timeoutMs = 900000 } = {}) {
  const conn = loadLocalConnection();
  const fullUrl = `${conn.apiOrigin.replace(/\/$/, "")}${urlPath}`;
  let res;
  try {
    res = await fetch(fullUrl, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Phoma-Local-Session": conn.sessionToken,
        ...(conn.mcpSecret ? { "X-Pain-Mcp-Secret": conn.mcpSecret } : {})
      },
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    throw new Error(
      `Không kết nối được tới ứng dụng PAIN-AiO tại ${conn.apiOrigin} (${err.message}). Hãy đảm bảo PAIN-AiO đang mở.`
    );
  }

  const data = await res.json().catch(() => null);
  if (!res.ok || (data && data.ok === false)) {
    throw new Error(data?.error || data?.message || `PAIN-AiO trả về lỗi HTTP ${res.status}`);
  }
  return data;
}

const TOOLS = [
  {
    name: "pain_mcp_status",
    description:
      "Kiểm tra trạng thái kết nối PAIN-AiO MCP, quyền cấp phép của tài khoản hiện tại và sức chứa bể tài khoản Muse-Pain (bao nhiêu tài khoản còn lượt, bao nhiêu hết lượt 24h hoặc TK Die, kích thước lô song song khuyến nghị).",
    inputSchema: {
      type: "object",
      properties: {
        designatedAccountIds: {
          type: "array",
          items: { type: "string" },
          description: "Tùy chọn: Danh sách ID hoặc tên tài khoản Muse-Pain chỉ định riêng."
        }
      }
    }
  },
  {
    name: "pain_inspect_source",
    description:
      "Quét kho video source (thư mục footage Envato có tên file tiếng Anh mô tả cảnh HOẶC file cache painflow_clip_cache_UNREAL_OCEAN.json / Footage.json), tự động loại trừ các clip đã dùng ở các Phần trước trong used_clips_registry.json để kiểm tra số lượng clip còn mới (fresh_unused_clips) theo từ khóa hoặc danh mục.",
    inputSchema: {
      type: "object",
      properties: {
        sourceDir: {
          type: "string",
          description: "Đường dẫn thư mục chứa video source (ví dụ thư mục footage tải từ Envato)."
        },
        cacheJsonPath: {
          type: "string",
          description:
            "Tùy chọn: Đường dẫn tới painflow_clip_cache_UNREAL_OCEAN.json hoặc Footage.json nếu làm việc với kho Documentary có sẵn cache."
        },
        usedClipsRegistryPath: {
          type: "string",
          description:
            "Tùy chọn: Đường dẫn tới used_clips_registry.json để loại trừ 100% các clip đã dùng ở các Phần (Part 1..N-1) trước đó."
        },
        currentProjectFolder: {
          type: "string",
          description: "Tùy chọn: Tên hoặc đường dẫn thư mục dự án của Phần hiện tại để không tự khóa clip của chính Phần đang dựng."
        },
        queryKeywords: {
          type: "array",
          items: { type: "string" },
          description: "Danh sách từ khóa tiếng Anh hoặc tiếng Việt cần tìm (ví dụ ['mantis shrimp', 'tôm bọ ngựa', 'nudibranch'])."
        },
        categoryFilter: {
          type: "string",
          description: "Lọc theo tên category trong kho (ví dụ 'Tôm Bọ Ngựa', 'Bạch Tuộc', 'Antarctica')."
        },
        limit: {
          type: "number",
          description: "Số lượng clip mẫu tối đa trả về (mặc định 120)."
        }
      }
    }
  },
  {
    name: "pain_render_to_source",
    description:
      "Điều khiển PAIN-AiO chạy song song (1 Prompt = 1 Tài khoản Muse-Pain khỏe) để render video B-roll/Documentary bù vào đúng thư mục source đích. Tự động đặt tên file mô tả tiếng Anh chuẩn Envato (sạch ký tự &, <, >, không bắt đầu bằng 0_ cho Premiere Pro 2026), chuẩn hóa 2K (2560x1440) hoặc 4K @ 30.0 FPS đạt 100% strict-safe (>= 5.3 MB, >= 0.75 MB/s), trích ảnh QC 3 khung hình (.qc_frames/*_qc.jpg) để kiểm duyệt giải phẫu/chữ, và tự động ghi nguyên tử vào painflow_clip_cache_UNREAL_OCEAN.json / Footage.json / disk_index.json nếu được cấu hình.",
    inputSchema: {
      type: "object",
      required: ["targetDir", "scenes"],
      properties: {
        targetDir: {
          type: "string",
          description:
            "Thư mục gốc để lưu video xuất ra (ví dụ 'D:\\7. Source\\UNREAL OCEAN\\08. AI SUPPLEMENT' hoặc thư mục source của dự án)."
        },
        subfolder: {
          type: "string",
          description: "Tùy chọn: Tên thư mục con bên trong targetDir (ví dụ tên tập/chủ đề 'Part4_Camouflage')."
        },
        preset: {
          type: "string",
          enum: ["underwater_documentary", "nature_documentary", "raw"],
          description:
            "Preset quang học điện ảnh: 'underwater_documentary' (mặc định — nước biển tự nhiên, marine snow, ROV camera, không màu CGI bóng, không chữ), 'nature_documentary', hoặc 'raw'."
        },
        resolution: {
          type: "string",
          enum: ["2K", "4K", "1080p"],
          description: "Độ phân giải xuất ra (mặc định '2K' = 2560x1440 khớp Scale=150 trên sequence 4K Premiere)."
        },
        aspectRatio: {
          type: "string",
          enum: ["16:9", "9:16"],
          description: "Tỷ lệ khung hình (mặc định '16:9')."
        },
        enforce30FpsStrictSafe: {
          type: "boolean",
          description:
            "Mặc định true: Chuẩn hóa FFmpeg về đúng 30.0 FPS và dung lượng >= 5.3 MB (>= 0.75 MB/s) để đạt chuẩn strict-safe và nhận +15.0 điểm ưu tiên Native 30 FPS trên Premiere Pro 2026."
        },
        extractQcGrid: {
          type: "boolean",
          description: "Mặc định true: Tự trích ảnh ghép ngang 3 frame (15%, 50%, 85%) lưu tại .qc_frames/*_qc.jpg để AI kiểm tra giải phẫu & chữ."
        },
        wait: {
          type: "boolean",
          description:
            "Mặc định true: Chờ lô render hoàn tất rồi trả kết quả ngay. Đặt false nếu chạy lô rất lớn (>25 cảnh) và muốn theo dõi qua pain_get_batch_status."
        },
        designatedAccountIds: {
          type: "array",
          items: { type: "string" },
          description: "Tùy chọn: Chỉ chạy trên các tài khoản Muse-Pain được chỉ định."
        },
        autoRegisterCaches: {
          type: "object",
          description:
            "Tùy chọn: Tự động ghi an toàn (có backup .bak + atomic write) metadata clip mới kèm is_ai_generated=true vào bộ cache Documentary.",
          properties: {
            painflowCachePath: {
              type: "string",
              description: "Ví dụ: 'D:\\7. Source\\UNREAL OCEAN\\painflow_clip_cache_UNREAL_OCEAN.json'"
            },
            footageJsonPath: {
              type: "string",
              description: "Ví dụ: 'd:\\6. Youtube\\Documentary\\Skill & Footage\\Footage.json'"
            },
            diskIndexPath: {
              type: "string",
              description: "Ví dụ: 'd:\\6. Youtube\\Documentary\\Skill & Footage\\disk_index.json'"
            }
          }
        },
        scenes: {
          type: "array",
          description: "Danh sách các phân cảnh cần tạo bù vào source.",
          items: {
            type: "object",
            required: ["prompt"],
            properties: {
              sceneId: { type: "string", description: "Mã định danh cảnh (ví dụ 'ch2_mantis_01')." },
              descriptiveFilename: {
                type: "string",
                description:
                  "Tên file tiếng Anh mô tả chi tiết nội dung cảnh theo chuẩn Envato (ví dụ 'macro-peacock-mantis-shrimp-stalked-eyes-scanning-coral-reef'). Không chứa &, <, >, không bắt đầu bằng 0_."
              },
              prompt: {
                type: "string",
                description: "Câu prompt tiếng Anh mô tả chi tiết chủ thể, hành động sinh học, góc máy và ánh sáng."
              },
              category: {
                type: "string",
                description: "Tên danh mục khớp với kho Footage.json (ví dụ '01. ĐỘNG VẬT BIỂN / Tôm Bọ Ngựa')."
              },
              description: {
                type: "string",
                description: "Mô tả tiếng Việt/Anh của clip để lưu vào descCache phục vụ thuật toán chấm điểm match câu thoại."
              },
              impact: {
                type: "string",
                enum: ["hero", "standard"],
                description: "Mức độ ấn tượng thị giác ('hero' hoặc 'standard', mặc định 'standard')."
              },
              shotSize: {
                type: "string",
                description: "Cỡ cảnh ('toàn', 'trung', 'cận', 'đặc tả')."
              }
            }
          }
        }
      }
    }
  },
  {
    name: "pain_get_batch_status",
    description: "Kiểm tra tiến độ và kết quả chi tiết của một lô render MCP theo batchId.",
    inputSchema: {
      type: "object",
      required: ["batchId"],
      properties: {
        batchId: { type: "string", description: "Mã batchId nhận được từ pain_render_to_source." }
      }
    }
  },
  {
    name: "pain_reject_and_delete_clip",
    description:
      "Xóa ngay một video AI không đạt kiểm duyệt hình ảnh (bị dị dạng giải phẫu sinh vật hoặc dính chữ/watermark trên ảnh QC 3 frame) và gỡ sạch khóa filename|filesize khỏi painflow_clip_cache_UNREAL_OCEAN.json, Footage.json, disk_index.json trước khi render lại cảnh thay thế.",
    inputSchema: {
      type: "object",
      required: ["filePath"],
      properties: {
        filePath: { type: "string", description: "Đường dẫn đầy đủ tới file .mp4 cần loại bỏ." },
        qcImagePath: { type: "string", description: "Tùy chọn: Đường dẫn tới ảnh QC 3 frame để xóa kèm." },
        autoRegisterCaches: {
          type: "object",
          properties: {
            painflowCachePath: { type: "string" },
            footageJsonPath: { type: "string" },
            diskIndexPath: { type: "string" }
          }
        }
      }
    }
  }
];

async function executeTool(name, args = {}) {
  if (name === "pain_mcp_status") {
    const ids = Array.isArray(args.designatedAccountIds) ? args.designatedAccountIds.join(",") : "";
    const qs = ids ? `?ids=${encodeURIComponent(ids)}` : "";
    const status = await callPainBridge("/__mcp/status", { method: "GET", timeoutMs: 20000 });
    const accs = ids ? await callPainBridge(`/__mcp/accounts${qs}`, { method: "GET", timeoutMs: 20000 }) : status.capacity;
    return {
      connected: true,
      authorizedUser: status.username,
      role: status.role,
      capacity: accs
    };
  }

  if (name === "pain_inspect_source") {
    return await callPainBridge("/__mcp/inspect-source", {
      method: "POST",
      body: args,
      timeoutMs: 60000
    });
  }

  if (name === "pain_render_to_source") {
    return await callPainBridge("/__mcp/render-batch", {
      method: "POST",
      body: args,
      timeoutMs: 3600000 // up to 60 minutes for multi-wave documentary supplement batches
    });
  }

  if (name === "pain_get_batch_status") {
    return await callPainBridge(`/__mcp/batch/${encodeURIComponent(String(args.batchId || ""))}`, {
      method: "GET",
      timeoutMs: 20000
    });
  }

  if (name === "pain_reject_and_delete_clip") {
    return await callPainBridge("/__mcp/reject-clip", {
      method: "POST",
      body: args,
      timeoutMs: 30000
    });
  }

  throw new Error(`Không tìm thấy công cụ MCP: ${name}`);
}

// ============================================================================
// STDIO JSON-RPC 2.0 TRANSPORT (Supports newline-delimited & Content-Length)
// ============================================================================
let useContentLengthFraming = false;

function sendRpcMessage(msgObj) {
  const json = JSON.stringify(msgObj);
  if (useContentLengthFraming) {
    const byteLen = Buffer.byteLength(json, "utf8");
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleRpcRequest(req) {
  if (!req || typeof req !== "object") return;
  const { id, method, params } = req;

  // Notifications have no id -> no response sent
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === "initialize") {
      const clientProto = params?.protocolVersion || "2024-11-05";
      return sendRpcMessage({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: clientProto,
          capabilities: {
            tools: {}
          },
          serverInfo: SERVER_INFO
        }
      });
    }

    if (method === "ping") {
      return sendRpcMessage({ jsonrpc: "2.0", id, result: {} });
    }

    if (method === "tools/list") {
      return sendRpcMessage({
        jsonrpc: "2.0",
        id,
        result: { tools: TOOLS }
      });
    }

    if (method === "resources/list") {
      return sendRpcMessage({ jsonrpc: "2.0", id, result: { resources: [] } });
    }

    if (method === "prompts/list") {
      return sendRpcMessage({ jsonrpc: "2.0", id, result: { prompts: [] } });
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const out = await executeTool(toolName, toolArgs);
        return sendRpcMessage({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(out, null, 2)
              }
            ],
            isError: false
          }
        });
      } catch (toolErr) {
        return sendRpcMessage({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: `Lỗi PAIN-AiO MCP: ${toolErr.message}`
              }
            ],
            isError: true
          }
        });
      }
    }

    return sendRpcMessage({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`
      }
    });
  } catch (err) {
    return sendRpcMessage({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: err.message || "Internal MCP server error"
      }
    });
  }
}

let rawBuffer = Buffer.alloc(0);

process.stdin.on("data", (chunk) => {
  rawBuffer = Buffer.concat([rawBuffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);

  while (rawBuffer.length > 0) {
    const headerProbe = rawBuffer.slice(0, Math.min(rawBuffer.length, 64)).toString("utf8");
    if (/^Content-Length:/i.test(headerProbe)) {
      useContentLengthFraming = true;
      const sepIdx = rawBuffer.indexOf("\r\n\r\n");
      if (sepIdx === -1) break;
      const headerStr = rawBuffer.slice(0, sepIdx).toString("utf8");
      const m = headerStr.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        rawBuffer = rawBuffer.slice(sepIdx + 4);
        continue;
      }
      const bodyLen = parseInt(m[1], 10);
      const totalNeeded = sepIdx + 4 + bodyLen;
      if (rawBuffer.length < totalNeeded) break;
      const jsonStr = rawBuffer.slice(sepIdx + 4, totalNeeded).toString("utf8");
      rawBuffer = rawBuffer.slice(totalNeeded);
      try {
        handleRpcRequest(JSON.parse(jsonStr));
      } catch (e) {
        logErr("Failed to parse Content-Length JSON-RPC:", e.message);
      }
    } else {
      const nlIdx = rawBuffer.indexOf(0x0a); // \n
      if (nlIdx === -1) break;
      const line = rawBuffer.slice(0, nlIdx).toString("utf8").trim();
      rawBuffer = rawBuffer.slice(nlIdx + 1);
      if (!line) continue;
      try {
        handleRpcRequest(JSON.parse(line));
      } catch (e) {
        logErr("Failed to parse newline JSON-RPC:", e.message);
      }
    }
  }
});

process.stdin.resume();
logErr(`PAIN-AiO MCP Stdio Server v${SERVER_INFO.version} ready.`);
