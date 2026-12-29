#!/usr/bin/env node
/**
 * Zero-dependency Node.js (18+) CLI and client for Handraw Cloud PAYG API.
 * Uses native fetch and node:* standard library modules only.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const DEFAULT_BASE_URL = "https://handraw-style.com";
export const DEFAULT_WALLET_URL = "https://handraw-style.com/?view=wallet&utm_source=skill_cli";
export const DEFAULT_SCOPES = ["studio", "library", "publish"];
export const DEFAULT_CLIENT_NAME = "handraw-skill-cli";
export const DEFAULT_CREATION_SOURCE = "quick";
export const DEFAULT_BATCH_WORKERS = 1;
export const MAX_BATCH_WORKERS = 3;
export const DEVICE_POLL_JITTER_MS = 600;
export const DEFAULT_GENERATE_TIMEOUT_MS = 210_000;
export const DEFAULT_TASK_POLL_INTERVAL_MS = 3_000;
export const DEFAULT_TASK_RECOVERY_TIMEOUT_MS = 210_000;
export const DEFAULT_RECHARGE_POLL_INTERVAL_MS = 3_000;
export const DEFAULT_RECHARGE_TIMEOUT_MS = 300_000;
export const DEFAULT_BATCH_MAX_RETRIES = 5;
export const DEFAULT_BATCH_RETRY_BASE_SEC = 3;
export const MAX_REF_IMAGES = 6;
export const MAX_INLINE_REF_BYTES = 14 * 1024 * 1024;
export const USER_AGENT = "HandrawCloudCLI/1.0.0 (Node)";

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_INSUFFICIENT_CASH = 2;
export const EXIT_AUTH_REQUIRED = 3;

const SCRIPT_FILE = fileURLToPath(import.meta.url);

export function defaultRechargeCommand(amountYuan = 10, method = "wechat") {
  return `node "${SCRIPT_FILE}" recharge --amount ${amountYuan} --method ${method}`;
}

export class HandrawCloudError extends Error {
  constructor(message, { status = 0, code = "cloud_error", payload = null } = {}) {
    super(message);
    this.name = "HandrawCloudError";
    this.status = status;
    this.code = code;
    this.payload = payload && typeof payload === "object" ? payload : {};
  }

  toJSON() {
    const data = {
      ok: false,
      code: this.code,
      error: this.message,
    };
    if (this.status) {
      data.status = this.status;
    }
    if (this.payload?.safe_rewrite_suggestion) {
      data.safeRewriteSuggestion = this.payload.safe_rewrite_suggestion;
    }
    if (this.payload?.refunded !== undefined) {
      data.refunded = Boolean(this.payload.refunded);
    }
    return data;
  }
}

export class AuthRequiredError extends HandrawCloudError {
  constructor(
    message = `尚未登录 Handraw 账号，请先运行 \`node "${SCRIPT_FILE}" login\` 完成微信扫码授权，或设置 \`HANDRAW_API_KEY\` 环境变量。`,
    { status = 401, code = "login_required", payload = null } = {}
  ) {
    super(message, { status, code, payload });
    this.name = "AuthRequiredError";
  }
}

export class InsufficientCashError extends HandrawCloudError {
  constructor(
    message = "账户余额或免费额度不足，请先充值后再继续生图。",
    {
      status = 402,
      code = "insufficient_cash",
      payload = null,
      walletUrl = DEFAULT_WALLET_URL,
      rechargeCommand = defaultRechargeCommand(10, "wechat"),
      balanceCents = null,
      totalCents = null,
      quotaLimitReason = null,
    } = {}
  ) {
    super(message || "账户余额或免费额度不足，请先充值后再继续生图。", {
      status,
      code: code || "insufficient_cash",
      payload,
    });
    this.name = "InsufficientCashError";
    this.walletUrl = walletUrl || DEFAULT_WALLET_URL;
    this.rechargeCommand = rechargeCommand || defaultRechargeCommand(10, "wechat");
    this.balanceCents = balanceCents;
    this.totalCents = totalCents;
    this.quotaLimitReason = quotaLimitReason;
  }

  toJSON() {
    const data = {
      ok: false,
      code: this.code,
      error: this.message,
      status: this.status,
      walletUrl: this.walletUrl,
      rechargeCommand: this.rechargeCommand,
    };
    if (this.balanceCents !== null && this.balanceCents !== undefined) {
      data.balanceCents = Number(this.balanceCents);
    }
    if (this.totalCents !== null && this.totalCents !== undefined) {
      data.totalCents = Number(this.totalCents);
    }
    if (
      this.balanceCents !== null &&
      this.balanceCents !== undefined &&
      this.totalCents !== null &&
      this.totalCents !== undefined
    ) {
      data.shortfallCents = Math.max(0, Number(this.totalCents) - Number(this.balanceCents));
    }
    if (this.quotaLimitReason) {
      data.quotaLimitReason = this.quotaLimitReason;
    }
    return data;
  }
}

export function getBaseUrl(baseUrl = null) {
  const raw = String(baseUrl || process.env.HANDRAW_BASE_URL || DEFAULT_BASE_URL).trim();
  return (raw || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function expandHome(inputPath) {
  if (!inputPath) return inputPath;
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function getProfileHome() {
  const envHome = process.env.HANDRAW_PROFILE_HOME;
  if (envHome && envHome.trim()) {
    return path.resolve(expandHome(envHome.trim()));
  }
  return path.join(os.homedir(), ".handraw-style");
}

export function getAuthFilePath(authPath = null) {
  if (authPath) {
    return path.resolve(expandHome(String(authPath)));
  }
  return path.join(getProfileHome(), "community_auth.json");
}

export function loadSavedAuth(authPath = null) {
  const filePath = getAuthFilePath(authPath);
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function resolveAuthToken({ explicitToken = null, authPath = null } = {}) {
  if (explicitToken && String(explicitToken).trim()) {
    return String(explicitToken).trim();
  }
  const envKey = String(process.env.HANDRAW_API_KEY || "").trim();
  if (envKey) {
    return envKey;
  }
  const saved = loadSavedAuth(authPath);
  for (const field of ["token", "access_token", "accessToken"]) {
    const val = saved[field];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  if (typeof saved.api_key === "string") {
    const candidate = saved.api_key.trim();
    if (candidate.startsWith("hwt_") || candidate.startsWith("sk-hw-")) {
      return candidate;
    }
  }
  return null;
}

export function saveAuthToken(
  token,
  { baseUrl = null, user = null, scopes = null, authPath = null } = {}
) {
  const filePath = getAuthFilePath(authPath);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const existing = loadSavedAuth(filePath);
  const merged = {
    ...existing,
    token,
    access_token: token,
    base_url: getBaseUrl(baseUrl),
  };
  if (Array.isArray(scopes) && scopes.length > 0) {
    merged.scopes = [...scopes];
  }
  if (user && typeof user === "object") {
    if (user.username) {
      merged.username = String(user.username);
    }
    const display = user.displayName || user.display_name;
    if (display) {
      merged.display_name = String(display);
    }
  }
  merged.updated_at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  const payload = JSON.stringify(merged, null, 2) + "\n";
  const tmpPath = path.join(
    dir,
    `.community_auth.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // ignore chmod errors on unsupported filesystems
      }
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return filePath;
}

function safeJsonParse(text) {
  if (!text || !text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : { data: parsed };
  } catch {
    return { error: text.trim().slice(0, 500) };
  }
}

function guessExtension(contentType = "", imageUrl = "") {
  const ctype = String(contentType || "").split(";")[0].trim().toLowerCase();
  const map = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
  };
  if (map[ctype]) return map[ctype];
  if (imageUrl && !imageUrl.startsWith("data:")) {
    try {
      const ext = path.extname(new URL(imageUrl).pathname).toLowerCase();
      if ([".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) {
        return ext;
      }
    } catch {
      // ignore invalid URL
    }
  }
  return ".png";
}

function detectImageMime(filePath, buffer) {
  const ext = path.extname(filePath).toLowerCase();
  const extMap = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
  };
  if (extMap[ext]) return extMap[ext];

  if (buffer && buffer.length >= 12) {
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
      return "image/png";
    }
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return "image/jpeg";
    }
    if (buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") {
      return "image/webp";
    }
    if (buffer.subarray(0, 4).toString("ascii") === "GIF8") {
      return "image/gif";
    }
  }
  return "image/png";
}

function writeBytesAtomic(targetPath, buffer) {
  const resolved = path.resolve(targetPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.handraw_tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return resolved;
}

function writeJsonAtomic(targetPath, obj) {
  const buf = Buffer.from(JSON.stringify(obj, null, 2) + "\n", "utf8");
  return writeBytesAtomic(targetPath, buf);
}

function decodeDataUrl(dataUrl) {
  const raw = String(dataUrl || "");
  if (!raw.startsWith("data:")) {
    return null;
  }
  const commaIdx = raw.indexOf(",");
  if (commaIdx < 0) return null;
  const header = raw.slice(5, commaIdx);
  const mime = header.split(";")[0] || "image/png";
  const body = raw.slice(commaIdx + 1);
  const buffer = header.includes(";base64")
    ? Buffer.from(body, "base64")
    : Buffer.from(decodeURIComponent(body), "utf8");
  return { mime, buffer };
}

function indexedOutputPath(baseOut, index, total, fallbackExt) {
  const parsed = path.parse(baseOut);
  if (total <= 1) {
    return parsed.ext ? baseOut : `${baseOut}${fallbackExt}`;
  }
  const ext = parsed.ext || fallbackExt;
  const stem = parsed.ext ? parsed.name : parsed.base;
  return path.join(parsed.dir, `${stem}_${index + 1}${ext}`);
}

function defaultOutputPath(outDir = null, index = null, prefix = "handraw") {
  const dir = outDir ? String(outDir) : "./handraw_out";
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const suffix =
    index !== null && index !== undefined
      ? `_${String(index + 1).padStart(2, "0")}`
      : `_${crypto.randomBytes(3).toString("hex")}`;
  return path.join(dir, `${prefix}_${stamp}${suffix}.png`);
}

function isSameOrigin(urlA, urlB) {
  try {
    return new URL(urlA).origin === new URL(urlB).origin;
  } catch {
    return false;
  }
}

function extractImageEntries(payload) {
  let rawItems = [];
  if (Array.isArray(payload?.images)) {
    rawItems = payload.images;
  } else if (Array.isArray(payload?.data)) {
    rawItems = payload.data;
  } else if (typeof payload?.imageUrl === "string") {
    rawItems = [payload.imageUrl];
  } else if (typeof payload?.url === "string") {
    rawItems = [payload.url];
  }

  const entries = [];
  for (const item of rawItems) {
    if (typeof item === "string" && item.trim()) {
      entries.push({ url: item.trim() });
    } else if (item && typeof item === "object") {
      const url = item.url || item.imageUrl || item.dataUrl;
      const b64 = item.b64_json || item.b64 || item.base64;
      const mime = String(item.mimeType || item.mime_type || "image/png");
      if (typeof url === "string" && url.trim()) {
        entries.push({ url: url.trim(), mime });
      } else if (typeof b64 === "string" && b64.trim()) {
        entries.push({ b64: b64.trim(), mime });
      }
    }
  }
  return entries;
}

function defaultSleep(seconds) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, seconds * 1000)));
}

function openExternalTarget(target) {
  const safeTarget = String(target || "").trim();
  if (!safeTarget) return;
  try {
    let cmd;
    let args;
    if (process.platform === "win32") {
      // Avoid `cmd /c start`, which splits URLs containing `&` (e.g. `?view=device&code=XXXX`).
      cmd = "rundll32.exe";
      args = ["url.dll,FileProtocolHandler", safeTarget];
    } else if (process.platform === "darwin") {
      cmd = "open";
      args = [safeTarget];
    } else {
      cmd = "xdg-open";
      args = [safeTarget];
    }
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
  } catch {
    // best-effort open
  }
}

export function formatYuanFromCents(cents) {
  const num = Number(cents ?? 0);
  if (!Number.isFinite(num)) return "¥0.00";
  return `¥${(num / 100).toFixed(2)}`;
}

export function normalizeResolution(res, fallback = "1k") {
  const raw = String(res || "").trim().toLowerCase();
  if (!raw) return fallback;
  if (["1k", "2k", "4k"].includes(raw)) return raw;
  return raw;
}

export function selectImageSpec(
  specifications,
  { specId = null, model = null, resolution = null, ratio = null } = {}
) {
  const list = Array.isArray(specifications) ? specifications : [];
  const eligible = list.filter((s) => s && typeof s === "object" && s.verified !== false && s.enabled !== false);
  if (eligible.length === 0) {
    throw new HandrawCloudError("服务端当前没有可用的已验证生图规格（specifications 为空）", {
      code: "no_available_specs",
    });
  }

  if (specId) {
    const targetId = String(specId).trim();
    const exact =
      eligible.find((s) => String(s.id || "") === targetId) ||
      eligible.find((s) => String(s.id || "").toLowerCase() === targetId.toLowerCase());
    if (!exact) {
      throw new HandrawCloudError(`找不到可用的生图规格 specId：${targetId}`, {
        code: "spec_not_found",
      });
    }
    return exact;
  }

  const targetRes = normalizeResolution(resolution, "1k");
  let pool = eligible.filter((s) => String(s.resolution || "").toLowerCase() === targetRes);
  if (pool.length === 0 && !resolution) {
    pool = eligible;
  }
  if (pool.length === 0) {
    throw new HandrawCloudError(`找不到分辨率为 ${targetRes} 的可用生图规格`, {
      code: "spec_not_found",
    });
  }

  if (model) {
    const needle = String(model).trim().toLowerCase();
    const exactModel = pool.filter(
      (s) =>
        String(s.model || "").toLowerCase() === needle ||
        String(s.name || "").toLowerCase() === needle
    );
    const fuzzyModel =
      exactModel.length > 0
        ? exactModel
        : pool.filter(
            (s) =>
              String(s.model || "").toLowerCase().includes(needle) ||
              String(s.name || "").toLowerCase().includes(needle)
          );
    if (fuzzyModel.length === 0) {
      throw new HandrawCloudError(`找不到匹配的模型规格：${model}（resolution=${targetRes}）`, {
        code: "spec_not_found",
      });
    }
    pool = fuzzyModel;
  }

  if (ratio) {
    const cleanRatio = String(ratio).trim();
    const ratioSupported = pool.filter(
      (s) => s.sizes && typeof s.sizes === "object" && Object.prototype.hasOwnProperty.call(s.sizes, cleanRatio)
    );
    if (ratioSupported.length > 0) {
      pool = ratioSupported;
    }
  }

  const sorted = [...pool].sort((a, b) => {
    if (!model) {
      const aFree = a.freeQuotaEligible === true ? 1 : 0;
      const bFree = b.freeQuotaEligible === true ? 1 : 0;
      if (aFree !== bFree) return bFree - aFree;
    }
    const aPrice = Number(a.priceCents ?? Number.MAX_SAFE_INTEGER);
    const bPrice = Number(b.priceCents ?? Number.MAX_SAFE_INTEGER);
    if (aPrice !== bPrice) return aPrice - bPrice;
    const aSizes = a.sizes && typeof a.sizes === "object" ? Object.keys(a.sizes).length : 0;
    const bSizes = b.sizes && typeof b.sizes === "object" ? Object.keys(b.sizes).length : 0;
    return bSizes - aSizes;
  });

  return sorted[0];
}

function isInsufficientCode(status, code) {
  const c = String(code || "").toLowerCase();
  if (status === 402) return true;
  return [
    "insufficient_cash",
    "insufficient_credits",
    "quota_daily_limit_reached",
  ].includes(c);
}

function isRetryable429Error(err) {
  if (!(err instanceof HandrawCloudError)) return false;
  if (err.status !== 429) return false;
  const c = String(err.code || "").toLowerCase();
  if (c === "content_policy_cooldown") return false;
  return [
    "generation_in_progress",
    "free_concurrency_limited",
    "global_generation_busy",
    "http_429",
    "rate_limited",
  ].includes(c) || c === "";
}

function isRecoverableGenerateFailure(err) {
  if (!(err instanceof HandrawCloudError)) return false;
  if (err.code === "timeout" || err.code === "network_error") return true;
  if (err.status === 502 || err.status === 504) return true;
  if (err.status === 503 && err.code === "http_503") return true;
  return false;
}

export class HandrawCloudClient {
  constructor({
    baseUrl = null,
    token = null,
    authPath = null,
    timeoutMs = 30_000,
    generateTimeoutMs = DEFAULT_GENERATE_TIMEOUT_MS,
    taskPollIntervalMs = DEFAULT_TASK_POLL_INTERVAL_MS,
    taskRecoveryTimeoutMs = DEFAULT_TASK_RECOVERY_TIMEOUT_MS,
    rechargePollIntervalMs = DEFAULT_RECHARGE_POLL_INTERVAL_MS,
    batchRetryBaseSec = DEFAULT_BATCH_RETRY_BASE_SEC,
    batchMaxRetries = DEFAULT_BATCH_MAX_RETRIES,
    fetchImpl = null,
    sleepFn = defaultSleep,
  } = {}) {
    this.baseUrl = getBaseUrl(baseUrl);
    this.authPath = getAuthFilePath(authPath);
    this._explicitToken = token;
    this.timeoutMs = timeoutMs;
    this.generateTimeoutMs = generateTimeoutMs;
    this.taskPollIntervalMs = taskPollIntervalMs;
    this.taskRecoveryTimeoutMs = taskRecoveryTimeoutMs;
    this.rechargePollIntervalMs = rechargePollIntervalMs;
    this.batchRetryBaseSec = batchRetryBaseSec;
    this.batchMaxRetries = batchMaxRetries;
    this._fetch = fetchImpl || globalThis.fetch;
    this._sleep = sleepFn || defaultSleep;
  }

  getToken({ required = true } = {}) {
    const token = resolveAuthToken({
      explicitToken: this._explicitToken,
      authPath: this.authPath,
    });
    if (required && !token) {
      throw new AuthRequiredError();
    }
    return token;
  }

  async _fetchWithTimeout(url, options = {}, timeoutMs = null) {
    const effectiveTimeout = timeoutMs || this.timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);
    try {
      return await this._fetch(url, { ...options, signal: controller.signal });
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new HandrawCloudError(`请求超时（${Math.round(effectiveTimeout / 1000)}s）：${url}`, {
          code: "timeout",
        });
      }
      throw new HandrawCloudError(`无法连接到 ${this.baseUrl}：${err?.message || err}`, {
        code: "network_error",
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async _requestJson(method, apiPath, { body = null, auth = false, timeoutMs = null } = {}) {
    const url = `${this.baseUrl}${apiPath}`;
    const headers = {
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    };
    if (auth) {
      const token = this.getToken({ required: true });
      headers.Authorization = `Bearer ${token}`;
    }
    let payloadStr;
    if (body !== null && body !== undefined) {
      payloadStr = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
    }

    const resp = await this._fetchWithTimeout(
      url,
      { method: method.toUpperCase(), headers, body: payloadStr },
      timeoutMs
    );
    const text = await resp.text();
    const data = safeJsonParse(text);

    if (!resp.ok) {
      const code = String(data.code || data.error_code || "").trim();
      const msg = String(data.message || data.error || `HTTP ${resp.status} 请求失败`).trim();

      if (resp.status === 401 || ["unauthorized", "login_required", "invalid_token"].includes(code)) {
        throw new AuthRequiredError(msg || "登录态已失效，请重新扫码登录 Handraw 账号。", {
          status: resp.status,
          code: code || "login_required",
          payload: data,
        });
      }
      if (isInsufficientCode(resp.status, code)) {
        throw new InsufficientCashError(msg || "账户余额或免费额度不足，请先充值。", {
          status: resp.status,
          code: code || "insufficient_cash",
          payload: data,
          walletUrl: DEFAULT_WALLET_URL,
          rechargeCommand: defaultRechargeCommand(10, "wechat"),
          balanceCents: data.balanceCents ?? null,
          totalCents: data.totalCents ?? data.requiredCents ?? null,
          quotaLimitReason: data.quota_limit_reason || null,
        });
      }
      throw new HandrawCloudError(msg, {
        status: resp.status,
        code: code || `http_${resp.status}`,
        payload: data,
      });
    }
    return data;
  }

  // ---- Device Auth ----

  async startDeviceLogin({ scopes = null, clientName = DEFAULT_CLIENT_NAME } = {}) {
    const payload = {
      scopes: Array.isArray(scopes) && scopes.length > 0 ? [...scopes] : [...DEFAULT_SCOPES],
      clientName: String(clientName || DEFAULT_CLIENT_NAME).trim().slice(0, 60),
    };
    const data = await this._requestJson("POST", "/api/auth/device", {
      body: payload,
      auth: false,
      timeoutMs: 30_000,
    });
    const deviceCode = String(data.deviceCode || data.device_code || "").trim();
    const userCode = String(data.userCode || data.user_code || "").trim();
    const rawUri = String(
      data.verification_uri_complete ||
        data.verificationUrl ||
        data.verification_uri ||
        (userCode ? `/?view=device&code=${encodeURIComponent(userCode)}` : "")
    ).trim();
    const fullUri = rawUri ? new URL(rawUri, `${this.baseUrl}/`).toString() : "";
    const expiresIn = Number(data.expiresIn || data.expires_in || 600);
    const interval = Math.max(1, Number(data.interval || 5));

    if (!deviceCode || !fullUri) {
      throw new HandrawCloudError("服务端未返回有效的设备登录信息", {
        code: "invalid_device_response",
        payload: data,
      });
    }
    return {
      ok: true,
      status: "pending",
      deviceCode,
      userCode,
      verificationUrl: fullUri,
      verification_uri_complete: fullUri,
      expiresIn,
      interval,
    };
  }

  async pollDeviceTokenOnce(deviceCode) {
    const cleanCode = String(deviceCode || "").trim();
    if (!cleanCode) {
      throw new HandrawCloudError("缺少 deviceCode", { code: "missing_device_code" });
    }
    let data;
    try {
      data = await this._requestJson("POST", "/api/auth/device/token", {
        body: { deviceCode: cleanCode },
        auth: false,
        timeoutMs: 30_000,
      });
    } catch (err) {
      if (err instanceof HandrawCloudError) {
        if (err.code === "authorization_pending") {
          return { ok: false, status: "pending", code: "authorization_pending" };
        }
        if (err.code === "slow_down") {
          return { ok: false, status: "slow_down", code: "slow_down" };
        }
      }
      throw err;
    }

    const token = String(data.token || data.access_token || data.accessToken || "").trim();
    if (!token) {
      throw new HandrawCloudError("设备授权响应缺少令牌", {
        code: "missing_token",
        payload: data,
      });
    }
    const user = data.user && typeof data.user === "object" ? data.user : null;
    const scopes = Array.isArray(data.scopes) ? data.scopes : null;
    const savedTo = saveAuthToken(token, {
      baseUrl: this.baseUrl,
      user,
      scopes,
      authPath: this.authPath,
    });
    return {
      ok: true,
      status: "approved",
      user: user || {},
      scopes: scopes || [...DEFAULT_SCOPES],
      savedTo,
    };
  }

  async pollDeviceLogin(
    deviceCode,
    { interval = 5, maxWaitSeconds = 0, sleepFn = null } = {}
  ) {
    const sleeper = sleepFn || this._sleep;
    const jitterSec = DEVICE_POLL_JITTER_MS / 1000;

    if (!maxWaitSeconds || Number(maxWaitSeconds) <= 0) {
      return this.pollDeviceTokenOnce(deviceCode);
    }

    let currentInterval = Math.max(1, Number(interval || 5));
    const deadline = Date.now() + Number(maxWaitSeconds) * 1000;

    while (true) {
      const remainingSec = (deadline - Date.now()) / 1000;
      if (remainingSec <= 0) {
        return { ok: false, status: "pending", code: "poll_timeout" };
      }
      const waitSec = Math.min(currentInterval + jitterSec, remainingSec);
      await sleeper(waitSec);
      const res = await this.pollDeviceTokenOnce(deviceCode);
      if (res.status === "approved") {
        return res;
      }
      if (res.status === "slow_down") {
        currentInterval += 5;
      }
    }
  }

  async login({
    openBrowser = true,
    scopes = null,
    clientName = DEFAULT_CLIENT_NAME,
    maxWaitSeconds = null,
    sleepFn = null,
    onStart = null,
  } = {}) {
    const sleeper = sleepFn || this._sleep;
    const jitterSec = DEVICE_POLL_JITTER_MS / 1000;

    const started = await this.startDeviceLogin({ scopes, clientName });
    if (typeof onStart === "function") {
      onStart(started);
    }
    if (openBrowser) {
      openExternalTarget(started.verification_uri_complete);
    }

    let interval = Math.max(1, Number(started.interval || 5));
    const totalWaitSec = Number(maxWaitSeconds || started.expiresIn || 600);
    const deadline = Date.now() + totalWaitSec * 1000;

    while (true) {
      const remainingSec = (deadline - Date.now()) / 1000;
      if (remainingSec <= 0) {
        throw new HandrawCloudError("设备扫码登录超时，请重新执行 login。", {
          code: "expired_token",
        });
      }
      await sleeper(Math.min(interval + jitterSec, remainingSec));
      const res = await this.pollDeviceTokenOnce(started.deviceCode);
      if (res.status === "approved") {
        return {
          ...res,
          verificationUrl: started.verificationUrl,
          userCode: started.userCode,
        };
      }
      if (res.status === "slow_down") {
        interval += 5;
      }
    }
  }

  // ---- Identity, Economy & Models ----

  async getStatus() {
    const [me, economy] = await Promise.all([
      this._requestJson("GET", "/api/auth/me", { auth: true, timeoutMs: 30_000 }),
      this._requestJson("GET", "/api/economy", { auth: true, timeoutMs: 30_000 }),
    ]);

    const balanceCents =
      economy?.cash?.balanceCents ??
      me?.cash?.balanceCents ??
      (typeof me?.balance === "number" ? Math.round(me.balance * 100) : 0);
    const heldCents = economy?.cash?.heldCents ?? me?.cash?.heldCents ?? 0;
    const balanceYuan = Number((Number(balanceCents) / 100).toFixed(2));
    const freeQuota = Array.isArray(economy?.freeQuota) ? economy.freeQuota : [];
    const points = Number(economy?.points ?? me?.points ?? 0);

    return {
      ok: true,
      user: {
        username: me?.username || "",
        displayName: me?.displayName || me?.username || "",
        authKind: me?.authKind || "token",
        scopes: Array.isArray(me?.scopes) ? me.scopes : [],
      },
      currency: me?.currency || "CNY",
      balanceCents: Number(balanceCents),
      heldCents: Number(heldCents),
      balanceYuan,
      points,
      freeQuota,
      walletUrl: DEFAULT_WALLET_URL,
      rechargeCommand: defaultRechargeCommand(10, "wechat"),
    };
  }

  async getPublicModels() {
    const data = await this._requestJson("GET", "/api/economy/public-models", {
      auth: false,
      timeoutMs: 30_000,
    });
    const specs = Array.isArray(data?.specifications)
      ? data.specifications.filter((s) => s && s.verified !== false && s.enabled !== false)
      : [];
    return {
      ok: true,
      specifications: specs,
      policies: Array.isArray(data?.policies) ? data.policies : [],
    };
  }

  // ---- Quote ----

  async quote({
    specId = null,
    model = null,
    resolution = null,
    ratio = null,
    count = 1,
    items = null,
    specifications = null,
  } = {}) {
    let quoteItems;
    let selectedSpec = null;

    if (Array.isArray(items) && items.length > 0) {
      quoteItems = items;
    } else {
      const specs = Array.isArray(specifications)
        ? specifications
        : (await this.getPublicModels()).specifications;
      selectedSpec = selectImageSpec(specs, { specId, model, resolution, ratio });
      const itemObj = {
        specId: selectedSpec.id,
        model: selectedSpec.model,
        resolution: selectedSpec.resolution,
      };
      if (ratio) itemObj.ratio = String(ratio).trim();
      const qty = Math.max(1, Math.min(200, Number(count || 1)));
      quoteItems = Array.from({ length: qty }, () => ({ ...itemObj }));
    }

    const data = await this._requestJson("POST", "/api/studio/quote", {
      body: { items: quoteItems },
      auth: true,
      timeoutMs: 30_000,
    });
    return {
      ...data,
      selectedSpec,
      walletUrl: DEFAULT_WALLET_URL,
      rechargeCommand: defaultRechargeCommand(10, "wechat"),
    };
  }

  // ---- Reference Image Handling ----

  async _prepareRefImages(refImages) {
    if (!Array.isArray(refImages) || refImages.length === 0) {
      return [];
    }
    const cleaned = refImages.map((r) => String(r || "").trim()).filter(Boolean);
    if (cleaned.length > MAX_REF_IMAGES) {
      throw new HandrawCloudError(`参考图最多支持 ${MAX_REF_IMAGES} 张，当前传入 ${cleaned.length} 张`, {
        code: "too_many_ref_images",
      });
    }

    const prepared = [];
    let totalInlineBytes = 0;

    for (const ref of cleaned) {
      if (ref.startsWith("data:") || /^https?:\/\//i.test(ref) || ref.startsWith("/uploads/")) {
        prepared.push({ value: ref, isLocal: false, name: "ref" });
        if (ref.startsWith("data:")) {
          totalInlineBytes += Buffer.byteLength(ref, "utf8");
        }
        continue;
      }

      const resolvedPath = path.resolve(expandHome(ref));
      if (!fs.existsSync(resolvedPath)) {
        throw new HandrawCloudError(`找不到本地参考图文件：${resolvedPath}`, {
          code: "ref_image_not_found",
        });
      }
      const stat = fs.statSync(resolvedPath);
      if (!stat.isFile()) {
        throw new HandrawCloudError(`参考图路径不是文件：${resolvedPath}`, {
          code: "invalid_ref_image",
        });
      }
      const buf = fs.readFileSync(resolvedPath);
      const mime = detectImageMime(resolvedPath, buf);
      const dataUrl = `data:${mime};base64,${buf.toString("base64")}`;
      totalInlineBytes += Buffer.byteLength(dataUrl, "utf8");
      prepared.push({
        value: dataUrl,
        isLocal: true,
        name: path.basename(resolvedPath),
      });
    }

    if (totalInlineBytes <= MAX_INLINE_REF_BYTES) {
      return prepared.map((p) => p.value);
    }

    // Fallback: externalize large inline refs via POST /api/studio/uploads so we stay under 20 MiB cap.
    const uploaded = [];
    for (const item of prepared) {
      if (item.value.startsWith("data:")) {
        const up = await this._requestJson("POST", "/api/studio/uploads", {
          body: {
            dataUrl: item.value,
            nameZh: item.name,
            cat: "import",
          },
          auth: true,
          timeoutMs: 60_000,
        });
        const url = String(up.url || up.imageUrl || up.path || "").trim();
        if (!url) {
          throw new HandrawCloudError("参考图上传成功但服务端未返回图片地址", {
            code: "upload_invalid_response",
            payload: up,
          });
        }
        uploaded.push(url);
      } else {
        uploaded.push(item.value);
      }
    }
    return uploaded;
  }

  // ---- Image Download ----

  async _downloadImage(entry, targetPath, index, total) {
    if (entry.b64) {
      const buf = Buffer.from(entry.b64, "base64");
      const ext = guessExtension(entry.mime || "image/png");
      const finalPath = indexedOutputPath(targetPath, index, total, ext);
      return writeBytesAtomic(finalPath, buf);
    }

    const rawUrl = entry.url;
    if (rawUrl.startsWith("data:")) {
      const decoded = decodeDataUrl(rawUrl);
      if (!decoded) {
        throw new HandrawCloudError("无效的 data URI 图片数据", { code: "invalid_data_url" });
      }
      const ext = guessExtension(decoded.mime);
      const finalPath = indexedOutputPath(targetPath, index, total, ext);
      return writeBytesAtomic(finalPath, decoded.buffer);
    }

    const fullUrl = new URL(rawUrl, `${this.baseUrl}/`).toString();
    const headers = {
      "User-Agent": USER_AGENT,
      Accept: "image/*,*/*;q=0.8",
    };
    if (isSameOrigin(fullUrl, this.baseUrl)) {
      const token = this.getToken({ required: false });
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    }

    const resp = await this._fetchWithTimeout(fullUrl, { method: "GET", headers }, 60_000);
    if (!resp.ok) {
      throw new HandrawCloudError(`下载生成图片失败（HTTP ${resp.status}）：${fullUrl}`, {
        status: resp.status,
        code: "image_download_failed",
      });
    }
    const contentType = resp.headers.get("content-type") || "";
    const arrayBuf = await resp.arrayBuffer();
    const ext = guessExtension(contentType, fullUrl);
    const finalPath = indexedOutputPath(targetPath, index, total, ext);
    return writeBytesAtomic(finalPath, Buffer.from(arrayBuf));
  }

  // ---- Task Recovery Poll ----

  async pollStudioTask({ taskId = null, requestId = null, originalError = null } = {}) {
    const params = new URLSearchParams();
    if (taskId) params.set("id", String(taskId));
    if (requestId) params.set("requestId", String(requestId));
    const query = params.toString();
    if (!query) {
      throw originalError || new HandrawCloudError("缺少任务恢复查询参数", { code: "missing_task_id" });
    }

    const deadline = Date.now() + this.taskRecoveryTimeoutMs;
    const pollSec = Math.max(0.05, this.taskPollIntervalMs / 1000);
    let consecutive404 = 0;

    while (true) {
      let data;
      try {
        data = await this._requestJson("GET", `/api/studio/tasks?${query}`, {
          auth: true,
          timeoutMs: 30_000,
        });
        consecutive404 = 0;
      } catch (err) {
        if (err instanceof HandrawCloudError && err.status === 404) {
          consecutive404 += 1;
          if (consecutive404 >= 3) {
            throw originalError || err;
          }
          const remaining = (deadline - Date.now()) / 1000;
          if (remaining <= 0) {
            throw originalError || err;
          }
          await this._sleep(Math.min(pollSec, remaining));
          continue;
        }
        throw err;
      }

      const status = String(data?.status || "").toLowerCase();
      if (status === "success") {
        return data;
      }
      if (["refunded", "failed", "error", "cancelled"].includes(status)) {
        const reason = String(data?.error || `生图任务终止（状态：${status}）`).trim();
        const suffix = data?.refunded ? "（已自动原路退款/退回额度）" : "";
        throw new HandrawCloudError(`${reason}${suffix}`, {
          code: String(data?.error_code || status || "generation_failed"),
          payload: data,
        });
      }

      const remaining = (deadline - Date.now()) / 1000;
      if (remaining <= 0) {
        throw new HandrawCloudError(
          `生图任务等待超时（requestId=${requestId || taskId}），请稍后重试或到网站查看历史记录。`,
          { code: "task_poll_timeout", payload: data }
        );
      }
      await this._sleep(Math.min(pollSec, remaining));
    }
  }

  // ---- Generate ----

  async generate({
    prompt,
    style1 = null,
    style2 = null,
    layout = null,
    ratio = null,
    resolution = null,
    model = null,
    specId = null,
    refImages = null,
    outPath = null,
    clientRequestId = null,
    creationSource = DEFAULT_CREATION_SOURCE,
    specifications = null,
  } = {}) {
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) {
      throw new HandrawCloudError("prompt 不能为空", { code: "invalid_prompt" });
    }

    // Ensure authenticated before doing quote/model work.
    this.getToken({ required: true });

    const quoteRes = await this.quote({
      specId,
      model,
      resolution,
      ratio,
      count: 1,
      specifications,
    });

    if (quoteRes.affordable === false) {
      const reason = quoteRes.quota_limit_reason ? `（原因：${quoteRes.quota_limit_reason}）` : "";
      const costText = formatYuanFromCents(quoteRes.totalCents ?? 0);
      const balText = formatYuanFromCents(quoteRes.balanceCents ?? 0);
      throw new InsufficientCashError(
        `当前余额 ${balText} 不足本次报价 ${costText}${reason}。请先充值后再继续生图。`,
        {
          status: 402,
          code: quoteRes.quota_limit_reason === "quota_daily_limit_reached"
            ? "quota_daily_limit_reached"
            : "insufficient_cash",
          payload: quoteRes,
          walletUrl: DEFAULT_WALLET_URL,
          rechargeCommand: defaultRechargeCommand(10, "wechat"),
          balanceCents: quoteRes.balanceCents ?? 0,
          totalCents: quoteRes.totalCents ?? 0,
          quotaLimitReason: quoteRes.quota_limit_reason || null,
        }
      );
    }

    const quoteId = String(quoteRes.quoteId || "").trim();
    const spec = quoteRes.selectedSpec || quoteRes?.items?.[0]?.spec || {};
    const resolvedSpecId = String(specId || spec.id || "").trim();
    const resolvedResolution = String(spec.resolution || normalizeResolution(resolution, "1k")).trim();
    const preparedRefs = await this._prepareRefImages(refImages);
    const reqId = String(clientRequestId || `cli_${crypto.randomUUID()}`).trim();

    const body = {
      quoteId,
      quoteIndex: 0,
      prompt: cleanPrompt,
      style1: style1 ? String(style1).trim() : "",
      style2: style2 ? String(style2).trim() : "",
      layout: layout ? String(layout).trim() : "",
      resolution: resolvedResolution,
      specId: resolvedSpecId,
      clientRequestId: reqId,
      requestId: reqId,
      creationSource: creationSource || DEFAULT_CREATION_SOURCE,
    };
    if (ratio) body.ratio = String(ratio).trim();
    if (preparedRefs.length > 0) body.refImages = preparedRefs;

    let data;
    try {
      data = await this._requestJson("POST", "/api/studio/generate", {
        body,
        auth: true,
        timeoutMs: this.generateTimeoutMs,
      });
    } catch (err) {
      if (isRecoverableGenerateFailure(err)) {
        data = await this.pollStudioTask({
          requestId: reqId,
          originalError: err,
        });
      } else {
        throw err;
      }
    }

    const status = String(data?.status || "").toLowerCase();
    if (status === "running" || status === "queued") {
      data = await this.pollStudioTask({
        taskId: data.taskId || data.genId || null,
        requestId: data.requestId || reqId,
      });
    } else if (["refunded", "failed", "error", "cancelled"].includes(status)) {
      const reason = String(data?.error || `生图失败（状态：${status}）`).trim();
      throw new HandrawCloudError(reason, {
        code: String(data?.error_code || status || "generation_failed"),
        payload: data,
      });
    }

    const entries = extractImageEntries(data);
    if (entries.length === 0) {
      throw new HandrawCloudError(
        String(data?.error || "服务端返回成功但未包含图片数据"),
        { code: "empty_images", payload: data }
      );
    }

    const target = outPath ? String(outPath) : defaultOutputPath();
    const savedPaths = [];
    for (let i = 0; i < entries.length; i += 1) {
      const saved = await this._downloadImage(entries[i], target, i, entries.length);
      savedPaths.push(saved);
    }

    return {
      ok: true,
      genId: data.genId || data.id || "",
      taskId: data.taskId || "",
      requestId: data.requestId || reqId,
      specId: resolvedSpecId,
      model: spec.model || "",
      resolution: resolvedResolution,
      costType: data.costType || (quoteRes.freeCount > 0 ? "free" : "cash"),
      amountCents: data.amountCents ?? quoteRes.totalCents ?? 0,
      freeQuotaRemaining: data.freeQuotaRemaining ?? null,
      savedPaths,
      imageUrls: entries.map((e) => e.url).filter(Boolean),
    };
  }

  // ---- Batch Generate ----

  async batchGenerate(
    items,
    {
      outDir = null,
      workers = DEFAULT_BATCH_WORKERS,
      summaryPath = null,
      resume = false,
      creationSource = DEFAULT_CREATION_SOURCE,
    } = {}
  ) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new HandrawCloudError("batch manifest 必须是非空数组", { code: "invalid_manifest" });
    }

    // Validate auth once up-front.
    this.getToken({ required: true });

    // Fetch public models once to avoid N redundant GETs.
    let cachedSpecs = null;
    try {
      cachedSpecs = (await this.getPublicModels()).specifications;
    } catch {
      cachedSpecs = null;
    }

    const maxWorkers = Math.max(
      1,
      Math.min(Number(workers || DEFAULT_BATCH_WORKERS), MAX_BATCH_WORKERS)
    );
    const results = new Array(items.length);
    const stopState = {
      stopped: false,
      insufficientCash: false,
      authRequired: false,
      walletUrl: DEFAULT_WALLET_URL,
      rechargeCommand: defaultRechargeCommand(10, "wechat"),
      message: "",
    };

    let nextIndex = 0;

    const runOneWithRetry = async (index, item, targetOut) => {
      const deterministicReqId =
        item.clientRequestId ||
        item.requestId ||
        `cli_batch_${crypto.randomUUID()}`;

      for (let attempt = 0; attempt <= this.batchMaxRetries; attempt += 1) {
        if (stopState.stopped) {
          return {
            index,
            ok: false,
            status: "skipped",
            code: stopState.insufficientCash
              ? "stopped_on_insufficient_cash"
              : "stopped_on_auth_required",
            error: stopState.message || "已停止后续任务",
          };
        }

        try {
          const res = await this.generate({
            prompt: item.prompt,
            style1: item.style1 || item.styleCode || item.style_code || item.style || null,
            style2: item.style2 || null,
            layout: item.layout || item.layoutCode || item.layout_code || null,
            ratio: item.ratio || null,
            resolution: item.resolution || null,
            model: item.model || null,
            specId: item.specId || item.spec_id || item.spec || null,
            refImages: item.refImages || item.ref_images || item.refs || null,
            outPath: targetOut,
            clientRequestId: deterministicReqId,
            creationSource,
            specifications: cachedSpecs,
          });
          return {
            index,
            ok: true,
            status: "succeeded",
            genId: res.genId || "",
            requestId: res.requestId || deterministicReqId,
            amountCents: res.amountCents ?? 0,
            savedPaths: res.savedPaths,
            retries: attempt,
          };
        } catch (err) {
          if (isRetryable429Error(err) && attempt < this.batchMaxRetries && !stopState.stopped) {
            const backoffSec = this.batchRetryBaseSec * Math.pow(1.6, attempt);
            await this._sleep(backoffSec);
            continue;
          }
          if (err instanceof InsufficientCashError) {
            stopState.stopped = true;
            stopState.insufficientCash = true;
            stopState.walletUrl = err.walletUrl || DEFAULT_WALLET_URL;
            stopState.rechargeCommand = err.rechargeCommand || defaultRechargeCommand(10, "wechat");
            stopState.message = err.message;
            return {
              index,
              ok: false,
              status: "failed",
              code: err.code,
              error: err.message,
              walletUrl: stopState.walletUrl,
              rechargeCommand: stopState.rechargeCommand,
            };
          }
          if (err instanceof AuthRequiredError) {
            stopState.stopped = true;
            stopState.authRequired = true;
            stopState.message = err.message;
            return {
              index,
              ok: false,
              status: "failed",
              code: err.code,
              error: err.message,
            };
          }
          if (err instanceof HandrawCloudError) {
            return {
              index,
              ok: false,
              status: "failed",
              code: err.code,
              error: err.message,
              retries: attempt,
            };
          }
          return {
            index,
            ok: false,
            status: "failed",
            code: "internal_error",
            error: String(err?.message || err),
            retries: attempt,
          };
        }
      }
      return {
        index,
        ok: false,
        status: "failed",
        code: "max_retries_exceeded",
        error: "达到最大重试次数",
      };
    };

    const runWorker = async () => {
      while (true) {
        const index = nextIndex;
        if (index >= items.length) return;
        nextIndex += 1;

        if (stopState.stopped) {
          results[index] = {
            index,
            ok: false,
            status: "skipped",
            code: stopState.insufficientCash
              ? "stopped_on_insufficient_cash"
              : "stopped_on_auth_required",
            error: stopState.message || "已停止后续任务",
          };
          continue;
        }

        const item = items[index];
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          results[index] = {
            index,
            ok: false,
            status: "failed",
            code: "invalid_item",
            error: "清单项必须是对象",
          };
          continue;
        }

        const rawOut = item.outPath || item.out_path || item.out;
        const targetOut = rawOut ? String(rawOut) : defaultOutputPath(outDir, index);

        if (resume && rawOut && fs.existsSync(path.resolve(targetOut))) {
          const st = fs.statSync(path.resolve(targetOut));
          if (st.isFile() && st.size > 0) {
            results[index] = {
              index,
              ok: true,
              status: "resumed",
              savedPaths: [path.resolve(targetOut)],
            };
            continue;
          }
        }

        results[index] = await runOneWithRetry(index, item, targetOut);
      }
    };

    const workerCount = Math.min(maxWorkers, items.length);
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    const succeeded = results.filter((r) => r.status === "succeeded" || r.status === "resumed").length;
    const failed = results.filter((r) => r.status === "failed").length;
    const skipped = results.filter((r) => r.status === "skipped").length;
    const savedPaths = results.flatMap((r) => r.savedPaths || []);
    const remainingItems = items.filter((_, idx) => !results[idx]?.ok);

    const summary = {
      ok:
        failed === 0 &&
        skipped === 0 &&
        !stopState.insufficientCash &&
        !stopState.authRequired,
      total: items.length,
      succeeded,
      failed,
      skipped,
      stoppedOnInsufficientCash: stopState.insufficientCash,
      stoppedOnAuthRequired: stopState.authRequired,
      savedPaths,
      items: results,
      remainingItems,
    };

    if (stopState.insufficientCash) {
      summary.code = "insufficient_cash";
      summary.error = stopState.message;
      summary.walletUrl = stopState.walletUrl;
      summary.rechargeCommand = stopState.rechargeCommand;
    } else if (stopState.authRequired) {
      summary.code = "login_required";
      summary.error = stopState.message;
    }

    if (summaryPath) {
      summary.summaryPath = writeJsonAtomic(summaryPath, summary);
    }

    return summary;
  }

  // ---- Terminal PAYG Recharge (/api/wallet/desktop) ----

  async getRechargeOptions() {
    const data = await this._requestJson("POST", "/api/wallet/desktop", {
      body: { action: "options" },
      auth: true,
      timeoutMs: 30_000,
    });
    return {
      ok: true,
      userId: data.userId,
      username: data.username || "",
      methods: Array.isArray(data.methods) ? data.methods : [],
    };
  }

  async checkRechargeStatus(orderId) {
    const cleanId = String(orderId || "").trim();
    if (!cleanId) {
      throw new HandrawCloudError("缺少 orderId", { code: "missing_order_id" });
    }
    const data = await this._requestJson("POST", "/api/wallet/desktop", {
      body: { action: "status", orderId: cleanId },
      auth: true,
      timeoutMs: 30_000,
    });
    return {
      ok: true,
      orderId: cleanId,
      status: String(data.status || "pending").toLowerCase(),
    };
  }

  async recharge({
    amountYuan = 10,
    method = "wechat",
    purpose = "cash",
    qrOutPath = null,
    openQr = true,
    wait = true,
    timeoutSeconds = 300,
    onOrderCreated = null,
  } = {}) {
    const amount = Number(amountYuan);
    if (!Number.isFinite(amount) || amount < 1 || amount > 10000) {
      throw new HandrawCloudError("充值金额必须是 1 到 10000 之间的数字（单位：元）", {
        code: "invalid_amount",
      });
    }
    const cleanMethod = String(method || "wechat").trim().toLowerCase();
    if (!["wechat", "alipay"].includes(cleanMethod)) {
      throw new HandrawCloudError("支付方式仅支持 wechat 或 alipay", {
        code: "invalid_payment_method",
      });
    }

    const options = await this.getRechargeOptions();
    if (options.userId === undefined || options.userId === null) {
      throw new HandrawCloudError("服务端未返回有效 userId，无法创建充值订单", {
        code: "invalid_wallet_options",
        payload: options,
      });
    }

    const created = await this._requestJson("POST", "/api/wallet/desktop", {
      body: {
        action: "create",
        userId: options.userId,
        purpose: purpose || "cash",
        paymentMethod: cleanMethod,
        amountYuan: amount,
      },
      auth: true,
      timeoutMs: 30_000,
    });

    const orderId = String(created.orderId || "").trim();
    const amountCents = Number(created.amountCents ?? Math.round(amount * 100));
    const qrImageUrl = String(created.qrImageUrl || "").trim();
    if (!orderId) {
      throw new HandrawCloudError("服务端未返回 orderId", {
        code: "invalid_order_response",
        payload: created,
      });
    }

    let qrPath = null;
    if (qrImageUrl) {
      const targetQr = qrOutPath
        ? String(qrOutPath)
        : path.join("./handraw_out", `recharge_${orderId}.png`);
      if (qrImageUrl.startsWith("data:")) {
        const decoded = decodeDataUrl(qrImageUrl);
        if (decoded) {
          qrPath = writeBytesAtomic(targetQr, decoded.buffer);
        }
      } else if (/^https?:\/\//i.test(qrImageUrl)) {
        const resp = await this._fetchWithTimeout(qrImageUrl, { method: "GET" }, 30_000);
        if (resp.ok) {
          qrPath = writeBytesAtomic(targetQr, Buffer.from(await resp.arrayBuffer()));
        }
      }
    }

    const orderInfo = {
      ok: true,
      orderId,
      userId: options.userId,
      username: options.username,
      paymentMethod: cleanMethod,
      amountYuan: amount,
      amountCents,
      qrPath,
      qrImageUrl: qrImageUrl.startsWith("data:") ? "[data-uri-saved]" : qrImageUrl,
      status: "pending",
      walletUrl: DEFAULT_WALLET_URL,
    };

    if (typeof onOrderCreated === "function") {
      onOrderCreated(orderInfo);
    }

    if (openQr) {
      if (qrPath) {
        openExternalTarget(qrPath);
      } else if (/^https?:\/\//i.test(qrImageUrl)) {
        openExternalTarget(qrImageUrl);
      }
    }

    if (!wait) {
      return orderInfo;
    }

    const deadline = Date.now() + Number(timeoutSeconds || 300) * 1000;
    const pollSec = Math.max(0.05, this.rechargePollIntervalMs / 1000);

    while (true) {
      const remaining = (deadline - Date.now()) / 1000;
      if (remaining <= 0) {
        return {
          ...orderInfo,
          ok: false,
          status: "timeout",
          code: "recharge_poll_timeout",
        };
      }
      await this._sleep(Math.min(pollSec, remaining));
      const check = await this.checkRechargeStatus(orderId);
      if (check.status === "paid") {
        return {
          ...orderInfo,
          ok: true,
          status: "paid",
        };
      }
      if (check.status === "expired" || check.status === "refunded") {
        return {
          ...orderInfo,
          ok: false,
          status: check.status,
          code: `order_${check.status}`,
        };
      }
    }
  }
}

// ---- Human-Readable Formatters ----

export function formatStatusText(status) {
  const lines = [];
  const who = status?.user?.displayName || status?.user?.username || "Handraw 用户";
  const username = status?.user?.username ? ` (@${status.user.username})` : "";
  lines.push(`账号：${who}${username}`);
  lines.push(
    `现金余额：${formatYuanFromCents(status?.balanceCents ?? 0)}` +
      (status?.heldCents ? `（冻结中 ${formatYuanFromCents(status.heldCents)}）` : "")
  );
  lines.push(`社区积分：${Number(status?.points ?? 0)} 分`);

  const quotas = Array.isArray(status?.freeQuota) ? status.freeQuota : [];
  if (quotas.length > 0) {
    const parts = quotas.map((q) => {
      const res = String(q.resolution || "").toUpperCase();
      const rem = q.usableRemaining ?? q.remaining ?? 0;
      return `${res} 剩余 ${rem} 张`;
    });
    lines.push(`免费生图额度：${parts.join(" | ")}`);
  } else {
    lines.push("免费生图额度：0 张");
  }

  lines.push(`充值入口（网页）：${status?.walletUrl || DEFAULT_WALLET_URL}`);
  lines.push(`终端一键充值：${status?.rechargeCommand || defaultRechargeCommand(10, "wechat")}`);
  return lines.join("\n");
}

export function formatModelsText(modelsData) {
  const specs = Array.isArray(modelsData?.specifications) ? modelsData.specifications : [];
  if (specs.length === 0) {
    return "当前无可用已验证生图规格。";
  }
  const lines = ["可用生图规格（已验证）："];
  for (const s of specs) {
    const res = String(s.resolution || "").toUpperCase().padEnd(2, " ");
    const price = formatYuanFromCents(s.priceCents ?? 0);
    const freeTag = s.freeQuotaEligible ? " [支持免费额度]" : "";
    const ratios =
      s.sizes && typeof s.sizes === "object" ? Object.keys(s.sizes).join(",") : "任意";
    lines.push(`  - ${s.id} | ${s.model} | ${res} | ${price}/张${freeTag} | 比例: ${ratios}`);
  }
  return lines.join("\n");
}

export function formatQuoteText(quoteRes) {
  const spec = quoteRes?.selectedSpec || quoteRes?.items?.[0]?.spec || {};
  const lines = [
    `报价单号：${quoteRes.quoteId || "-"}`,
    `选用规格：${spec.id || "-"} (${spec.model || "-"} / ${String(spec.resolution || "").toUpperCase()})`,
    `数量：${quoteRes.count ?? 1} 张（免费额度抵扣 ${quoteRes.freeCount ?? 0} 张）`,
    `应付金额：${formatYuanFromCents(quoteRes.totalCents ?? 0)}`,
    `当前余额：${formatYuanFromCents(quoteRes.balanceCents ?? 0)}`,
    `是否可直接生成：${quoteRes.affordable ? "是" : "否（余额或额度不足）"}`,
  ];
  if (quoteRes.quota_limit_reason) {
    lines.push(`限额说明：${quoteRes.quota_limit_reason}`);
  }
  if (!quoteRes.affordable) {
    lines.push(`充值入口：${quoteRes.walletUrl || DEFAULT_WALLET_URL}`);
    lines.push(`终端充值：${quoteRes.rechargeCommand || defaultRechargeCommand(10, "wechat")}`);
  }
  return lines.join("\n");
}

// ---- CLI Argument Parser ----

function parseCliArgs(argv) {
  const opts = {
    command: "",
    baseUrl: null,
    authFile: null,
    asJson: false,
    noOpen: false,
    clientName: DEFAULT_CLIENT_NAME,
    timeout: 600,
    startOnly: false,
    pollCode: "",
    waitSeconds: null,
    prompt: "",
    style1: null,
    style2: null,
    layout: null,
    ratio: null,
    resolution: null,
    model: null,
    specId: null,
    count: 1,
    refImages: [],
    outPath: null,
    requestId: null,
    manifest: "",
    outDir: null,
    summaryOut: null,
    resume: false,
    workers: DEFAULT_BATCH_WORKERS,
    amountYuan: 10,
    method: "wechat",
    qrOut: null,
    wait: true,
    orderStatusId: "",
    showOptions: false,
    help: false,
  };

  const nextVal = (i, flag) => {
    if (i + 1 >= argv.length) {
      throw new HandrawCloudError(`缺少参数值：${flag}`, { code: "invalid_args" });
    }
    return argv[i + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.asJson = true;
    } else if (arg === "--no-open") {
      opts.noOpen = true;
    } else if (arg === "--start") {
      opts.startOnly = true;
    } else if (arg === "--poll") {
      opts.pollCode = nextVal(i, arg);
      i += 1;
    } else if (arg === "--wait") {
      // Supports both boolean `--wait` (for recharge) and `--wait <sec>` (for login --poll).
      const peek = argv[i + 1];
      if (peek !== undefined && /^\d+(\.\d+)?$/.test(peek)) {
        opts.waitSeconds = Number(peek);
        opts.wait = true;
        i += 1;
      } else {
        opts.wait = true;
      }
    } else if (arg === "--no-wait") {
      opts.wait = false;
    } else if (arg === "--options") {
      opts.showOptions = true;
    } else if (arg === "--status") {
      opts.orderStatusId = nextVal(i, arg);
      i += 1;
    } else if (arg === "--resume") {
      opts.resume = true;
    } else if (arg === "--base-url") {
      opts.baseUrl = nextVal(i, arg);
      i += 1;
    } else if (arg === "--auth-file") {
      opts.authFile = nextVal(i, arg);
      i += 1;
    } else if (arg === "--client-name") {
      opts.clientName = nextVal(i, arg);
      i += 1;
    } else if (arg === "--timeout") {
      opts.timeout = Number(nextVal(i, arg));
      i += 1;
    } else if (arg === "--prompt") {
      opts.prompt = nextVal(i, arg);
      i += 1;
    } else if (arg === "--style" || arg === "--style1") {
      opts.style1 = nextVal(i, arg);
      i += 1;
    } else if (arg === "--style2") {
      opts.style2 = nextVal(i, arg);
      i += 1;
    } else if (arg === "--layout") {
      opts.layout = nextVal(i, arg);
      i += 1;
    } else if (arg === "--ratio") {
      opts.ratio = nextVal(i, arg);
      i += 1;
    } else if (arg === "--resolution") {
      opts.resolution = nextVal(i, arg);
      i += 1;
    } else if (arg === "--model") {
      opts.model = nextVal(i, arg);
      i += 1;
    } else if (arg === "--spec") {
      opts.specId = nextVal(i, arg);
      i += 1;
    } else if (arg === "--count") {
      opts.count = Number(nextVal(i, arg));
      i += 1;
    } else if (arg === "--ref") {
      opts.refImages.push(nextVal(i, arg));
      i += 1;
    } else if (arg === "--out") {
      opts.outPath = nextVal(i, arg);
      i += 1;
    } else if (arg === "--request-id") {
      opts.requestId = nextVal(i, arg);
      i += 1;
    } else if (arg === "--manifest") {
      opts.manifest = nextVal(i, arg);
      i += 1;
    } else if (arg === "--out-dir") {
      opts.outDir = nextVal(i, arg);
      i += 1;
    } else if (arg === "--summary-out") {
      opts.summaryOut = nextVal(i, arg);
      i += 1;
    } else if (arg === "--workers") {
      opts.workers = Number(nextVal(i, arg));
      i += 1;
    } else if (arg === "--amount") {
      opts.amountYuan = Number(nextVal(i, arg));
      i += 1;
    } else if (arg === "--method") {
      opts.method = nextVal(i, arg);
      i += 1;
    } else if (arg === "--qr-out") {
      opts.qrOut = nextVal(i, arg);
      i += 1;
    } else if (!arg.startsWith("-") && !opts.command) {
      opts.command = arg;
    } else {
      throw new HandrawCloudError(`未知参数：${arg}`, { code: "invalid_args" });
    }
  }
  return opts;
}

const HELP_TEXT = `Handraw Cloud PAYG Zero-Dependency Node.js CLI

Usage:
  node handraw_cloud.mjs [--base-url URL] [--auth-file PATH] [--json] <command> [options]

Commands:
  login     [--start] [--poll DEVICE_CODE [--wait SEC]] [--no-open] [--client-name NAME] [--timeout 600]
  status
  models
  quote     [--spec ID] [--model NAME] [--resolution 1k|2k|4k] [--ratio RATIO] [--count 1]
  generate  --prompt TEXT [--style CODE] [--style2 CODE] [--layout CODE] [--ratio RATIO]
            [--resolution 1k|2k|4k] [--model NAME] [--spec ID] [--ref PATH_OR_URL]...
            [--out PATH] [--request-id ID]
  batch     --manifest FILE [--out-dir DIR] [--summary-out FILE] [--workers 1] [--resume]
  recharge  [--amount 10] [--method wechat|alipay] [--qr-out PATH] [--no-open] [--wait|--no-wait]
            [--timeout 300] [--options] [--status ORDER_ID]

Exit Codes:
  0  Success
  1  General / network / generation error
  2  Insufficient balance or free quota exhausted (recharge required)
  3  Login required / invalid token
`;

export async function runCli(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`[错误] ${err.message}\n`);
    return EXIT_ERROR;
  }

  if (opts.help || !opts.command) {
    process.stdout.write(HELP_TEXT);
    return opts.help ? EXIT_OK : EXIT_ERROR;
  }

  const client = new HandrawCloudClient({
    baseUrl: opts.baseUrl,
    authPath: opts.authFile,
  });

  try {
    if (opts.command === "login") {
      if (opts.pollCode) {
        const res = await client.pollDeviceLogin(opts.pollCode, {
          maxWaitSeconds: opts.waitSeconds || 0,
        });
        if (opts.asJson) {
          process.stdout.write(JSON.stringify(res, null, 2) + "\n");
        } else if (res.status === "approved") {
          const who = res.user?.displayName || res.user?.username || "Handraw 用户";
          process.stdout.write(`登录成功：${who}\n`);
          process.stdout.write(`凭据已保存至：${res.savedTo}\n`);
        } else {
          process.stdout.write(`授权状态：${res.status}（${res.code || "等待扫码确认"}）\n`);
        }
        return EXIT_OK;
      }

      if (opts.startOnly) {
        const started = await client.startDeviceLogin({ clientName: opts.clientName });
        if (!opts.noOpen) {
          openExternalTarget(started.verification_uri_complete);
        }
        if (opts.asJson) {
          process.stdout.write(JSON.stringify(started, null, 2) + "\n");
        } else {
          process.stdout.write(`请打开链接完成微信扫码授权：${started.verification_uri_complete}\n`);
          if (started.userCode) {
            process.stdout.write(`设备验证码：${started.userCode}\n`);
          }
          process.stdout.write(`deviceCode：${started.deviceCode}\n`);
          process.stdout.write(
            `扫码确认后请执行：node "${SCRIPT_FILE}" login --poll ${started.deviceCode}\n`
          );
        }
        return EXIT_OK;
      }

      const result = await client.login({
        openBrowser: !opts.noOpen,
        clientName: opts.clientName,
        maxWaitSeconds: opts.timeout,
        onStart: (info) => {
          if (!opts.asJson) {
            process.stdout.write(
              `请在浏览器打开链接完成微信扫码授权：${info.verification_uri_complete}\n`
            );
            if (info.userCode) {
              process.stdout.write(`设备验证码：${info.userCode}\n`);
            }
            process.stdout.write("等待授权确认中...\n");
          }
        },
      });
      if (opts.asJson) {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        const who = result.user?.displayName || result.user?.username || "Handraw 用户";
        process.stdout.write(`登录成功：${who}\n`);
        process.stdout.write(`凭据已安全保存至：${result.savedTo}\n`);
      }
      return EXIT_OK;
    }

    if (opts.command === "status") {
      const result = await client.getStatus();
      if (opts.asJson) {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        process.stdout.write(formatStatusText(result) + "\n");
      }
      return EXIT_OK;
    }

    if (opts.command === "models") {
      const result = await client.getPublicModels();
      if (opts.asJson) {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        process.stdout.write(formatModelsText(result) + "\n");
      }
      return EXIT_OK;
    }

    if (opts.command === "quote") {
      const result = await client.quote({
        specId: opts.specId,
        model: opts.model,
        resolution: opts.resolution,
        ratio: opts.ratio,
        count: opts.count,
      });
      if (opts.asJson) {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        process.stdout.write(formatQuoteText(result) + "\n");
      }
      return result.affordable === false ? EXIT_INSUFFICIENT_CASH : EXIT_OK;
    }

    if (opts.command === "generate") {
      const result = await client.generate({
        prompt: opts.prompt,
        style1: opts.style1,
        style2: opts.style2,
        layout: opts.layout,
        ratio: opts.ratio,
        resolution: opts.resolution,
        model: opts.model,
        specId: opts.specId,
        refImages: opts.refImages.length > 0 ? opts.refImages : null,
        outPath: opts.outPath,
        clientRequestId: opts.requestId,
      });
      if (opts.asJson) {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        process.stdout.write(
          `出图成功（${result.model || result.specId} / ${String(result.resolution || "").toUpperCase()}，消耗 ${formatYuanFromCents(result.amountCents ?? 0)}）！已保存至：\n`
        );
        for (const saved of result.savedPaths) {
          process.stdout.write(`  - ${saved}\n`);
        }
      }
      return EXIT_OK;
    }

    if (opts.command === "batch") {
      if (!opts.manifest) {
        throw new HandrawCloudError("请通过 --manifest 指定清单 JSON 文件路径", {
          code: "invalid_args",
        });
      }
      const manifestPath = path.resolve(opts.manifest);
      if (!fs.existsSync(manifestPath)) {
        throw new HandrawCloudError(`找不到清单文件：${manifestPath}`, {
          code: "manifest_not_found",
        });
      }
      const parsedManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const rawItems = Array.isArray(parsedManifest)
        ? parsedManifest
        : Array.isArray(parsedManifest?.items)
          ? parsedManifest.items
          : null;
      if (!rawItems) {
        throw new HandrawCloudError("清单 JSON 必须是数组或包含 items 数组的对象", {
          code: "invalid_manifest",
        });
      }

      const defaultSummaryPath = opts.summaryOut
        ? path.resolve(opts.summaryOut)
        : opts.outDir
          ? path.join(path.resolve(opts.outDir), "batch_summary.json")
          : path.join(
              path.dirname(manifestPath),
              `${path.parse(manifestPath).name}.summary.json`
            );

      const summary = await client.batchGenerate(rawItems, {
        outDir: opts.outDir,
        workers: opts.workers,
        summaryPath: defaultSummaryPath,
        resume: opts.resume,
      });
      process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
      if (summary.stoppedOnInsufficientCash) {
        process.stderr.write(
          `\n[余额不足] ${summary.error || "余额不足，已暂停剩余批量任务。"}\n` +
            `终端一键充值：${summary.rechargeCommand || defaultRechargeCommand(10, "wechat")}\n` +
            `网页充值入口：${summary.walletUrl || DEFAULT_WALLET_URL}\n` +
            `进度已保存至：${summary.summaryPath || defaultSummaryPath}\n`
        );
        return EXIT_INSUFFICIENT_CASH;
      }
      if (summary.stoppedOnAuthRequired) {
        process.stderr.write(`\n[需要登录] ${summary.error || "登录态已失效，请重新扫码登录。"}\n`);
        return EXIT_AUTH_REQUIRED;
      }
      return summary.ok ? EXIT_OK : EXIT_ERROR;
    }

    if (opts.command === "recharge") {
      if (opts.showOptions) {
        const res = await client.getRechargeOptions();
        if (opts.asJson) {
          process.stdout.write(JSON.stringify(res, null, 2) + "\n");
        } else {
          const methods = res.methods.map((m) => `${m.id}(${m.label})`).join(", ");
          process.stdout.write(`账号：${res.username} (userId=${res.userId})\n`);
          process.stdout.write(`支持支付方式：${methods || "wechat, alipay"}\n`);
        }
        return EXIT_OK;
      }

      if (opts.orderStatusId) {
        const res = await client.checkRechargeStatus(opts.orderStatusId);
        if (opts.asJson) {
          process.stdout.write(JSON.stringify(res, null, 2) + "\n");
        } else {
          process.stdout.write(`订单 ${res.orderId} 当前状态：${res.status}\n`);
        }
        return EXIT_OK;
      }

      const res = await client.recharge({
        amountYuan: opts.amountYuan,
        method: opts.method,
        qrOutPath: opts.qrOut,
        openQr: !opts.noOpen,
        wait: opts.wait,
        timeoutSeconds: opts.timeout === 600 ? 300 : opts.timeout,
        onOrderCreated: (info) => {
          if (!opts.asJson) {
            const label = info.paymentMethod === "alipay" ? "支付宝" : "微信支付";
            process.stdout.write(
              `已创建 ${label} 充值订单 ${info.orderId}（金额 ${formatYuanFromCents(info.amountCents)}）\n`
            );
            if (info.qrPath) {
              process.stdout.write(`收款二维码已保存至：${info.qrPath}\n`);
            }
            if (opts.wait) {
              process.stdout.write("请扫码支付，等待付款确认中...\n");
            }
          }
        },
      });
      if (opts.asJson) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      } else if (res.status === "paid") {
        process.stdout.write(`充值成功！订单 ${res.orderId} 已到账。\n`);
      } else if (!opts.wait) {
        process.stdout.write(
          `查询支付状态请执行：node "${SCRIPT_FILE}" recharge --status ${res.orderId}\n`
        );
      } else {
        process.stderr.write(`订单 ${res.orderId} 未完成支付（状态：${res.status}）。\n`);
      }
      return res.ok ? EXIT_OK : EXIT_ERROR;
    }

    throw new HandrawCloudError(`未知子命令：${opts.command}`, { code: "unknown_command" });
  } catch (err) {
    if (err instanceof InsufficientCashError) {
      const payload = err.toJSON();
      process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
      if (!opts.asJson) {
        process.stderr.write(`[余额不足] ${err.message}\n`);
        process.stderr.write(`终端一键充值：${err.rechargeCommand}\n`);
        process.stderr.write(`网页充值入口：${err.walletUrl}\n`);
      }
      return EXIT_INSUFFICIENT_CASH;
    }
    if (err instanceof AuthRequiredError) {
      if (opts.asJson) {
        process.stdout.write(JSON.stringify(err.toJSON(), null, 2) + "\n");
      } else {
        process.stderr.write(`[需要登录] ${err.message}\n`);
      }
      return EXIT_AUTH_REQUIRED;
    }
    const errObj =
      err instanceof HandrawCloudError
        ? err.toJSON()
        : { ok: false, code: "cli_error", error: String(err?.message || err) };
    if (opts.asJson) {
      process.stdout.write(JSON.stringify(errObj, null, 2) + "\n");
    } else {
      process.stderr.write(`[错误] ${errObj.error}\n`);
    }
    return EXIT_ERROR;
  }
}

function isDirectEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(metaUrl);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(selfPath);
  }
}

if (isDirectEntrypoint(import.meta.url)) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}
