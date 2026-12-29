---
name: handraw-cloud
description: Handraw Cloud 零依赖 Node.js 18+ PAYG 云端直出工具。无需任何额外插件配置或 npm 安装，由 AI Agent 在后台静默调用，直连 handraw-style.com 实时按量计费钱包（新用户享 10 张免费 1K 额度，¥1–¥10 起微信/支付宝按量充值）。支持 3 秒微信扫码登录、查询余额与免费额度、查看实时模型报价、单图本地垫图直出（含超时自动恢复）、长文/套图批量生成（429 自动退避重试 + 断点续传）以及对话内扫码充值。
---

# Handraw Cloud (`handraw-cloud`)

零依赖 Node.js 18+ 云端生图后端脚本，直接对接 `https://handraw-style.com` 统一按量计费（PAYG）钱包体系。

- **零安装、零配置**：仅使用 Node.js 18+ 原生 `fetch` 与 `node:*` 标准库，无需 `npm install`，无需任何额外服务配置，AI Agent 可在后台直接静默调用。
- **统一按量计费钱包**：与网页端（Web Studio）及桌面端共享同一账号与余额；新账号包含 **10 张免费 1K 额度**，额度用完后按规格按量计费（1K 低至 ¥0.03/张），支持微信/支付宝 ¥1–¥10000 随时充值。
- **一次扫码，全 Skill 通用**：登录凭据原子写入 `~/.handraw-style/community_auth.json`（申请 `studio`、`library`、`publish` 权限且不覆盖已有 `api_key`），`handraw-cloud`、`personal-library`、`community-share` 均可直接使用。

> **路径规范**：Agent 调用脚本时，始终使用本 Skill 所在目录的绝对路径 `<skill_dir>/scripts/handraw_cloud.mjs`（切勿硬编码当前工作目录的相对路径）。

---

## Agent 对话交互铁律（严禁让用户敲命令）

本 Skill 面向普通创作者与对话用户。**终端脚本完全是 AI Agent 的后台执行工具，绝对不能把命令行丢给用户自己敲：**

1. **绝不要求用户运行任何命令**：严禁向用户输出或要求用户执行 `node ...`、`login`、`recharge`、`generate`、`batch` 等任何 CLI 命令。所有子命令一律由 Agent 自己在后台静默运行，用户全程只用自然语言对话。
2. **遇到退出码 `3`（未登录 / 登录态失效）**：
   - Agent 立刻自行在后台执行 `node "<skill_dir>/scripts/handraw_cloud.mjs" --json login --start --no-open`（耗时 <1 秒）。
   - 用自然中文向用户只展示**可点击的授权链接 `verificationUrl` + 确认码 `userCode` + 清晰的两步操作引导**（**每句/每步之间必须空一行独立成段**，避免 Markdown 渲染时合并到同一行），参考话术：

     ```markdown
     首次云端直出需要先完成网页授权（新人自带 10 张免费 1K 额度，以后无需重复授权）：

     👉 [点击打开授权页](<verificationUrl>)（确认码：`<userCode>`）

     1️⃣ 在网页端完成登录（如果已登录可以跳过）

     2️⃣ 在授权页完成授权

     完成后回复我「好了」，我立刻接着帮你出图。
     ```
   - 用户回复「好了」后，Agent 自行执行 `login --poll "<deviceCode>" --json` 完成凭据落盘，并**立即自动续跑用户原本的生图/批量请求**，不要让用户重说需求。
3. **遇到退出码 `2`（余额或免费额度不足）**：
   - **严禁向用户展示任何 `recharge` 命令行**。
   - 用自然中文告知当前余额与本次报价，提供可点击的网页充值链接 `https://handraw-style.com/?view=wallet&utm_source=skill_cli`，并给出对话内一键充值引导：
     > 当前免费额度已用完且余额不足（本次约需 ¥X.XX），可前往 [钱包充值页](https://handraw-style.com/?view=wallet&utm_source=skill_cli) 充值；**或者直接回复我「微信充 10 块 / 支付宝充 5 块」，我直接把收款二维码发给你扫，扫完自动接着出图**。
   - 当用户回复充值金额与方式（如「微信充 10 块」）后，Agent 自行在后台执行 `node "<skill_dir>/scripts/handraw_cloud.mjs" --json recharge --amount 10 --method wechat --no-wait`，将生成的本地收款二维码图片（`qrPath`）展示或打开给用户扫码；用户回复「付好了」后，Agent 自行执行 `recharge --status "<orderId>" --json` 确认到账，并**自动继续完成原定生图任务**（批量任务自动加 `--resume` 断点续传）。

---

## Agent 后台调用命令参考（仅供 Agent 内部静默执行）

### 1. 微信扫码登录 (`login`)

```bash
# Agent 对话推荐：非阻塞两步模式（避免终端超时）
# 第一步：获取扫码链接与 deviceCode 立即返回
node "<skill_dir>/scripts/handraw_cloud.mjs" --json login --start --no-open
# 第二步：用户回复「好了」后，轮询并落盘凭据（可加 --wait 15 短轮询）
node "<skill_dir>/scripts/handraw_cloud.mjs" --json login --poll "<deviceCode>"
```

*(注：若在允许阻塞等待的环境中也可使用 `node "<skill_dir>/scripts/handraw_cloud.mjs" login`，内置 `interval + 600ms` 抖动避免触发 `slow_down`。)*

### 2. 查询账号余额与免费额度 (`status`)

```bash
node "<skill_dir>/scripts/handraw_cloud.mjs" --json status
```

返回当前登录用户、现金余额（CNY）、社区积分、1K/2K/4K 剩余免费额度，以及钱包链接（`https://handraw-style.com/?view=wallet&utm_source=skill_cli`）。

### 3. 查看实时可用生图规格 (`models`)

```bash
# 无需登录即可查看所有已验证生图规格、分辨率、单价与支持比例
node "<skill_dir>/scripts/handraw_cloud.mjs" --json models
```

### 4. 生成前报价预览 (`quote`)

```bash
node "<skill_dir>/scripts/handraw_cloud.mjs" --json quote --resolution 1k --ratio 3:4 --count 4
```

### 5. 单图直出与本地垫图 (`generate`)

```bash
node "<skill_dir>/scripts/handraw_cloud.mjs" --json generate \
  --prompt "猫咪在秋日窗台晒太阳，温暖水彩插画" \
  --style FA-018 \
  --layout SC-001 \
  --ratio 3:4 \
  --resolution 1k \
  --ref "./reference_photo.png" \
  --out "./handraw_out/cat.png"
```

- **自动选规格**：根据 `--spec` / `--model` / `--resolution`（默认 `1k`）及 `--ratio` 自动从 `/api/economy/public-models` 选择兼容且优先支持免费额度的已验证规格。
- **本地参考图**：`--ref` 支持重复传入（最多 6 张），自动识别本地 PNG/JPG/WebP/GIF 并编码为 Data URI（超 14MB 自动走 `/api/studio/uploads` 外置上传），也支持直接传 `https://` 或 `data:`。
- **长耗时与超时恢复**：内置 210 秒请求超时，遇到 `>55s` 异步转交（`status: running`）或网络超时 / 502 / 504 时，自动通过 `GET /api/studio/tasks` 轮询恢复并原子落盘，避免重复扣费。

### 6. 批量生图与断点续传 (`batch`)

```bash
node "<skill_dir>/scripts/handraw_cloud.mjs" batch \
  --manifest "./manifest.json" \
  --out-dir "./handraw_out/article" \
  --workers 1
```

- 默认 `--workers 1`（最大 `3`），遇到 `429 generation_in_progress` 自动指数退避重试。
- 遇到余额不足（退出码 `2`）或登录失效（退出码 `3`）时立刻停止后续任务，并将已完成列表与未完成清单 `remainingItems` 写入 `batch_summary.json`。
- 用户充值完成后，Agent 自动对同一清单附加 `--resume` 继续执行，已生成的输出文件自动跳过。

**清单格式 (`manifest.json`)**：支持顶层数组或 `{ "items": [...] }` 对象：

```json
[
  {
    "prompt": "信息图：三步拆解内容冷启动漏斗",
    "style1": "FA-001",
    "layout": "IG-013",
    "ratio": "3:4",
    "resolution": "1k",
    "refImages": ["./char_ref.png"],
    "outPath": "./handraw_out/illus_01.png"
  },
  {
    "prompt": "信息图：创作 SOP 四阶段流程",
    "style1": "FA-001",
    "layout": "IG-008",
    "ratio": "4:3",
    "resolution": "1k",
    "outPath": "./handraw_out/illus_02.png"
  }
]
```

### 7. 对话内微信 / 支付宝按量充值 (`recharge`)

```bash
# Agent 对话推荐：非阻塞创建订单并生成收款二维码 PNG（默认自动打开；加 --no-open 仅落盘由 Agent 展示）
node "<skill_dir>/scripts/handraw_cloud.mjs" --json recharge --amount 10 --method wechat --no-wait

# 支付宝充值 ¥5（非阻塞模式）
node "<skill_dir>/scripts/handraw_cloud.mjs" --json recharge --amount 5 --method alipay --no-wait

# 用户确认付款后，Agent 后台核验到账状态
node "<skill_dir>/scripts/handraw_cloud.mjs" --json recharge --status "<orderId>"
```

---

## 退出码与 Agent 静默处理表

| 退出码 | 含义 | Agent 后台静默动作（严禁让用户敲命令） |
| :--- | :--- | :--- |
| `0` | 执行成功 | 直接向用户展示生成好的本地图片路径/预览或结果摘要 |
| `1` | 参数错误 / 内容审核 / 网络异常 | 用自然中文解释原因（若有 `safeRewriteSuggestion` 自动微调提示词后静默重试） |
| `2` | 余额或免费额度不足 (`insufficient_cash`) | **严禁展示 CLI 命令**；告知当前余额与报价，给出网页钱包链接 `https://handraw-style.com/?view=wallet&utm_source=skill_cli`，并提示用户「或直接回复『微信充 10 块 / 支付宝充 5 块』，我直接出收款二维码给你扫，扫完自动接着出图」；用户回复后由 Agent 后台执行 `recharge --no-wait` → 展示 `qrPath` → 核验 `recharge --status` → 自动续跑出图（批量加 `--resume`） |
| `3` | 未登录或登录态失效 (`login_required`) | **严禁让用户执行 login**；Agent 立刻后台执行 `login --start --no-open --json`，向用户返回可点击的 `verificationUrl` + `userCode`，并分两步提示：① 在网页端完成登录（已登录可跳过）② 在授权页完成授权，完成后回复「好了」；用户回复后由 Agent 后台执行 `login --poll <deviceCode>` 并立即自动续跑原定生图请求 |

---

## 凭据与环境变量（内部配置）

1. `HANDRAW_API_KEY`：优先读取（支持 `hwt_...` 或 `sk-hw-...`）。
2. `~/.handraw-style/community_auth.json`：读取 `token` / `access_token`（可通过 `HANDRAW_PROFILE_HOME` 自定义目录）。
3. `HANDRAW_BASE_URL`：覆盖默认服务地址 `https://handraw-style.com`。
