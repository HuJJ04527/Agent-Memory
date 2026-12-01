# Agent Memory

跨 Agent 的本地记忆层：每次对话按窗口落成 Markdown，候选碎片等你确认后才整合为全局长期记忆。全部离线，不联网、不上传。

当前版本 **0.3.0**：原生支持 **WorkBuddy** 与 **DeepSeek Harness** 两个宿主，其余客户端走 hooks 或 MCP。

## 一、为什么不是「一个插件装遍所有软件」

各家的扩展面根本不兼容：WorkBuddy 用 `plugin.json → hooks.json` 的 `SessionStart` / `Stop`，Claude Code 用 settings 里的 `Stop`，Cursor 用 `stop` + `beforeSubmitPrompt`，Gemini CLI 用 `AfterAgent`，而 DeepSeek Harness 压根没有 hooks —— 它是 cordis 插件容器，扩展点是 `ctx.systemPrompt` / `ctx.tools` / `session/event`。

所以本项目拆成**一个核心 + 多个 harness**：

```
       ┌───────────── 统一存储（同一份 Markdown）─────────────┐
WorkBuddy ──┤ 插件：SessionStart 注入 / Stop 落盘              │
DeepSeek  ──┤ cordis 插件：提示词段 + 5 个工具 + turn/end 落盘 │
Claude    ──┤ Stop + transcript                               │
Cursor    ──┤ 三段缓冲（beforeSubmitPrompt / afterAgentResponse / stop）
Gemini    ──┤ AfterAgent（prompt + prompt_response）           │
MCP       ──┤ 任何支持 MCP 的客户端（Cline / Windsurf / Continue）
       └──────────────────────────────────────────────────────┘
```

存储与抽取只有一套：`scripts/core/ingest.mjs`（落盘）、`scripts/core/tools.mjs`（工具语义）、`scripts/lib/*`（存储细节）。各 harness 只做「宿主字段 → 统一消息格式」的翻译。

## 二、宿主支持矩阵

| 宿主 | 自动捕获 | 召回注入 | 接入口 |
|---|---|---|---|
| **WorkBuddy** | ✅ `Stop` | ✅ `SessionStart` | 插件 `plugin.json` + `hooks/hooks.json` |
| **DeepSeek Harness** | ✅ `turn/end` 事件 | ✅ 系统提示词段 | cordis 插件 `scripts/adapters/dsh-plugin.mjs` |
| Claude Code | ✅ `Stop` | ✅ `SessionStart` | `install.mjs --host claude` |
| Cursor | ✅ 三段缓冲 | ✅ `sessionStart` | `install.mjs --host cursor` |
| Gemini CLI | ✅ `AfterAgent` | ⚠️ 咨询性 | `install.mjs --host gemini` |
| Cline / Windsurf / Continue / Codex | ❌ 无钩子 | ❌ | MCP + 规则文件要求每轮调 `memory_capture` |

说明白一点：**「自动」只在有生命周期的宿主里成立**。没有钩子的客户端靠 MCP 工具 + 指令约束，属于「模型愿意调用才有」的半自动。

## 三、两类文件

| 文件 | 位置 | 写入者 | 内容 |
|---|---|---|---|
| 窗口记忆 | `~/.workbuddy/memory-agent/windows/<标题>__<会话id8>.memory.md` | harness 每轮自动追加 | 对话流水（带时间戳）+ 待确认候选 |
| 全局记忆 | `~/.workbuddy/memory-agent/MEMORY.md` | 只在用户确认编号后 | 画像 / 长期要求 / 偏好 / 关键决策 |

两个宿主共用同一个目录与同一份 `MEMORY.md`，这是「跨 Agent」的实际含义。目录可用环境变量 `AGENT_MEMORY_HOME` 改。

## 四、安装

```bash
# WorkBuddy：生成本地插件市场（之后在插件页一键装）
node scripts/install.mjs --host workbuddy

# DeepSeek Harness：部署 cordis 插件并写入 profile 补丁层
node scripts/install.mjs --host deepseek

# 其他宿主
node scripts/install.mjs --host claude,cursor,gemini --with-mcp

# 全部 + 卸载
node scripts/install.mjs --host all --with-mcp
node scripts/install.mjs --uninstall --host all
```

### WorkBuddy

`install.mjs` 会把插件打成一个本地市场：

```
~/.workbuddy/plugins/marketplaces/agent-memory-local/
  .codebuddy-plugin/marketplace.json
  plugins/agent-memory/{.codebuddy-plugin/plugin.json, hooks/, skills/, scripts/}
```

然后：**插件页 → 「+」→ 填入上面这个目录 → 安装 `agent-memory` → 重启 WorkBuddy**。
同时 `~/.workbuddy/settings.json` 也会写入同等的 `Stop` / `SessionStart` hooks，两条路互为兜底，重复触发由消息 id 去重。

### DeepSeek Harness

dsh 的 profile 是「组合包 + 用户补丁层」，没有 hooks。安装器做两件事：

1. 把 `scripts/` 整套部署到 `~/.dsh/profiles/desktop/agent-memory/`（自包含，仓库挪位置也不影响已装好的宿主）
2. 在 `~/.dsh/profiles/desktop/cordis.patch.yml` 追加一条 insert：

```yaml
- insert:
    - id: agent-memory
      name: ./agent-memory/index.js
      config:
        injectMemory: true
        capture: true
        tools: true
```

改配置前会备份 `cordis.patch.yml.bak-<时间戳>`；`--uninstall --host deepseek` 会同时删掉插件目录与补丁条目。重启 DeepSeek Harness 生效（启用 HMR 的 profile 会热加载）。

插件只依赖 Node 内置模块，**不 import 任何 `@deepseek-ai/*` 包** —— 第三方插件装在 profile 下，那些包只在宿主进程的 asar 里可解析，静态 import 会直接加载失败。

### 自检

```bash
node scripts/doctor.mjs
```

看到「最近一次 Hook：… · 5s 前 · 成功」才算真的生效。钩子失败是静默放行的，没有心跳就是没生效。

`doctor` 还会打印最近几条 Hook 流水（`~/.workbuddy/memory-agent/logs/hooks.log`），心跳只保留最后一次，排查历史要看这里。

### Windows / WorkBuddy 上实测到的两个坑

1. **WorkBuddy 不通过 stdin 传 hook 参数**，它把会话标识放在环境变量里（`CLAUDE_SESSION_ID`、`CODEBUDDY_SESSION_ID`，另有 `CLAUDE_PROJECT_DIR`）。只读 stdin 的适配器会拿到空 payload，表现为「Hook 明明执行了，窗口文件却一直不更新」。
2. 因此 `turn-end.mjs` 的取数顺序是：**stdin 的 `transcript_path` → 环境变量会话 ID 定位 `~/.workbuddy/projects/*/<sid>.jsonl` → 扫描最近 30 分钟写入的记录**。三级兜底，任何一级成功都能落盘；`AGENT_MEMORY_PROJECTS` 可覆盖会话记录根目录。

原始输入会留一份在 `logs/raw/`（只留最近 20 份），宿主改协议时可据此快速适配。

## 五、MCP 工具

| 工具 | 作用 | 会不会写全局记忆 |
|---|---|---|
| `memory_recall` | 读取已确认的长期记忆 | 否 |
| `memory_capture` | 写入当前会话窗口记忆 + 抽候选 | 否 |
| `memory_pending` | 列出候选 | 否 |
| `memory_integrate` | 按编号写入全局记忆 | **是（需用户点名）** |
| `memory_search` | 跨窗口 + 全局检索 | 否 |

这 5 个工具在 DeepSeek Harness 里是以**原生工具**注册的（`ctx.tools.register`），在 MCP 客户端里是同一套实现（`scripts/core/tools.mjs`），行为一致。

无钩子的客户端在其规则文件（`.clinerules` / `.windsurfrules` / `.continuerules`）里加一句：

> 每轮回复结束后调用 `memory_capture`；开始新任务前调用 `memory_recall`；整合前必须让用户确认编号。

## 六、命令

```bash
node scripts/pending.mjs --status pending      # 待确认候选
node scripts/integrate.mjs --ids C-0001,C-0003 # 整合
node scripts/integrate.mjs --drop C-0002       # 忽略
node scripts/doctor.mjs                        # 自检
node tests/selftest.mjs                        # 存储层单测（21 项）
node tests/adapter-test.mjs                    # 多宿主适配测试（13 项）
node tests/dsh-plugin-test.mjs                 # DeepSeek Harness 插件测试（22 项）
```

## 七、实现要点

- **幂等**：按消息 id 去重（上限 400），同一个 `Stop` / `turn/end` 触发多次不会重复写。
- **原子写 + 目录锁**：临时文件 + rename；多客户端同时写同一目录时串行化。
- **会话命名**：有真实标题就用（WorkBuddy 的 `aiTitle`、dsh 的 `session/title`），没有就用首条用户发言前 20 字；标题变化后文件跟随改名。dsh 只喂增量消息，所以插件自己记住「首轮发言」当兜底标题，避免每轮改名。
- **不污染上下文**：剥掉 `<system-reminder>` 等宿主注入块，避免把规则文件内容抄进记忆再递归注入。
- **失败不阻断**：hooks 统一 `exit 0`；dsh 插件里的异常只写心跳，绝不把宿主的一轮对话搞挂。
- **Cursor 三段式**：单个钩子拿不到完整一轮，用 `beforeSubmitPrompt → afterAgentResponse → stop` 缓冲合并。
- **dsh 增量落盘**：按 `session.seq` 记住游标，`turn/end` 时只取新事件，长会话不会每轮全量重扫。

## 八、已知限制

1. 候选抽取是关键词规则，会有漏抽和噪音；确认步骤就是为它兜底。
2. Gemini CLI 的 hooks 仍是实验性功能，`SessionStart` 注入属咨询性，主要靠 `AfterAgent` 落盘。
3. Cursor 在 Windows 上存在 stdin UTF-8 损坏的已知问题（已显式 `setEncoding('utf8')` 缓解），若出现乱码需开启系统 UTF-8 支持。
4. 明文存储：聊天里出现过的密钥、证件号会一并落盘，脱敏开关尚未实现。
5. dsh 插件按 `session.id` 前缀去重（`session-` 已剥掉），跨 profile 同名会话建议只用一个 profile。
6. 升级插件后需要重跑 `install.mjs`：已部署的副本是拷贝，不是软链。

## 九、目录

```
.codebuddy-plugin/plugin.json   WorkBuddy 插件清单
hooks/hooks.json                WorkBuddy SessionStart / Stop
skills/agent-memory/SKILL.md    让 Agent 知道怎么查/整合记忆
scripts/
  core/ingest.mjs               宿主无关的落盘入口
  core/tools.mjs                5 个工具的统一实现（MCP 与 dsh 共用）
  lib/{paths,store,transcript}.mjs
  adapters/turn-end.mjs         hooks 侧「一轮结束」适配
  adapters/session-start.mjs    hooks 侧「会话开始」注入
  adapters/dsh-plugin.mjs       DeepSeek Harness cordis 插件
  mcp-server.mjs                stdio MCP server
  install.mjs                   多宿主安装器
  doctor.mjs                    心跳自检
tests/                          21 + 13 + 22 项
```
