# 拾货帆（shihuofan）

面向东南亚跨境电商的自动选品 / 利润核算 / 证据图片 / 一键分发工作台。
它把「选品信号 → 货源比价 → 多币种利润红线闸门 → 卖点证据与多语种套图 → 上架包导出」串成一条可复盘、可审计的流水线，全部在本机或你自己的服务器上运行。

> 当前发布版本对应 PRD V4.1 的 Phase 1A（离店可开工）：唯一发布出口是手工上架包导出，不调用任何平台写接口，不保存平台 Token。

## 功能

- **选品与流水线**：选品信号池、按站点与类目的筛选、候选商品归档/隐藏（保留图片去重记忆与 AI 成本台账）。
- **1688 寻源与报价**：货源比价、报价核对、时效与运费件重估算。
- **多币种利润闸门**：按站点配置佣金、交易手续费、运费与汇率（`VN / TH / MY / PH / SG` 多站点、多店铺、多币种），提供利润 / 测款 / 引流三档判定与退货风险压力测试；未核实的费率只会告警不会伪造数据。
- **费用规则管理**：费率规则的增删改查、CSV 导入、CNY 运费卡校验、开店前就绪度检查（Gate 0）。
- **卖点证据与套图**：卖点证据账本、图片素材槽位、Sharp 合成多语种（vi / th / ms / en-PH / en-SG）主图与详情图，内置图片合规与安全预审。
- **AI 预算与成本台账**：AI 预算原子预占与结算、成本台账、超限熔断。
- **一键导出上架包**：`ManualExportAdapter` 导出 ZIP（`listing.csv` + `images/` + `profit-sheet.csv`），带导出回执与历史记录。
- **多商户内部账号**：内置工作室登录与三角色 RBAC（admin / operator / viewer）、CSRF 防护与出站地址白名单。
- **服务商配置中心**：13 个外部服务商（AI 文案、视觉、向量、生图、采集等）支持真实 HTTP 与确定性 Mock 两种模式，密钥用 AES-256-GCM 加密存库，不在日志、前端或仓库中出现。
- **定时任务与 Worker**：BullMQ 定时选品、可重入对账器、独立 Worker 进程。

## 技术栈

| 层 | 选型 |
| --- | --- |
| 语言与工程 | TypeScript（严格模式）、Node.js 24、pnpm workspace monorepo |
| 服务端 | 模块化单体 HTTP API（`/api/*` REST JSON）、独立 Worker、Fastify-free 原生 `node:http` 路由 |
| 前端 | 原生 TypeScript 单页控制台（无框架），CSS 设计令牌，服务端静态托管 |
| 数据 | PostgreSQL 16 + pgvector（Docker），本地开发可用 PGlite；Drizzle ORM 与 SQL 迁移 |
| 队列与调度 | Redis 7 + BullMQ |
| 图像 | Sharp 合成，Noto Sans / Noto Sans Thai 字体（OFL 许可证，随包分发） |
| 测试 | Vitest（单元 + 集成 + 类型检查） |

## 目录结构

```text
apps/
  api/                  HTTP API 服务（默认 127.0.0.1:3001）
  web/                  控制台前端与静态服务（默认 127.0.0.1:5173）
  worker/               队列 Worker、定时任务与对账
packages/
  core/                 领域逻辑：利润闸门、流水线编排、证据、预算、站点、出站地址守卫
  db/                   Drizzle schema、PGlite/PG16 运行时、各业务 store、SQL 迁移（drizzle/）
  providers/            外部服务商客户端与图片合成；assets/fonts 为 Noto 字体与 OFL.txt
  adapters/             发布适配器（ManualExportAdapter、TikTok Shop 东南亚离线骨架）
tests/                  跨包集成测试（API、流水线、鉴权、批量治理等）
ops/                    运维与校验脚本（备份、角色加固、证据校验、PGlite 迁移）
Dockerfile               多阶段构建镜像（含字体与运行期依赖）
docker-compose.yml       通用编排：postgres、redis、migrate、api、worker、web
package.json / pnpm-workspace.yaml / tsconfig*.json / vitest.config.ts
```

## 本地开发与测试

要求 Node.js 24.x 与 pnpm 12.x（`packageManager` 已锁定版本）。

```bash
pnpm install
pnpm -r build      # 构建所有 workspace 包（api / web / worker / core / db / providers / adapters）
pnpm test:types    # 测试代码类型检查
pnpm test          # 全部 Vitest 用例
```

只跑某一包：

```bash
pnpm --filter @selection/web build
pnpm --filter @selection/db migrate
```

本地起服务（先构建，再按需设置 `.env`）：

```bash
pnpm -r build
node apps/api/dist/main.js       # 默认监听 127.0.0.1:3001
node apps/web/serve.mjs          # 默认监听 127.0.0.1:5173，代理 /api 到 API
node apps/worker/dist/main.js    # 可选，队列 Worker
```

## 用 Docker 部署

仓库自带通用多阶段 `Dockerfile` 与 `docker-compose.yml`（postgres、redis、migrate、api、worker、web 六个服务，端口只绑定 `127.0.0.1`）：

```bash
# 1. 准备环境变量：所有键名见 .env.example，值请自行生成并妥善保管
cp .env.example .env
# 至少填写 APP_MASTER_KEY、POSTGRES_PASSWORD、REDIS_PASSWORD（及其它你需要的项）

# 2. 构建并启动（先跑 migrate，再起 api / worker / web）
docker compose up -d --build
```

部署要点：

- 环境变量全部通过 `.env` 注入，`.env.example` 只给键名与说明、不含任何真实密钥；`APP_MASTER_KEY` 用于加密服务商密钥，一旦有数据请勿更换。
- 需要对外提供服务时，请在你自己的网关或反向代理上终止 TLS，并把代理地址写进 `WEB_ORIGIN` / `TRUST_PROXY` / `COOKIE_SECURE` 等变量。
- 如果你要自建内网或私有地址的服务商接口，用 `TRUSTED_PROVIDER_ORIGINS` 显式放行（逗号分隔的完整来源），默认只允许公网 HTTPS 域名；云元数据地址始终被拒绝。
- 数据库备份可用 `ops/backup-pg.ps1`（Docker Compose 内的 PostgreSQL），恢复请用 `pg_restore` 到空库，并单独保管 `APP_MASTER_KEY`。
- 仓库不包含任何线上部署记录、服务器地址、SSH 端口或数据备份。

## 第三方数据源与 API：请自备密钥

- 本项目不附带任何第三方账号、Key 或订阅额度。AI 文案/视觉/生图/向量、商品数据采集等外部服务都需要**你自己申请并配置密钥**，在控制台的「服务商」页面录入，或经环境变量提供。
- 各服务商在未配置密钥时以确定性 Mock 模式运行，方便本地开发与测试；`live` 模式必须自备有效密钥与额度。
- 平台费用、汇率、运费等业务数值均为可配置项，仓库内默认值只是占位口径，上线前请按你所在站点与主体自行核实。

## 许可证与第三方许可

- 本项目以 MIT 许可证发布，见 `LICENSE`。
- `packages/providers/assets/fonts/` 下的 Noto Sans 与 Noto Sans Thai 字体遵循 SIL Open Font License 1.1，`OFL.txt` 必须随字体一并保留与分发。
- 其余第三方依赖的许可证见各自包内声明，请在再分发前自行核对。

## 免责声明

本项目仅供学习交流使用。使用者应自行遵守各电商平台（含 TikTok Shop、美客多、1688 等）的服务条款、数据接口规则与当地法律法规；因使用本项目产生的账号、合规、税务、数据与商业风险由使用者自行承担。
