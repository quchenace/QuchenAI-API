# QuchenAI-API

本机 **OpenAI / Anthropic 双协议模型网关**，配一个 **DeepSeek Harness（DSH）插件**。
目标很直接：把「免费额度」「匿名可用」「本机模型」「你已有的 key」全部池化成一条不中断的模型通道，
让 DSH 和任何 OpenAI 兼容客户端**一键接入、不限量地跑**。

- 零依赖：只用 Node 内置模块（`node:http` / `node:fs` / `fetch`），不需要 npm install
- 一套配置，两种协议：`/v1/chat/completions`（OpenAI）+ `/v1/messages`（Anthropic，含 SSE）
- 上游池化：一个别名 → 一条候选链，失败即换、限流即冷却、全部限流就排队等，而不是报错给客户端
- 开箱可用：默认匿名 Pollinations 直接能跑；导入 key 后自动模型发现
- 一键写 DSH：`cordis.patch.yml` 的 `llm-pi-ai` provider 段 + `.env`，重启即出现在模型选择器
- 插件自带 `qai_*` 工具：模型能自己查状态、测速、加 key、改路由、写配置、拉起网关

---

## 1. 快速开始

```bash
# 前台启动（Ctrl+C 退出）
node bin/qai.mjs serve

# 后台启动
node bin/qai.mjs serve --detach

# 看状态 / 模型 / 停止
node bin/qai.mjs status
node bin/qai.mjs models
node bin/qai.mjs stop
```

启动后：

- 管理面板：<http://127.0.0.1:8787/>
- 健康检查：`GET http://127.0.0.1:8787/health`
- OpenAI 兼容：`http://127.0.0.1:8787/v1`
- Anthropic 兼容：`http://127.0.0.1:8787`（`/v1/messages`）

第一次运行会在 `~/.dsh/quchenai/` 生成 `config.json`（含自动生成的 client key）。
本机回环访问免鉴权，方便本地客户端；外部访问需要 `Authorization: Bearer <clientKey>`。

## 2. 一键接入 DSH

```bash
node bin/qai.mjs apply --targets dsh       # 写 provider 段 + .env
node bin/qai.mjs install-plugin            # 把 dsh-quchenai 装进 profile
```

- `apply` 会：
  1. 在 `~/.dsh/profiles/<profile>/cordis.patch.yml` 的 `llm-pi-ai.providers` 下写入 `quchenai` 段（保留你原有的 `gateway` 等其他上游，写入前自动备份到 `~/.dsh/quchenai/backup/`）；
  2. 在 `~/.dsh/.env` 写入 `QUCHENAI_API_KEY` / `QUCHENAI_BASE_URL`；
  3. 生成 `~/.dsh/quchenai/接入指南.md`。
- `install-plugin` 会把 `dsh-quchenai` 以 junction 链进 profile 的 `node_modules`，并加进 `package.json` 的 `dsh.profile.bundles`。
- **重启 DSH 后**，模型选择器里就会出现 `QuchenAI 免费网关` 下的模型。

## 3. 接任意客户端

**对外只有一个模型名：`QuChen-v1.1-pro`。** 内部有 30+ 个免费模型，客户端不用管。

```bash
# OpenAI SDK / Cline / Roo / Continue / ChatBox / Cherry Studio / LobeChat
OPENAI_BASE_URL=http://127.0.0.1:8787/v1
OPENAI_API_KEY=<面板里的 client key>

# Claude Code 等 Anthropic 协议客户端
ANTHROPIC_BASE_URL=http://127.0.0.1:8787
ANTHROPIC_AUTH_TOKEN=<同一个 key>
```

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"QuChen-v1.1-pro","messages":[{"role":"user","content":"你好"}]}'
```

### 门面模型怎么选路

`QuChen-v1.1-pro` 请求进来后，网关按以下优先级挑内部模型：

1. **首选 `deepseek-v4.1-flash`**（正则命中 `deepseek-v4.1-flash` / `DeepSeek-V4.1-Flash`）
2. 其次 `deepseek-v4-flash` → `deepseek-v4-pro` → `deepseek`
3. 再次质量档：`nemotron-3-ultra`（550B）→ `particle-1` → `gpt-oss-120b` → `qwen3.5-397` → `llama-3.3-70b`
4. 最后才轮 `nemotron-3.5-super`
5. **明确降智的模型（lfm/1.7b/nano/mini/lite/lightning）只在全池皆不可用时才用**

改首选顺序：`config.json` 的 `facade.preferred`（正则数组，越前越优先）；`facade.avoid` 是降智名单。

### 统一记忆：换模型不失忆、不串窗

网关**不存任何对话内容**（对话历史始终由客户端带来带走），只存「会话键 → 模型绑定」这一张路由表。三层保障：

| 机制 | 作用 |
| --- | --- |
| **历史归一化** | 转给下一个模型前，剥掉上一个模型的私有字段（`reasoning_content` / `signature` / `thinking` / `cache_control` 等）。否则新模型会读岔或直接 400 |
| **会话粘性** | 同一段对话尽量绑在同一个模型，只有它不可用才换；换完立刻重绑。绑定 30 分钟过期，最多 200 条 LRU |
| **上下文守卫** | 历史超过模型窗口 80% 时跳过窗口太小的候选，避免被上游截断而"失忆" |

**多窗口隔离**：会话键取 `x-qai-session` / `x-session-id` 头（推荐），没给则用「系统提示前 120 字 + 首条用户消息前 200 字」指纹。不同窗口不同键 → 各自独立绑定，互不干扰；即便两个窗口首句完全相同，网关也没有共享内容可串（它压根不存内容）。

## 4. 加免费额度（关键一步）

面板 → 「上游与密钥池」→ 选来源 → 粘贴 key（支持一行一个批量导入）→ 自动模型发现 → 测速。

也可以用命令行 / 让模型自己调工具：

```bash
node bin/qai.mjs add-key openrouter <key1> <key2>
node bin/qai.mjs enable openrouter
node bin/qai.mjs discover --id openrouter
```

内置来源模板（`src/core.mjs` 的 `TEMPLATES`）：

| 上游 | 免 key | 说明 |
| --- | --- | --- |
| `ark-plan` | 需你自备凭证 | 火山方舟 `/api/plan/v3`。**默认不启用**：这是你自己的付费套餐，有额度限制，网关不会自动使用 |
| `kilo` | ✅ 匿名 | ⭐ 464 个模型中 11 个 `:free` 可跑 |
| `ovh` | ✅ 匿名 | ⭐ 33 个模型中 16 个可跑，有 IP 限速 |
| `pollinations` | ✅ 匿名 | 匿名档仅 1 个模型、约 45 秒 1 次/IP；**填 key 后放开限流** |
| `ollama` / `lmstudio` | ✅ | 本机模型，真正不限量，离线可用 |
| `openrouter` | 需 key | `:free` 结尾模型免费 |
| `groq` / `cerebras` / `nvidia` / `mistral` / `together` / `gemini` | 需 key | 每日/每月免费额度 |
| `github` | 需 key | PAT 当 key，GitHub Models 免费额度 |
| `deepseek` / `anthropic` | 需 key | 付费，做质量兜底 |
| `cloudflare` | 需 key | Workers AI 每天免费额度（把 `ACCOUNT_ID` 换掉） |

### 用脚本一键装配

```bash
node tests/hunt.mjs                   # 广谱猎取：40+ 端点 × 模型列表 + 真实推理
node tests/precise-probe.mjs          # 已确认可用来源的全模型精探（含 TTS/ASR 过滤）
node scripts/build-pool.mjs           # 按实测结果重建模型池 + 别名（质量高者优先）
node tests/acceptance.mjs             # 全量验收：别名 + 模型 + 协议
node tests/quota-failover.test.mjs    # 额度耗尽自动切换 + 再生守护（假上游矩阵）
node scripts/purge-paid-keys.mjs      # 清除误落入配置的付费凭证
node tests/harvest-keys.mjs           # 扫本机 key 材料（已排除付费凭据）
```

**不限量的真实来源是「多源 + 多 key + 本机模型」叠加**：网关会把这些池成一条链，
单个来源限流时自动换下一个；全部限流时按最早冷却时间排队放行（默认最多等 75 秒），
客户端只会觉得"慢"，不会收到 429。

### 实测记录（本机 2026-11-30）

大规模扫描了 **7 轮、110+ 个候选端点**（含 76 个 provider 的完整免费目录），逐个打真实推理，结论如下：

| 来源 | 类型 | 实测结果 | 结论 |
| --- | --- | --- | --- |
| **Kilo 免费网关** | 匿名免 key | 464 个模型中 **11 个 `:free` 可跑** | ⭐ 主力通道，2-5s |
| **OVH AI Endpoints** | 匿名免 key | 33 个模型中 **16 个可跑**，400-600ms | ⭐ 免 key，有 IP 限速，冷却后恢复 |
| `text.pollinations.ai` | 匿名免 key | 仅 `openai-fast`，约 45 秒 1 次/IP | 保底 |
| `models.github.ai` | PAT | 本机出口被中间设备拦成 `text/plain OK` | 网关识别为假成功自动跳过 |
| groq / cerebras / together | key | 403（本机出口被 Cloudflare 拦） | 需换网络环境 |
| openrouter / llm7 / airforce / navy / bazaarlink / opencode_zen | key | 401/402/429（无 key 或额度耗尽） | 加 key 后可用 |
| 各厂商官方端点（deepseek/mistral/gemini/xai/…） | key | 401/超时 | 加 key 后可用 |

### 一条硬规则：你自己的付费凭证不进网关

**网关不读取、不复制、不路由你的付费订阅凭证。** 具体做法：

- `scripts/bootstrap-upstreams.mjs` **不读** `~/.dsh/.credentials.yaml`，只装配匿名源
- `tests/harvest-keys.mjs` 整份跳过凭据库，并丢弃 `ark-` / `sk-ant-` / `github_pat_` 开头的 key
- 默认配置里没有任何上游带 key（`keys` 全空）
- `ark-plan` 等「自有凭证」模板保留，但**默认不启用**、不参与别名、需你手动粘 key 才会用
- 想接自己的付费 key 时：面板手动粘贴，或 `qai add-key <上游> <key>`

理由很直白：付费套餐有额度，拿它当免费池跑会把额度烧光，得不偿失。

本项目的定位：**把公开的匿名入口与免费额度榨干，池化成一条不中断的通道**。
多个免费来源 + 每个来源多个免费 key + 本机模型 = 实际上感知不到限额。

## 5. DSH 插件（dsh-quchenai）

插件只做编排，不复制网关逻辑（全部动作走本机管理接口）：

- 启动时自动拉起网关（找不到进程就 spawn `bin/qai.mjs serve`），并把 client key 注入 `QUCHENAI_API_KEY`
- 心跳巡检（默认 60s），网关掉线自动重启
- 注册工具：

| 工具 | 作用 |
| --- | --- |
| `qai_status` | 网关状态、上游健康、key 池、累计用量 |
| `qai_models` | 列出可请求模型（含别名），支持关键词过滤 |
| `qai_test` | 真实打一次模型，返回延迟与样例 |
| `qai_add_key` | 给某上游批量导入 key（导入后自动模型发现） |
| `qai_route` | 设置别名 → 候选链 |
| `qai_apply` | 写 DSH provider 段 + `.env`（可选生成接入指南） |
| `qai_enable` | 启用/停用上游 |

插件配置（`dsh-quchenai/cordis.patch.yml`）：

```yaml
- insert:
    - id: quchenai
      name: dsh-quchenai
      config:
        port: 8787
        autostart: true      # 未运行则拉起网关
        injectEnv: true      # 注入 QUCHENAI_API_KEY
        heartbeatMs: 60000   # 0 关闭心跳
        gatewayEntry: ''     # 留空自动找 bin/qai.mjs
```

## 6. 路由与容错机制

一次请求的决策顺序（`src/gateway.mjs` + `src/server.mjs`）：

1. **候选链构建**：显式 `上游/模型` → 别名表 → 模型 id 精确命中 → `auto`/`qai-smart`（把启用上游的全部模型纳入池）。
2. **模型级额度状态**：免费上游的额度是**按模型**扣的。某个模型配额耗尽只掐死它自己，同源其他模型照用 —— 绝不因为一个模型挂了就把整个来源拉黑。
3. **排序三档**：成功过的按实测延迟排（越快越前）→ 没试过的居中 → 失败过的靠后 → 冷却中的垫底（只当别的全没了才用）。
4. **冷却时长按错误类型分**：402 配额耗尽 30 分钟 / 429 按 `retry-after`（默认 5 分钟）/ 401·403 无权 12 小时 / 404 不存在 24 小时 / 400 请求形态 10 分钟。
5. **上游健康度**：只有凭证级失败（401/403）才连累整个上游；限流只算模型级。
6. **假成功识别**：200 但内容不是 JSON/SSE（被劫持、错误页、中间设备拦截）→ 判为上游故障继续换源。
7. **推理预算自愈**：推理型模型把 token 全花在 `reasoning_content`、正文为空且被 `length` 截断时，自动放大 4 倍预算重放；另有 token 下限（2048）预防。
8. **排队放行**：全部候选都因限流失败时，等最早冷却结束（≤75s）再重放一次，客户端不会收到 429。
9. **额度再生守护**（`src/reviver.mjs`）：后台每 60 秒扫一遍，把**冷却到期**的和**从没试过**的模型真实打一次；活了就解除冷却并记录延迟，死了按错误类型再延冷却。**全程自动，不需要点任何按钮。**
10. **可观测**：每条请求记录 `~/.dsh/quchenai/usage.jsonl`；响应头带 `x-qai-provider` / `x-qai-model`；面板显示每个模型的「可用 / 冷却 Ns / 待恢复 / 未测」和实测延迟。

### 为什么要模型级状态（实测教训）

免费来源的限流几乎都是**按模型**算的。早期只做上游级冷却时，一个模型 429 就把整条来源拉黑，
其它 10 个还能用的模型被白白丢掉，表现为「额度没用完却报错」。
改成模型级之后，池子实际可用容量提升数倍，且用户完全无感。

## 7. 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 健康检查 |
| GET | `/v1/models` | 模型列表（含别名、就绪状态） |
| GET | `/v1/models/{id}` | 单个模型 |
| POST | `/v1/chat/completions` | OpenAI chat，支持 `stream` 原样透传 SSE 与工具调用 |
| POST | `/v1/messages` | Anthropic Messages（流式/非流式、tool_use/tool_result 双向转换） |
| POST | `/v1/messages/count_tokens` | 估算 token |
| POST | `/v1/responses` | 最小 Responses API 兼容层 |
| GET/POST | `/admin/api/*` | 面板与管理接口（overview/config/upstream/key/discover/alias/test/apply/settings） |

## 8. 目录结构

```
QuchenAI-API/
├─ bin/qai.mjs          CLI 入口（serve/status/models/test/apply/add-key/discover/probe/install-plugin/selftest）
├─ src/core.mjs         配置、路径、上游模板（匿名源 + 自有凭证模板）、密钥池、用量
├─ src/gateway.mjs      模型发现、候选路由、上游调用、推理预算判定
├─ src/probe.mjs        逐个模型真实探测，筛出当前可跑的免费模型
├─ src/anthropic.mjs    Anthropic ⇄ OpenAI 协议转换（含 SSE）
├─ src/server.mjs       HTTP 服务、管理 API、调度与容错
├─ src/apply.mjs        一键写 DSH / 环境变量 / 接入指南
├─ src/install.mjs      插件安装（junction + bundles）
├─ web/index.html       管理面板（单文件，无构建）
├─ scripts/             装配脚本（bootstrap-upstreams / tune-aliases）
└─ tests/               协议、故障转移、验收、扫描、凭据采集

dsh-quchenai/           DSH 插件包
├─ index.js             自动拉起 + 心跳 + qai_* 工具
├─ cordis.patch.yml     bundle patch
└─ package.json
```

## 9. 自检

```bash
node bin/qai.mjs selftest          # 临时端口跑通 health/models/chat
node tests/protocol.test.mjs       # 真实上游：流式、工具调用、Anthropic 双协议
node tests/failover.test.mjs       # 假上游矩阵：429/500/假成功、key 冷却、排队放行
node tests/dsh-config.test.mjs     # 用 DSH 官方 schema 校验写入的 provider 段
node tests/acceptance.mjs          # 全量验收：14 别名 + 26 免费模型 + 5 协议
```

最近一次全量验收（2026-11-30）：

| 组 | 结果 |
| --- | --- |
| 别名（客户端实际请求的名字） | **14/14 通过**，最慢 5.0s |
| Kilo 匿名免费 | **11/11 通过** |
| OVH 匿名免费 | 全部通过（探测期触发 IP 限速，冷却后恢复） |
| 双协议/流式/工具/预算自愈 | **5/5 通过** |
| 故障转移 | **7/7 通过** |
| DSH provider 段 schema | 通过，40 个模型条目，**0 个来自付费凭证** |

## 10. 数据与安全

- 全部状态在 `~/.dsh/quchenai/`：`config.json`、`usage.jsonl`、`qai.log`、`backup/`
- **默认配置里没有任何上游带 key**；你手动加进去的 key 只存本机明文，勿外传
- 网关默认只监听 `127.0.0.1`；改成 `0.0.0.0` 对外暴露前请先设置 `requireKey: true`
- 写入 DSH 前自动备份；`cordis.patch.yml` 只增改 `quchenai` 段，不动其他 provider
- 面板里可一键轮换 client key

## License

MIT
