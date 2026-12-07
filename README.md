# AirNote Cloud

> 轻盈、私密、现代的个人与受邀小团队私有化云端记事本（类 OneNote 三级结构 + 液态琉璃双主题 + 自选 2FA + 严格用户数据隔离）。

- **官方网站**：[https://ainote.uk](https://ainote.uk)
- **AirNote 产品家族**：
  - **AirNote Cloud（本仓库 · 私有云端版）**：[airnote-app/cloud](https://github.com/airnote-app/cloud) — 自托管 Web + Pake 桌面端（`AirNote Cloud.app` / `com.airnote.cloud.desktop`）
  - **AirNote Personal（单机个人离线版）**：[airnote-app/personal](https://github.com/airnote-app/personal) — 纯离线本地 SQLite + Touch ID 应用锁，可与 Cloud 版同机共存

![AirNote 桌面端界面预览（冰晶晨露主题）](./docs/assets/preview-desktop.png)

![AirNote 移动端界面预览（笔记本 · 分区 · 沉浸编辑）](./docs/assets/preview-mobile.png)

完整设计规格与交互原型位于 [docs/README.md](./docs/README.md)。

---

## 核心特性

- **三级结构化笔记（OneNote 心智）**：笔记本 → 彩晶分区 → 页面/子页面，支持星标置顶、跨分区移动、拖拽/按键排序、软删除回收站（恢复/彻底删除/清空）。
- **TipTap 富文本与隔离附件**：H1–H3、加粗/斜体/下划线/删除线/高亮、待办清单、琉璃提示卡（Callout）、语法高亮代码块、表格、分割线、`/` 斜杠命令菜单、截图粘贴/上传、每用户物理隔离附件目录（`data/uploads/<user_id>/`）与防 XSS 下载响应头。
- **SQLite WAL + FTS5 毫秒级全文检索**：桌面端 `⌘K` / 移动端右上角搜索按钮直达，支持中英文混合检索与高亮片段，严格按 `user_id` 隔离。
- **封闭邀请制与自选 2FA**：禁止自助注册；Argon2id 密码哈希；用户登录后可自主开启/关闭标准 RFC 6238 TOTP（兼容 Google / Microsoft Authenticator，含 QR 码、移动端优先 Base32 复制与 `otpauth://` 直连、±30s 容错、防重放、8 组一次性备用恢复码）；IP + 账号双维度防爆破限流。
- **管理员控制台（严格隐私边界）**：仅 `admin` 可见，支持成员创建（自动生成高强度一次性初始密码）、启用/停用（停用即时吊销全部活跃 Session）、重置密码、解绑 2FA 与安全审计日志分页；**不提供任何读取或统计他人笔记的入口**。
- **全端自适应 UI**：「冰晶晨露 / 星钻夜幕」双主题 + 「璀璨 / 柔和」两档光效；桌面端悬浮三栏 + 专注模式；移动端纯净四级钻取（L1 笔记本 → L2 分区 → L3 页面 → L4 沉浸编辑）。

---

## 快速开始

### 环境要求

- Node.js `>= 22.13`（推荐本项目验证环境 **Node.js `v26.13.0`**，原生内置 `node:sqlite`）

### 1. 安装依赖与配置环境变量

```bash
npm install
cp .env.node.example .env
```

生成生产环境 32 字节加密主密钥（用于 AES-256-GCM 加密用户 TOTP Secret）：

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

将输出的 64 位十六进制字符串填入 `.env` 的 `MASTER_KEY=`（开发态若留空将自动在 `data/.master.key` 生成持久化密钥；生产态 `NODE_ENV=production` 强制要求设置 `MASTER_KEY` 或已有 `data/.master.key`）。

### 2. 初始化首位超级管理员

#### 方式一：应用端引导初始化（推荐，开箱即用）

直接启动服务（本地运行或 Docker 容器启动）后，在浏览器首次打开 AirNote 地址：当检测到系统尚无任何用户时，页面会自动展示 **「初始化超级管理员」** 引导界面，填写管理员账号、显示姓名与密码后即可自动创建管理员并直接登录进入工作台。完成初始化后，该入口将**永久关闭**，系统自动切换为封闭邀请制。

#### 方式二：CLI 脚本初始化（适合自动化 / 无界面运维）

```bash
npm run init-admin
```

也支持非交互参数方式（生产容器环境可使用 `npm run init-admin:prod`）：

```bash
npm run init-admin -- --username admin@airnote.local --display-name 管理员 --password 'YourStrongPassword!1'
```

### 3. 开发模式运行

```bash
npm run dev
```

- 前端 Vite 开发服务器：`http://localhost:5173`（自动代理 `/api` 至 `http://127.0.0.1:3100`）
- 后端 Hono API 服务：`http://127.0.0.1:3100`

### 4. 生产单进程部署

```bash
npm run build && npm start
```

生产态单进程同时托管后端 `/api/*` 与前端构建产物 `dist/client`，默认监听 `http://127.0.0.1:3100`（可通过 `.env` 的 `HOST` / `PORT` 调整）。

#### 反向代理 HTTPS 示例（Nginx）

若通过公网或内网 HTTPS 反向代理访问，请在 `.env` 中设置 `TRUST_PROXY=true` 与 `COOKIE_SECURE=auto`（或 `true`）：

```nginx
server {
    listen 443 ssl http2;
    server_name note.example.com;

    client_max_body_size 25M;

    location / {
        proxy_pass http://127.0.0.1:3100;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

### 5. Docker 容器部署

仓库根目录已包含 `Dockerfile` 与通用 [docker-compose.yml](./docker-compose.yml)（默认映射 `3100:3100`，持久化挂载 `./data:/app/data`，支持通过 `AIRNOTE_PORT`、`MASTER_KEY` 等环境变量覆盖）：

```bash
# 本地构建并启动容器（首次启动前可配置 .env 中的 MASTER_KEY）
docker compose up -d --build
```

### 6. Cloudflare 一键部署（免服务器 · 免 Docker）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/airnote-app/cloud)

适合没有 NAS / VPS 的个人与小团队：点击上方按钮，用 Cloudflare 账号授权 GitHub 后，Cloudflare 会在你的 GitHub 账号下**新建一个独立仓库**（不是 Fork），并自动配置 Workers Builds 持续部署。几分钟后即可获得 `https://<名称>.<子域>.workers.dev` 私有 HTTPS 实例，首次访问时在网页上创建首位管理员。

- **运行架构**：前端静态资源由 Workers Static Assets 边缘托管；`/api/*` 进入单个 SQLite Durable Object（全部用户、笔记、FTS5 索引与默认附件都存在其中）；多端实时同步走 WebSocket Hibernation（心跳由边缘自动应答，空闲不计时长）。
- **构建 / 部署命令**：部署向导会按 `package.json` 自动预填构建命令 `npm run build` 与部署命令 `npm run deploy`，保持默认即可。
- **部署后仓库为空、首次构建在「Cloning repository」失败**：通常是 Cloudflare 的 GitHub 应用无权写入新建的仓库。请在 GitHub「Settings → Applications → Installed GitHub Apps → Cloudflare Workers and Pages → Configure」中将仓库访问设为 **All repositories** 并接受待确认的权限更新，或在部署向导中不勾选创建私有仓库；随后删除空仓库与对应 Worker，重新点击部署按钮。
- **免费额度与限制**：Workers Free 计划无需绑卡，每日 10 万次请求，SQLite Durable Objects 存储账号合计 5 GB（2026-12 在未绑卡免费账号实测：单个实例写入 1.3 GB 正常，Durable Object 单次请求的 CPU 预算足以完成 PBKDF2 登录、Argon2 迁移验签与 20 MB 备份加解密）。附件默认分块存入 Durable Object；如需更大附件空间，可开通 R2（免费 10 GB，需绑卡）并创建存储桶，然后在你仓库的 `wrangler.jsonc` 中加入 `"r2_buckets": [{ "binding": "UPLOADS", "bucket_name": "<存储桶名>" }]`，旧附件仍可正常读取（同步上游时会保留该配置）。
- **主密钥 `MASTER_KEY`（加密 2FA 密钥）**：部署向导中预填为 `auto`，保持即可——首次启动时自动生成并保存在 Durable Object 中（仅避免明文存储，不隔离整库泄露）。如需自行管理，可在向导中替换为 `openssl rand -hex 32` 生成的 64 位十六进制值；实例首次启动后**不可更改**，否则会拒绝启动并提示恢复原值。
- **安全差异**：Workers 平台限制 PBKDF2 最多 100,000 次迭代，Cloudflare 实例的密码哈希采用 `PBKDF2-SHA256 (100k)`（Node/Docker 版仍为 Argon2id），两种格式在两端都能验证。

#### 升级（同步上游新版本）

- **一键按钮创建的仓库**：Cloudflare 生成仓库时不会包含 `.github/workflows/`，首次升级前需要一次性添加同步工作流——在你的仓库页面点击 **Add file → Create new file**，文件名填 `.github/workflows/sync-upstream.yml`，内容复制自上游的 [sync-upstream.yml](https://github.com/airnote-app/cloud/blob/main/.github/workflows/sync-upstream.yml)，提交到 `main`。之后每次升级：在你的 GitHub 仓库 → **Actions** → **Sync Upstream AirNote Cloud** → **Run workflow**。工作流会把代码镜像为上游最新版本（保留你在 `wrangler.jsonc` 中的 Worker 名称、R2 绑定与变量取值），推送后 Workers Builds 自动重新部署，Durable Object 中的数据完整保留。注意：此方式会覆盖你对代码的自定义修改；若上游更新了 `.github/workflows/` 下的文件，需要按同样方式手动更新（GitHub 默认令牌无权推送 workflow 文件）。
- **想自行修改代码**：改用 Fork 路线——Fork 本仓库后在 Cloudflare 控制台「Workers & Pages → 创建 → 导入 Git 仓库」连接 Workers Builds，之后用 GitHub 的 **Sync fork** 升级。

#### 在 NAS / Docker 与 Cloudflare 之间迁移

在「设置 → 导入/导出」中导出 `.airnote` 备份，再到目标实例导入即可，原密码、2FA 与恢复码在两端均可继续使用（NAS 的 Argon2 密码在 Cloudflare 首次登录成功后会自动改存为 PBKDF2）。Cloudflare 实例的附件总量超过单包上限（默认 30 MB）时会自动**分卷导出**（第 1 卷为数据、其余为附件）；从 NAS 迁往 Cloudflare 前，请在 NAS 上点击「分卷导出」。导入时一次性选中全部分卷文件即可。

本地调试 Cloudflare 版本：

```bash
npm run dev:cf       # 构建前端并以 wrangler dev 本地运行（本地 Durable Object 模拟）
npm run test:cf      # 在真实 workerd + SQLite Durable Object 中运行测试
npm run deploy:cf    # 使用本机 wrangler 登录直接部署
```

### 7. 桌面端打包（Pake / macOS）

可使用 [deploy/build-desktop-pake.sh](./deploy/build-desktop-pake.sh) 基于 [Pake](https://github.com/tw93/pake)（Tauri 2）将部署好的 AirNote 实例封装为轻量 macOS 桌面应用（`AirNote Cloud.app`，Bundle ID `com.airnote.cloud.desktop`，可与单机版 `AirNote Personal.app` 同机共存不覆盖）：

- **前置依赖**：Node.js `>= 22.12`、Xcode Command Line Tools、Rust/Cargo（`>= 1.85.0`）以及全局 `pake-cli`（`npm install -g pake-cli`）。

```bash
# 指定你的 AirNote 实例地址打包（输出至 dist/desktop/）
AIRNOTE_URL="https://note.example.com" ./deploy/build-desktop-pake.sh
```

脚本会自动将 `public/icon-512.png` 转换为 macOS `.icns` 图标并生成 `.dmg` 安装包（`dist/` 已列入 `.gitignore`）。如需在登录门户提供内部下载，可将生成的 `.dmg` 放到服务端 `./data/releases/AirNote.dmg`（或通过 `.env` 的 `DESKTOP_RELEASE_PATH` / `DESKTOP_DOWNLOAD_URL` 指定）。

---

## 数据备份与恢复

### 方式一：内置在线热备份命令（推荐，无需停服）

基于 Node.js `node:sqlite` 原生在线备份 API，WAL 模式下可零停机安全生成一致性快照：

```bash
npm run backup
# 或指定输出目录：
npm run backup -- /path/to/backup-dir
```

### 方式二：使用 `sqlite3` CLI 在线热备份

```bash
sqlite3 data/airnote.db ".backup 'data/backups/airnote-$(date +%Y%m%d-%H%M%S).db'"
```

> **完整容灾提示**：迁移或异地灾备时，请一并备份：
> 1. 数据库快照 `airnote-*.db`
> 2. 隔离附件目录 `data/uploads/`
> 3. `.env` 中的 `MASTER_KEY`（用于解密已开启 2FA 用户的 TOTP 密钥）

---

## 测试与质量校验

```bash
npm run typecheck   # TypeScript 严格类型检查（Node 与 Cloudflare Worker 两套配置）
npm test            # 运行全部认证、2FA、隔离、FTS5、附件与跨运行时适配器自动化测试
npm run test:cf     # 在真实 workerd + SQLite Durable Object 中运行 Cloudflare 测试（需先 npm run build:client）
npm run build       # 验证生产态前后端打包构建
```
