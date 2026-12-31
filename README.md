# Magpie Dubias

> **English Summary**: Maintained by **moxuanchen**. Zero-dependency **Dubias** single-engine LLM fingerprint batch detector (89+ models, WebAssembly Top-4 shortlist rerank, and optional Bayesian open-set Tokenizer Probe) with a **FlClash-aligned Liquid Glass UI** for [Magpie](https://usemagpie.ai). Supports batch detection across Magpie subscription/API accounts, external OpenAI/Anthropic relays, and keyless manual blind checks — with auto-syncing banks, rate-limit/quota auto-skip, and safe native Magpie account alias sync. Runs natively on **Windows / macOS / Linux** under both **Magpie Bun** and **Node.js ≥ 22**.
>
> **Quick Install**: `magpie plugin add github:moxuanchen/magpie-dubias`  
> **Share Link**: [`https://usemagpie.ai/p/github/moxuanchen/magpie-dubias`](https://usemagpie.ai/p/github/moxuanchen/magpie-dubias)

由 **moxuanchen** 维护的零依赖 **Dubias** 单引擎模型指纹批检 Magpie 插件（`v2.1.0`），采用对齐 **FlClash** 的液态玻璃工作台设计，原生兼容 **Windows / macOS / Linux** 与 **Magpie 内置 Bun / Node.js ≥ 22**。支持 **Magpie 多供应商账号批检**、**外部 API / 中转站实测** 与 **免 Key 手动盲测**，默认服务端口 `45678`（可在 Magpie 插件选项中自定义）。

---

## 快速安装

### 方式一：Magpie 市场或 CLI 一键安装（推荐，全平台）

在终端直接执行：

```bash
magpie plugin add github:moxuanchen/magpie-dubias
```

或直接打开 Magpie 分享链接：

- 网页引导页：[`https://usemagpie.ai/p/github/moxuanchen/magpie-dubias`](https://usemagpie.ai/p/github/moxuanchen/magpie-dubias)
- 协议直达：`magpie://plugin?name=github:moxuanchen/magpie-dubias`

安装并启用后，在 Magpie 界面侧边栏打开 **「Magpie Dubias」** 即可使用。

### 方式二：从本地克隆安装（开发 / 离线部署）

```bash
git clone https://github.com/moxuanchen/magpie-dubias.git
magpie plugin add --yes "<插件目录>"
magpie plugin on magpie-dubias
```

Windows 用户也可在克隆后的插件根目录运行一键安装与核验脚本：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-magpie.ps1
```

脚本会自动定位本机 Magpie（如 `%LOCALAPPDATA%\Programs\magpie\magpie.com` 或系统 `PATH`）、校验文件完整性并注册启用，**不会修改任何现有 Magpie 登录态、密钥或配额数据**。常用参数：

```powershell
# 只读环境与注册状态核验（不改动任何配置）
powershell -ExecutionPolicy Bypass -File .\scripts\install-magpie.ps1 -Verify

# 自定义服务端口并强制重装登记
powershell -ExecutionPolicy Bypass -File .\scripts\install-magpie.ps1 -Port 45678 -Force

# 查看可选 admin-key 配置说明
powershell -ExecutionPolicy Bypass -File .\scripts\install-magpie.ps1 -SetupAdminKeyHelp

# 从 Magpie 卸载本插件（保留账号与其他插件）
powershell -ExecutionPolicy Bypass -File .\scripts\install-magpie.ps1 -Uninstall
```

---

## 核心特性

- **Dubias 单引擎（零硬编码模型表）**
  - **共享指纹库 + WASM 重排**：内置 89+ 模型共享指纹库（`shared-detector-v2`），完整 3 轮多语种回答自动触发 WebAssembly Top-4 跨轮重排与闭集温度校准。
  - **可选贝叶斯 Tokenizer 分词器探针**：通过 `usage` 输入 Token 计数交叉核对底层词表家族（已知 / 近亲 / 未知）。
  - **动态指纹库热更新**：内置离线指纹库开箱即用；支持定时/手动同步 `Ikaleio/dubias` 上游，校验 SHA-256 与结构通过后原子热切换（检测进行中自动延后切换，校验失败自动回退）。

- **三种工作模式（统一结果与汇报工作台）**
  1. **Magpie 账号批检**：拉取 `/v1/magpie/accounts?models=full` 与 `/v1/magpie/quotas`，默认聚焦 Codex 订阅并支持切换至任意供应商（含订阅账号与 API Key）；默认启用 **SSE 流式探测**与真实 TTFT 统计，支持 `X-Magpie-Account` 精确路由钉住与 `/v1/magpie/trace` 路由核验、HTTP 400 自动阶梯回退、一键复检未启用账号。
  2. **外部中转站 / 第三方 API 检测**：支持 `auto` 自动探测、OpenAI Chat（`/v1/chat/completions`）、OpenAI Responses（`/v1/responses`）与 Anthropic Messages（`/v1/messages`）全协议 **SSE 流式**与无感 JSON 回退；支持拉取 `/v1/models`、多站多模型队列批检、响应 `model` 虚标检测及真实 TTFT / 耗时 / `tok/s` 统计。
  3. **手动盲测（免 Key）**：一键生成并复制 3 条多语种探针，粘贴网页或 IDE 中的模型回答即可在本地运行 Dubias 评分并导出汇报。

- **高效批检与低噪体验**
  - **流式看门狗、单轮自动重试与部分轮次兜底**：内置两级流式看门狗（首包无响应快速熔断，流中途静默卡死但已收到 `≥ 80` 有效整数时保留截断样本继续评分）；3 轮探测有界并发执行并保持结果有序；单轮超时、上游 5xx 或短回复自动重试一次（`429` 限流与配额达限不重试并立即跳过）；部分轮次在重试后仍超时时自动按已采集的有效轮次评分并标注（如 `2/3 轮有效`）。
  - **自动跳过额度已用完与限流（默认开启）**：扫描前自动跳过额度已用完/冷却中的账号或模型，扫描中遇到 HTTP 429 立即标记为「已跳过」并继续下一项。
  - **快捷分组 + 全选 / 取消全选**：账号区提供供应商切换、启用状态筛选与快捷芯片（`全部可用`、`上次异常` 及自定义分组）；模型区按当前供应商动态展示有模型的系列芯片并提供显式 **「全选 / 取消全选」** 与自定义分组。
  - **自动备注（绝不覆盖手动备注）**与 **Magpie 原生账号卡片别名同步（默认开启）**：通过官方 CLI（`magpie accounts alias`）安全将检测结论同步至 Magpie 账号卡片，支持一键还原。
  - **极简主屏与渐进披露**：精简 6 列主表；Dubias Top-5 得分、Tokenizer 与路由 Trace 收纳于「详情」侧栏，高级配置统一收纳于顶栏弹窗。

- **FlClash 视觉与液态玻璃工作台**
  - **8 主色 × 4 风格 + OLED 纯黑**：默认 **FlClash Blue · Vivid**（浅色 `#007AFF` / 深色 `#2F83FF`），在「设置 → 外观与液态玻璃」中支持切换 8 种主色、4 种配色风格（鲜明 / 轻染 / 柔和 / 单色）、自动/浅色/深色与纯黑 OLED 模式。
  - **三档液态玻璃渲染（关闭 / 标准 / 极致）**：默认 `ultra` 极致档，结合 **WebGL 环境焦散着色器** 与 **SVG 超椭圆斜角法线贴图折射/RGB 色散滤镜**（页面隐藏、减弱动态效果或非 `ultra` 档位自动暂停渲染）。
  - **灵动交互控件**：锚定液态玻璃下拉菜单（支持弹窗 Top-Layer 挂载、自动防裁切翻转与完整键盘导航）、悬浮透镜标签栏（`#workTabsLens`）与弹簧按压反馈。

- **汇报导出与定时巡检**
  - 顶栏一键 **「复制汇报」**（Markdown），或在 **「导出 / 对比」** 弹窗复制纯文本、下载 **JSON / CSV**（防公式注入 + 强制脱敏）并自动对比上一已完成批次。
  - 支持北京时间（`UTC+8`）5 字段 Cron 定时巡检与 SQLite 历史持久化。

---

## 可选：开启账号启停管理权限（`admin-key`）

默认情况下，插件以 **只读检测模式** 运行，无需任何额外密钥即可完成检测、分组、备注、别名同步与导出汇报。

如需在页面内执行 **启用 / 仅启用 / 屏蔽 / 恢复** 等 Magpie 账号操作，可创建一把仅限本机访问的管理密钥：

```bash
magpie gateway-key add magpie-dubias
magpie gateway-key admin <新密钥ID> local
```

随后将密钥纯文本写入对应路径（或设置环境变量 `MAGPIE_DUBIAS_ADMIN_KEY`，兼容旧变量 `MAGPIE_MODELDIAL_ADMIN_KEY`）：

- **macOS / Linux**：`~/.config/magpie/magpie-dubias/admin-key`
- **Windows**：`%USERPROFILE%\.config\magpie\magpie-dubias\admin-key`

插件检测到有效密钥后会自动切换为「可管理」状态。

---

## 指纹库更新与离线同步

- **页面内热更新**：点击顶栏「指纹库」查看 Dubias 的版本、收录模型数与同步状态，可配置定时自动同步或点击「立即同步」「恢复内置库」。
- **命令行刷新仓库离线库**：

```bash
# 仅检查上游是否有新版（全平台）
node scripts/sync-upstream.mjs --dry-run

# 同步并刷新 vendor/data/ 离线压缩库
npm run sync-upstream
```

Windows PowerShell（自动检测系统代理，也可通过 `-ProxyUrl http://127.0.0.1:<port>` 显式指定）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\sync-upstream.ps1 -CheckOnly
powershell -ExecutionPolicy Bypass -File .\scripts\sync-upstream.ps1
```

---

## 独立开发与自动化测试

无需打开 Magpie 界面也可直接启动本机调试服务（默认连接本机 `127.0.0.1:3425` 网关）：

```bash
npm start
# 或指定端口与网关地址
node ./src/index.js --standalone --port=45678 --gateway=127.0.0.1:3425
```

启动后访问 `http://127.0.0.1:45678/`。

测试套件完全离线自包含（无需预先安装或启动 Magpie），同时兼容 **Node.js ≥ 22** 与 **Bun**：

```bash
# Node.js（推荐 Node 24+）
npm test

# Bun
bun test test
```

---

## 安全、隐私与免责声明

- **仅限回环监听**：服务严格绑定 `127.0.0.1`，校验 `Host`、`Origin`、43 位随机页面令牌（`X-Magpie-Dubias-Page`）与严格 CSP（零外链 CDN、零 `unsafe-inline`、零 `innerHTML`）。详见 [`SECURITY.md`](SECURITY.md)。
- **外部 API Key 保护**：未勾选「本地保存 Key」时，临时密钥仅驻留内存并在任务结束时清除，绝不写入 SQLite、日志或任何磁盘文件；勾选本地保存后独立写入私有密钥文件 `magpie-dubias/external-keys.json`（POSIX `0600`），接口仅展示脱敏掩码。
- **汇报零密钥泄露**：所有 Markdown / 纯文本 / JSON / CSV 导出均经过密钥脱敏清洗，并支持一键开启账号名脱敏。
- **免责声明**：模型指纹检测基于统计概率特征与词表探针推断，结果仅供自查与技术排查参考，不构成对任何服务商的绝对定性结论；检测过程会消耗少量 API 请求与 Token，请在遵守各服务商使用条款的前提下合理控制频率。

---

## 目录结构

```text
magpie-dubias/
├── package.json                 # Magpie 页面插件清单与市场元数据
├── LICENSE                      # 标准 MIT License
├── SECURITY.md                  # 安全架构与漏洞反馈说明
├── boot/                        # Magpie 沙箱桥接引导页（含 boot.css）
├── src/
│   ├── index.js                 # 双运行时 HTTP 服务（Bun.serve / node:http）与插件入口
│   ├── gateway.js               # Magpie 网关客户端（账号、配额、Trace 路由核验、Admin）
│   ├── external-client.js       # 外部 API / 中转站多协议客户端（Chat / Responses / Messages）
│   ├── scanner.js               # 并发批检调度、自动跳过、分组、备注、定时与热更新协调
│   ├── magpie-alias.js          # Magpie 原生账号别名安全同步与一键还原
│   ├── store.js                 # node:sqlite 持久化存储与私有 Key 保险箱
│   ├── report.js                # 多格式脱敏汇报与批次对比
│   ├── cron.js                  # 北京时间（UTC+8）Cron 解析与槽位计算
│   └── engines/                 # Dubias 引擎封装、裁决合成与指纹库热更新器
├── web/                         # 零依赖纯原生前端工作台（FlClash 视觉与液态玻璃）
│   ├── palette.css              # FlClash 8 主色 × 4 风格与四级表面配色系统
│   ├── liquid-glass.js          # WebGL 环境焦散着色器、SVG 折射色散与外观控制器
│   ├── fl-dropdown.js           # 锚定液态玻璃下拉菜单（Top-Layer 与防裁切翻转）
│   └── ...                      # index.html / style.css / app.js / detail-modal.js / report-view.js
├── vendor/                      # Dubias 离线压缩指纹库、WASM 重排内核与 MIT 归属声明
├── scripts/
│   ├── install-magpie.ps1       # Windows 本地安装、只读核验与卸载脚本
│   ├── sync-upstream.ps1        # 上游指纹库同步脚本（PowerShell）
│   └── sync-upstream.mjs        # 上游指纹库同步脚本（跨平台 Node / Bun）
└── test/                        # 自动化测试（流式超时、引擎、别名同步、后端 E2E 与前端安全）
```

---

## 致谢与许可

本插件由 **moxuanchen** 维护，以 **MIT License** 开源（详见 [`LICENSE`](LICENSE)），集成并完整保留上游项目的 MIT 许可与版权归属（详见 [`vendor/NOTICE.txt`](vendor/NOTICE.txt)）：

- **Ikaleio/dubias** (`https://github.com/Ikaleio/dubias`) — Dubias 指纹引擎、评分算法与分词探针库
- **FlClash** (`https://github.com/chen08209/FlClash`) — 视觉语言、表面色阶与液态玻璃设计参考
- **q864240614-jpg/magpie-plugin-modeldial-detector** (`https://github.com/q864240614-jpg/magpie-plugin-modeldial-detector`) — 原始 Magpie 插件基础
