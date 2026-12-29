#!/usr/bin/env node
/**
 * Comprehensive unit and CLI subprocess tests for handraw_cloud.mjs (PAYG Zero-Dep CLI).
 * Uses Node.js built-in node:test and node:http only (zero external dependencies).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_WALLET_URL,
  DEVICE_POLL_JITTER_MS,
  EXIT_AUTH_REQUIRED,
  EXIT_INSUFFICIENT_CASH,
  EXIT_OK,
  HandrawCloudClient,
  InsufficientCashError,
  resolveAuthToken,
  saveAuthToken,
  selectImageSpec,
} from "./handraw_cloud.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_SCRIPT = path.join(SCRIPT_DIR, "handraw_cloud.mjs");

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString("base64")}`;
const DEMO_TOKEN = "hwt_payg_demo_token_ok";

const MOCK_SPECS = [
  {
    id: "spec-gpt-2-5-1k",
    name: "gpt-image-2.5",
    model: "gpt-image-2.5",
    resolution: "1k",
    sizes: { "1:1": "1024x1024" },
    priceCents: 3,
    verified: true,
    enabled: true,
    freeQuotaEligible: true,
  },
  {
    id: "spec-gpt-2-6-1k",
    name: "gpt-image-2.6",
    model: "gpt-image-2.6",
    resolution: "1k",
    sizes: {
      "1:1": "1024x1024",
      "3:4": "1152x1536",
      "16:9": "1536x864",
    },
    priceCents: 3,
    verified: true,
    enabled: true,
    freeQuotaEligible: true,
  },
  {
    id: "spec-gpt-2-6-2k",
    name: "gpt-image-2.6 2K",
    model: "gpt-image-2.6",
    resolution: "2k",
    sizes: {
      "1:1": "2048x2048",
      "3:4": "1536x2048",
    },
    priceCents: 4,
    verified: true,
    enabled: true,
    freeQuotaEligible: true,
  },
  {
    id: "spec-sunburst-4k",
    name: "gpt-image-2.6-sunburst 4K",
    model: "gpt-image-2.6-sunburst",
    resolution: "4k",
    sizes: {
      "1:1": "4096x4096",
      "3:4": "3072x4096",
    },
    priceCents: 38,
    verified: true,
    enabled: true,
    freeQuotaEligible: false,
  },
  {
    id: "spec-disabled-1k",
    name: "disabled-model",
    model: "disabled-model",
    resolution: "1k",
    sizes: { "1:1": "1024x1024" },
    priceCents: 1,
    verified: true,
    enabled: false,
    freeQuotaEligible: true,
  },
];

function runSubprocess(args, { env = process.env, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const outChunks = [];
    const errChunks = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (c) => outChunks.push(c));
    child.stderr.on("data", (c) => errChunks.push(c));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString("utf8");
      const stderr = Buffer.concat(errChunks).toString("utf8");
      if (timedOut) {
        return reject(new Error(`Subprocess timed out after ${timeoutMs}ms: ${stderr}`));
      }
      resolve({ status, stdout, stderr });
    });
  });
}

function createMockState() {
  return {
    devicePollCount: 0,
    quoteCalls: 0,
    generateCalls: 0,
    taskPollCounts: {},
    rechargeStatusPollCount: 0,
    quoteAffordable: true,
    quoteTotalCents: 0,
    quoteFreeCount: 1,
    balanceCents: 1580,
    failGenerate402After: null,
    failGenerate401After: null,
    forceGenerate409Insufficient: false,
    return429Times: 0,
    returnRunningOnce: false,
    return502Once: false,
    simulateTimeoutOnce: false,
    rechargeFinalStatus: "paid",
    lastRequests: [],
  };
}

function readReqBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve({});
      }
    });
  });
}

function sendJson(res, statusCode, payload) {
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": raw.length,
  });
  res.end(raw);
}

function startMockServer(state) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const parsedUrl = new URL(req.url, "http://127.0.0.1");
      const pathname = parsedUrl.pathname;
      const auth = req.headers.authorization || "";
      const body = req.method === "POST" ? await readReqBody(req) : null;
      state.lastRequests.push({
        method: req.method,
        path: pathname,
        query: Object.fromEntries(parsedUrl.searchParams.entries()),
        auth,
        body,
      });

      // 1. Device Auth
      if (req.method === "POST" && pathname === "/api/auth/device") {
        return sendJson(res, 200, {
          ok: true,
          deviceCode: "dev_code_999",
          userCode: "ABCD-EFGH",
          verificationUrl: "/?view=device&code=ABCD-EFGH",
          expiresIn: 600,
          interval: 1,
        });
      }

      if (req.method === "POST" && pathname === "/api/auth/device/token") {
        if (body?.deviceCode !== "dev_code_999") {
          return sendJson(res, 400, { ok: false, code: "invalid_grant", error: "invalid_grant" });
        }
        state.devicePollCount += 1;
        if (state.devicePollCount === 1) {
          return sendJson(res, 400, {
            ok: false,
            code: "authorization_pending",
            error: "authorization_pending",
          });
        }
        if (state.devicePollCount === 2) {
          return sendJson(res, 400, { ok: false, code: "slow_down", error: "slow_down" });
        }
        return sendJson(res, 200, {
          ok: true,
          token: DEMO_TOKEN,
          scopes: ["library", "publish", "studio"],
          user: { username: "creator01", displayName: "创作者一号" },
        });
      }

      // 2. Public Models (no auth required)
      if (req.method === "GET" && pathname === "/api/economy/public-models") {
        return sendJson(res, 200, {
          ok: true,
          specifications: MOCK_SPECS,
          policies: [{ resolution: "1k", freeUnits: 10 }],
        });
      }

      // 3. Auth Me & Economy
      if (req.method === "GET" && pathname === "/api/auth/me") {
        if (auth !== `Bearer ${DEMO_TOKEN}`) {
          return sendJson(res, 401, { ok: false, code: "login_required", error: "请先登录" });
        }
        return sendJson(res, 200, {
          ok: true,
          username: "creator01",
          displayName: "创作者一号",
          authKind: "token",
          scopes: ["library", "publish", "studio"],
          balance: state.balanceCents / 100,
          currency: "CNY",
          cash: { balanceCents: state.balanceCents, heldCents: 0 },
          points: 260,
        });
      }

      if (req.method === "GET" && pathname === "/api/economy") {
        if (auth !== `Bearer ${DEMO_TOKEN}`) {
          return sendJson(res, 401, { ok: false, code: "login_required", error: "请先登录" });
        }
        return sendJson(res, 200, {
          ok: true,
          cash: { balanceCents: state.balanceCents, heldCents: 0 },
          points: 260,
          freeQuota: [
            { resolution: "1k", remaining: 8, usableRemaining: 8 },
            { resolution: "2k", remaining: 2, usableRemaining: 2 },
            { resolution: "4k", remaining: 0, usableRemaining: 0 },
          ],
        });
      }

      // 4. Studio Quote
      if (req.method === "POST" && pathname === "/api/studio/quote") {
        if (auth !== `Bearer ${DEMO_TOKEN}`) {
          return sendJson(res, 401, { ok: false, code: "login_required", error: "请先登录" });
        }
        state.quoteCalls += 1;
        const count = Array.isArray(body?.items) ? body.items.length : 1;
        return sendJson(res, 200, {
          ok: true,
          quoteId: `quote_${state.quoteCalls}`,
          expiresAt: "2027-01-01T00:00:00Z",
          items: (body?.items || []).map((it) => ({
            spec: MOCK_SPECS.find((s) => s.id === it.specId) || MOCK_SPECS[1],
            free: state.quoteFreeCount > 0,
            amountCents: state.quoteTotalCents,
          })),
          count,
          freeCount: state.quoteFreeCount,
          totalCents: state.quoteTotalCents,
          balanceCents: state.balanceCents,
          affordable: state.quoteAffordable,
          currency: "CNY",
          quota_limit_reason: state.quoteAffordable ? null : "insufficient_cash",
        });
      }

      // 5. Studio Generate
      if (req.method === "POST" && pathname === "/api/studio/generate") {
        if (auth !== `Bearer ${DEMO_TOKEN}`) {
          return sendJson(res, 401, { ok: false, code: "login_required", error: "请先登录" });
        }
        if (state.return429Times > 0) {
          state.return429Times -= 1;
          return sendJson(res, 429, {
            ok: false,
            code: "generation_in_progress",
            error: "已有任务正在生成中，请稍后重试",
          });
        }
        state.generateCalls += 1;
        const callNo = state.generateCalls;

        if (state.failGenerate401After !== null && callNo > state.failGenerate401After) {
          return sendJson(res, 401, {
            ok: false,
            code: "login_required",
            error: "令牌已失效",
          });
        }
        if (
          state.forceGenerate409Insufficient ||
          (state.failGenerate402After !== null && callNo > state.failGenerate402After)
        ) {
          return sendJson(res, 409, {
            ok: false,
            code: "insufficient_cash",
            error: "现金余额不足，请充值后重试",
            balanceCents: 0,
            totalCents: 3,
          });
        }
        if (state.return502Once) {
          state.return502Once = false;
          res.writeHead(502, { "Content-Type": "text/html" });
          return res.end("<html>Bad Gateway</html>");
        }
        if (state.simulateTimeoutOnce) {
          state.simulateTimeoutOnce = false;
          // Hold response longer than test client timeout to trigger AbortError + task recovery.
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(504);
              res.end("timeout");
            }
          }, 500);
          return;
        }
        if (state.returnRunningOnce) {
          state.returnRunningOnce = false;
          return sendJson(res, 200, {
            ok: true,
            status: "running",
            genId: `gen_async_${callNo}`,
            taskId: `task_async_${callNo}`,
            requestId: body?.requestId || body?.clientRequestId,
            images: [],
          });
        }

        return sendJson(res, 200, {
          ok: true,
          status: "success",
          genId: `gen_${callNo}`,
          taskId: `task_${callNo}`,
          requestId: body?.requestId || body?.clientRequestId,
          images: [`/generated/out_${callNo}.png`],
          costType: state.quoteFreeCount > 0 ? "free" : "cash",
          amountCents: state.quoteTotalCents,
          freeQuotaRemaining: 7,
        });
      }

      // 6. Studio Tasks Recovery Poll
      if (req.method === "GET" && pathname === "/api/studio/tasks") {
        if (auth !== `Bearer ${DEMO_TOKEN}`) {
          return sendJson(res, 401, { ok: false, code: "login_required", error: "请先登录" });
        }
        const key = parsedUrl.searchParams.get("requestId") || parsedUrl.searchParams.get("id") || "default";
        state.taskPollCounts[key] = (state.taskPollCounts[key] || 0) + 1;
        if (state.taskPollCounts[key] === 1) {
          return sendJson(res, 200, {
            status: "running",
            genId: "gen_recovered",
            taskId: "task_recovered",
            requestId: key,
            images: [],
          });
        }
        return sendJson(res, 200, {
          status: "success",
          genId: "gen_recovered",
          taskId: "task_recovered",
          requestId: key,
          images: ["/generated/recovered.png"],
          refunded: false,
        });
      }

      // 7. Same-origin generated image download (requires Bearer token)
      if (req.method === "GET" && pathname.startsWith("/generated/")) {
        if (auth !== `Bearer ${DEMO_TOKEN}`) {
          return sendJson(res, 401, { ok: false, code: "login_required", error: "missing auth" });
        }
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": TINY_PNG.length,
        });
        return res.end(TINY_PNG);
      }

      // 8. Terminal PAYG Recharge (/api/wallet/desktop)
      if (req.method === "POST" && pathname === "/api/wallet/desktop") {
        if (auth !== `Bearer ${DEMO_TOKEN}`) {
          return sendJson(res, 401, { ok: false, code: "login_required", error: "请先登录" });
        }
        if (body?.action === "options") {
          return sendJson(res, 200, {
            ok: true,
            userId: 42,
            username: "creator01",
            methods: [
              { id: "alipay", label: "支付宝" },
              { id: "wechat", label: "微信支付" },
            ],
          });
        }
        if (body?.action === "create") {
          if (body?.userId !== 42) {
            return sendJson(res, 400, { ok: false, code: "account_changed", error: "userId mismatch" });
          }
          return sendJson(res, 200, {
            ok: true,
            orderId: "ord_payg_1001",
            amountCents: Math.round(Number(body.amountYuan || 10) * 100),
            qrImageUrl: TINY_PNG_DATA_URL,
          });
        }
        if (body?.action === "status") {
          state.rechargeStatusPollCount += 1;
          const st =
            state.rechargeStatusPollCount === 1 ? "pending" : state.rechargeFinalStatus;
          return sendJson(res, 200, { ok: true, status: st });
        }
      }

      sendJson(res, 404, { ok: false, code: "not_found", error: `not found: ${pathname}` });
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("handraw-cloud PAYG Zero-Dependency CLI", () => {
  let tmpDir;
  let authFile;
  let state;
  let server;
  let baseUrl;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "handraw-cloud-test-"));
    authFile = path.join(tmpDir, "community_auth.json");
    state = createMockState();
    const started = await startMockServer(state);
    server = started.server;
    baseUrl = started.baseUrl;
  });

  afterEach(async () => {
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeClient = (opts = {}) =>
    new HandrawCloudClient({
      baseUrl,
      authPath: authFile,
      taskPollIntervalMs: 10,
      rechargePollIntervalMs: 10,
      batchRetryBaseSec: 0.01,
      sleepFn: async () => {},
      ...opts,
    });

  it("1. atomically merges token + access_token while preserving existing api_key and custom fields", () => {
    fs.writeFileSync(
      authFile,
      JSON.stringify({
        username: "old_user",
        api_key: "legacy_discourse_key_keep_me",
        user_api_key: "u123",
        custom_flag: true,
      }),
      "utf8"
    );

    saveAuthToken(DEMO_TOKEN, {
      baseUrl,
      user: { username: "creator01", displayName: "创作者一号" },
      scopes: ["studio", "library", "publish"],
      authPath: authFile,
    });

    const saved = JSON.parse(fs.readFileSync(authFile, "utf8"));
    assert.equal(saved.token, DEMO_TOKEN);
    assert.equal(saved.access_token, DEMO_TOKEN);
    assert.equal(saved.api_key, "legacy_discourse_key_keep_me");
    assert.equal(saved.user_api_key, "u123");
    assert.equal(saved.custom_flag, true);
    assert.deepEqual(saved.scopes, ["studio", "library", "publish"]);

    const prevEnv = process.env.HANDRAW_API_KEY;
    try {
      delete process.env.HANDRAW_API_KEY;
      assert.equal(resolveAuthToken({ authPath: authFile }), DEMO_TOKEN);
      process.env.HANDRAW_API_KEY = "hwt_env_override_test";
      assert.equal(resolveAuthToken({ authPath: authFile }), "hwt_env_override_test");
    } finally {
      if (prevEnv === undefined) delete process.env.HANDRAW_API_KEY;
      else process.env.HANDRAW_API_KEY = prevEnv;
    }
  });

  it("2. login polls with interval + 600ms jitter, handles slow_down, and supports --start / --poll CLI modes", async () => {
    const slept = [];
    const client = makeClient({
      sleepFn: async (sec) => {
        slept.push(sec);
      },
    });
    const res = await client.login({ openBrowser: false });
    assert.equal(res.ok, true);
    assert.equal(res.status, "approved");
    assert.equal(state.devicePollCount, 3);

    // Server returned interval=1 -> first two polls must sleep 1 + 0.6 = 1.6s,
    // after slow_down interval becomes 6 -> third poll must sleep 6 + 0.6 = 6.6s.
    const jitter = DEVICE_POLL_JITTER_MS / 1000;
    assert.ok(Math.abs(slept[0] - (1 + jitter)) < 1e-6, `expected 1.6s, got ${slept[0]}`);
    assert.ok(Math.abs(slept[2] - (6 + jitter)) < 1e-6, `expected 6.6s, got ${slept[2]}`);

    const deviceReq = state.lastRequests.find((r) => r.path === "/api/auth/device");
    assert.equal(deviceReq.body.clientName, "handraw-skill-cli");
    assert.deepEqual(deviceReq.body.scopes, ["studio", "library", "publish"]);

    // Test non-blocking --start and --poll via CLI subprocess
    state.devicePollCount = 0;
    fs.rmSync(authFile, { force: true });
    const startProc = await runSubprocess([
      CLI_SCRIPT,
      "--base-url",
      baseUrl,
      "--auth-file",
      authFile,
      "--json",
      "login",
      "--start",
      "--no-open",
    ]);
    assert.equal(startProc.status, EXIT_OK, startProc.stderr);
    const startJson = JSON.parse(startProc.stdout);
    assert.equal(startJson.deviceCode, "dev_code_999");
    assert.equal(startJson.userCode, "ABCD-EFGH");

    // Poll 1 -> pending
    const poll1 = await runSubprocess([
      CLI_SCRIPT,
      "--base-url",
      baseUrl,
      "--auth-file",
      authFile,
      "--json",
      "login",
      "--poll",
      "dev_code_999",
    ]);
    assert.equal(poll1.status, EXIT_OK);
    assert.equal(JSON.parse(poll1.stdout).status, "pending");

    // Poll 2 -> slow_down
    const poll2 = await runSubprocess([
      CLI_SCRIPT,
      "--base-url",
      baseUrl,
      "--auth-file",
      authFile,
      "--json",
      "login",
      "--poll",
      "dev_code_999",
    ]);
    assert.equal(poll2.status, EXIT_OK);
    assert.equal(JSON.parse(poll2.stdout).status, "slow_down");

    // Poll 3 -> approved + saved token
    const poll3 = await runSubprocess([
      CLI_SCRIPT,
      "--base-url",
      baseUrl,
      "--auth-file",
      authFile,
      "--json",
      "login",
      "--poll",
      "dev_code_999",
    ]);
    assert.equal(poll3.status, EXIT_OK);
    assert.equal(JSON.parse(poll3.stdout).status, "approved");
    assert.equal(resolveAuthToken({ authPath: authFile }), DEMO_TOKEN);
  });

  it("3. status merges /api/auth/me + /api/economy and exits 3 when unauthenticated", async () => {
    // Unauthenticated check with clean env
    const cleanEnv = { ...process.env, HANDRAW_PROFILE_HOME: path.join(tmpDir, "empty_home") };
    delete cleanEnv.HANDRAW_API_KEY;
    const unauthProc = await runSubprocess(
      [CLI_SCRIPT, "--base-url", baseUrl, "status"],
      { env: cleanEnv }
    );
    assert.equal(unauthProc.status, EXIT_AUTH_REQUIRED);
    assert.ok(unauthProc.stderr.includes("登录"));

    // Authenticated status check
    saveAuthToken(DEMO_TOKEN, { baseUrl, authPath: authFile });
    const textProc = await runSubprocess([
      CLI_SCRIPT,
      "--base-url",
      baseUrl,
      "--auth-file",
      authFile,
      "status",
    ]);
    assert.equal(textProc.status, EXIT_OK, textProc.stderr);
    assert.ok(textProc.stdout.includes("创作者一号"));
    assert.ok(textProc.stdout.includes("¥15.80"));
    assert.ok(textProc.stdout.includes("1K 剩余 8 张"));
    assert.ok(textProc.stdout.includes("2K 剩余 2 张"));
    assert.ok(textProc.stdout.includes("260 分"));
    assert.ok(textProc.stdout.includes(DEFAULT_WALLET_URL));

    const jsonProc = await runSubprocess([
      CLI_SCRIPT,
      "--base-url",
      baseUrl,
      "--auth-file",
      authFile,
      "--json",
      "status",
    ]);
    assert.equal(jsonProc.status, EXIT_OK);
    const parsed = JSON.parse(jsonProc.stdout);
    assert.equal(parsed.balanceCents, 1580);
    assert.equal(parsed.points, 260);
    assert.equal(parsed.freeQuota.length, 3);
  });

  it("4. models lists verified public specs without auth and selectImageSpec handles ratio compatibility", async () => {
    const cleanEnv = { ...process.env, HANDRAW_PROFILE_HOME: path.join(tmpDir, "empty_home") };
    delete cleanEnv.HANDRAW_API_KEY;
    const proc = await runSubprocess(
      [CLI_SCRIPT, "--base-url", baseUrl, "--json", "models"],
      { env: cleanEnv }
    );
    assert.equal(proc.status, EXIT_OK, proc.stderr);
    const data = JSON.parse(proc.stdout);
    // Disabled spec must be filtered out
    assert.equal(data.specifications.length, 4);
    assert.ok(!data.specifications.some((s) => s.id === "spec-disabled-1k"));

    // For 1k + 3:4, spec-gpt-2-5-1k only supports 1:1, so selectImageSpec must pick spec-gpt-2-6-1k!
    const picked = selectImageSpec(data.specifications, { resolution: "1k", ratio: "3:4" });
    assert.equal(picked.id, "spec-gpt-2-6-1k");

    // Explicit 4k picks sunburst
    const picked4k = selectImageSpec(data.specifications, { resolution: "4k", ratio: "3:4" });
    assert.equal(picked4k.id, "spec-sunburst-4k");
  });

  it("5. quote previews cost and returns exit 2 when affordable is false", async () => {
    saveAuthToken(DEMO_TOKEN, { baseUrl, authPath: authFile });
    const okProc = await runSubprocess([
      CLI_SCRIPT,
      "--base-url",
      baseUrl,
      "--auth-file",
      authFile,
      "--json",
      "quote",
      "--resolution",
      "1k",
      "--ratio",
      "3:4",
    ]);
    assert.equal(okProc.status, EXIT_OK, okProc.stderr);
    const q = JSON.parse(okProc.stdout);
    assert.equal(q.quoteId, "quote_1");
    assert.equal(q.affordable, true);
    assert.equal(q.selectedSpec.id, "spec-gpt-2-6-1k");

    state.quoteAffordable = false;
    state.quoteFreeCount = 0;
    state.quoteTotalCents = 38;
    state.balanceCents = 0;
    const blockedProc = await runSubprocess([
      CLI_SCRIPT,
      "--base-url",
      baseUrl,
      "--auth-file",
      authFile,
      "quote",
      "--resolution",
      "4k",
    ]);
    assert.equal(blockedProc.status, EXIT_INSUFFICIENT_CASH);
    assert.ok(blockedProc.stdout.includes(DEFAULT_WALLET_URL));
  });

  it("6. generate encodes local ref images as data URI, sends quoteId + clientRequestId, and handles insufficient_cash exit 2", async () => {
    saveAuthToken(DEMO_TOKEN, { baseUrl, authPath: authFile });
    const refPng = path.join(tmpDir, "ref_portrait.png");
    fs.writeFileSync(refPng, TINY_PNG);
    const outImg = path.join(tmpDir, "out", "generated.png");

    const client = makeClient();
    const res = await client.generate({
      prompt: "水彩插画：秋日窗台猫咪",
      style1: "FA-018",
      layout: "SC-001",
      ratio: "3:4",
      resolution: "1k",
      refImages: [refPng],
      outPath: outImg,
      clientRequestId: "cli_det_req_001",
    });

    assert.equal(res.ok, true);
    assert.deepEqual(res.savedPaths, [path.resolve(outImg)]);
    assert.deepEqual(fs.readFileSync(outImg), TINY_PNG);

    const genReq = state.lastRequests.find((r) => r.path === "/api/studio/generate");
    assert.equal(genReq.body.quoteId, "quote_1");
    assert.equal(genReq.body.specId, "spec-gpt-2-6-1k");
    assert.equal(genReq.body.style1, "FA-018");
    assert.equal(genReq.body.layout, "SC-001");
    assert.equal(genReq.body.clientRequestId, "cli_det_req_001");
    assert.equal(genReq.body.requestId, "cli_det_req_001");
    assert.equal(genReq.body.refImages.length, 1);
    assert.ok(genReq.body.refImages[0].startsWith("data:image/png;base64,"));

    // Insufficient balance from quote -> exit 2 with JSON + recharge CLI command + wallet URL
    state.quoteAffordable = false;
    state.quoteFreeCount = 0;
    state.quoteTotalCents = 100;
    state.balanceCents = 0;

    await assert.rejects(
      () => client.generate({ prompt: "余额不足测试", outPath: path.join(tmpDir, "nope.png") }),
      (err) => {
        assert.ok(err instanceof InsufficientCashError);
        assert.equal(err.code, "insufficient_cash");
        assert.equal(err.walletUrl, DEFAULT_WALLET_URL);
        assert.ok(err.rechargeCommand.includes("recharge --amount 10 --method wechat"));
        return true;
      }
    );

    const cliBlocked = await runSubprocess([
      CLI_SCRIPT,
      "--base-url",
      baseUrl,
      "--auth-file",
      authFile,
      "generate",
      "--prompt",
      "余额不足测试",
      "--out",
      path.join(tmpDir, "nope_cli.png"),
    ]);
    assert.equal(cliBlocked.status, EXIT_INSUFFICIENT_CASH);
    const errJson = JSON.parse(cliBlocked.stdout);
    assert.equal(errJson.code, "insufficient_cash");
    assert.equal(errJson.walletUrl, DEFAULT_WALLET_URL);
    assert.ok(errJson.rechargeCommand.includes("recharge --amount 10 --method wechat"));
    assert.ok(cliBlocked.stderr.includes("recharge --amount 10 --method wechat"));
    assert.ok(cliBlocked.stderr.includes(DEFAULT_WALLET_URL));

    // Also test 409 insufficient_cash returned directly by /api/studio/generate
    state.quoteAffordable = true;
    state.forceGenerate409Insufficient = true;
    const cli409 = await runSubprocess([
      CLI_SCRIPT,
      "--base-url",
      baseUrl,
      "--auth-file",
      authFile,
      "--json",
      "generate",
      "--prompt",
      "并发扣费 409 测试",
      "--out",
      path.join(tmpDir, "nope_409.png"),
    ]);
    assert.equal(cli409.status, EXIT_INSUFFICIENT_CASH);
    assert.equal(JSON.parse(cli409.stdout).code, "insufficient_cash");
  });

  it("7. generate recovers via GET /api/studio/tasks on status=running, HTTP 502, and HTTP timeout", async () => {
    saveAuthToken(DEMO_TOKEN, { baseUrl, authPath: authFile });
    const client = makeClient({ generateTimeoutMs: 120 });

    // Case A: server returns 200 status=running (>55s async handoff)
    state.returnRunningOnce = true;
    const outAsync = path.join(tmpDir, "recovered_async.png");
    const r1 = await client.generate({
      prompt: "异步任务恢复测试",
      outPath: outAsync,
      clientRequestId: "req_async_1",
    });
    assert.equal(r1.ok, true);
    assert.deepEqual(fs.readFileSync(outAsync), TINY_PNG);
    assert.equal(state.taskPollCounts["req_async_1"], 2);

    // Case B: HTTP 502 gateway error recovers via /api/studio/tasks
    state.return502Once = true;
    const out502 = path.join(tmpDir, "recovered_502.png");
    const r2 = await client.generate({
      prompt: "502 恢复测试",
      outPath: out502,
      clientRequestId: "req_502_1",
    });
    assert.equal(r2.ok, true);
    assert.deepEqual(fs.readFileSync(out502), TINY_PNG);
    assert.equal(state.taskPollCounts["req_502_1"], 2);

    // Case C: client HTTP timeout recovers via /api/studio/tasks
    state.simulateTimeoutOnce = true;
    const outTimeout = path.join(tmpDir, "recovered_timeout.png");
    const r3 = await client.generate({
      prompt: "超时恢复测试",
      outPath: outTimeout,
      clientRequestId: "req_timeout_1",
    });
    assert.equal(r3.ok, true);
    assert.deepEqual(fs.readFileSync(outTimeout), TINY_PNG);
    assert.equal(state.taskPollCounts["req_timeout_1"], 2);
  });

  it("8. batch retries 429 generation_in_progress, stops cleanly on insufficient_cash (exit 2) & login_required (exit 3), and saves resume summary", async () => {
    saveAuthToken(DEMO_TOKEN, { baseUrl, authPath: authFile });
    const client = makeClient();

    // Case A: 429 retry succeeds without failing
    state.return429Times = 2;
    const summaryPathA = path.join(tmpDir, "summary_ok.json");
    const okBatch = await client.batchGenerate(
      [
        { prompt: "卡片 1", outPath: path.join(tmpDir, "b_1.png") },
        { prompt: "卡片 2", outPath: path.join(tmpDir, "b_2.png") },
      ],
      { workers: 1, summaryPath: summaryPathA }
    );
    assert.equal(okBatch.ok, true);
    assert.equal(okBatch.succeeded, 2);
    assert.equal(okBatch.failed, 0);
    assert.equal(okBatch.items[0].retries, 2);
    assert.equal(fs.existsSync(summaryPathA), true);

    // Case B: insufficient_cash stops batch cleanly (CLI exit 2) and writes remainingItems
    state.generateCalls = 0;
    state.failGenerate402After = 1;
    const manifestFile = path.join(tmpDir, "manifest.json");
    const outDir = path.join(tmpDir, "batch_out");
    fs.writeFileSync(
      manifestFile,
      JSON.stringify([
        { prompt: "第 1 张", outPath: path.join(outDir, "img_1.png") },
        { prompt: "第 2 张", outPath: path.join(outDir, "img_2.png") },
        { prompt: "第 3 张", outPath: path.join(outDir, "img_3.png") },
        { prompt: "第 4 张", outPath: path.join(outDir, "img_4.png") },
      ]),
      "utf8"
    );
    const proc2 = await runSubprocess([
      CLI_SCRIPT,
      "--base-url",
      baseUrl,
      "--auth-file",
      authFile,
      "batch",
      "--manifest",
      manifestFile,
      "--out-dir",
      outDir,
    ]);
    assert.equal(proc2.status, EXIT_INSUFFICIENT_CASH, proc2.stderr);
    const batchSum = JSON.parse(proc2.stdout);
    assert.equal(batchSum.stoppedOnInsufficientCash, true);
    assert.equal(batchSum.succeeded, 1);
    assert.equal(batchSum.failed, 1);
    assert.equal(batchSum.skipped, 2);
    assert.equal(batchSum.remainingItems.length, 3);
    assert.equal(fs.existsSync(batchSum.summaryPath), true);
    assert.ok(proc2.stderr.includes(DEFAULT_WALLET_URL));

    // Resume after "recharging": img_1.png already exists, so --resume skips it and renders remaining 3
    state.failGenerate402After = null;
    state.generateCalls = 0;
    const procResume = await runSubprocess([
      CLI_SCRIPT,
      "--base-url",
      baseUrl,
      "--auth-file",
      authFile,
      "batch",
      "--manifest",
      manifestFile,
      "--out-dir",
      outDir,
      "--resume",
    ]);
    assert.equal(procResume.status, EXIT_OK, procResume.stderr);
    const resumedSum = JSON.parse(procResume.stdout);
    assert.equal(resumedSum.ok, true);
    assert.equal(resumedSum.succeeded, 4);
    assert.equal(resumedSum.items[0].status, "resumed");
    assert.equal(state.generateCalls, 3);

    // Case C: 401 login_required mid-batch stops cleanly with exit code 3
    state.generateCalls = 0;
    state.failGenerate401After = 0;
    const proc3 = await runSubprocess([
      CLI_SCRIPT,
      "--base-url",
      baseUrl,
      "--auth-file",
      authFile,
      "batch",
      "--manifest",
      manifestFile,
      "--out-dir",
      path.join(tmpDir, "batch_401"),
    ]);
    assert.equal(proc3.status, EXIT_AUTH_REQUIRED);
    assert.equal(JSON.parse(proc3.stdout).stoppedOnAuthRequired, true);
  });

  it("9. recharge wraps POST /api/wallet/desktop (options -> create -> QR PNG -> status poll)", async () => {
    saveAuthToken(DEMO_TOKEN, { baseUrl, authPath: authFile });
    const qrFile = path.join(tmpDir, "qr_wechat.png");

    // Non-blocking create (--no-wait --no-open) via CLI
    const createProc = await runSubprocess([
      CLI_SCRIPT,
      "--base-url",
      baseUrl,
      "--auth-file",
      authFile,
      "--json",
      "recharge",
      "--amount",
      "10",
      "--method",
      "wechat",
      "--qr-out",
      qrFile,
      "--no-open",
      "--no-wait",
    ]);
    assert.equal(createProc.status, EXIT_OK, createProc.stderr);
    const created = JSON.parse(createProc.stdout);
    assert.equal(created.orderId, "ord_payg_1001");
    assert.equal(created.amountCents, 1000);
    assert.equal(created.userId, 42);
    assert.equal(created.status, "pending");
    assert.equal(created.qrPath, path.resolve(qrFile));
    assert.deepEqual(fs.readFileSync(qrFile), TINY_PNG);

    // Full wait polling via client (pending -> paid)
    state.rechargeStatusPollCount = 0;
    const qrAlipay = path.join(tmpDir, "qr_alipay.png");
    const paid = await makeClient().recharge({
      amountYuan: 30,
      method: "alipay",
      qrOutPath: qrAlipay,
      openQr: false,
      wait: true,
      timeoutSeconds: 10,
    });
    assert.equal(paid.ok, true);
    assert.equal(paid.status, "paid");
    assert.equal(paid.amountCents, 3000);
    assert.equal(state.rechargeStatusPollCount, 2);
    assert.deepEqual(fs.readFileSync(qrAlipay), TINY_PNG);

    // Status check subcommand
    const statusProc = await runSubprocess([
      CLI_SCRIPT,
      "--base-url",
      baseUrl,
      "--auth-file",
      authFile,
      "--json",
      "recharge",
      "--status",
      "ord_payg_1001",
    ]);
    assert.equal(statusProc.status, EXIT_OK);
    assert.equal(JSON.parse(statusProc.stdout).status, "paid");
  });
});
