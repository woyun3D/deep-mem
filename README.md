# deep-mem

Claude Code 自动记忆工具 — 零依赖，兼容 DeepSeek / Anthropic API。

每次工具调用后，后台 AI 自动判断是否值得记忆，生成结构化记录。新会话启动时自动写入上下文，让 Claude Code 不再"失忆"。

## 特性

- **零依赖** — 仅需 Node.js 22+，内置 SQLite + fetch
- **自动记录** — 每次工具调用后 AI 自动分析，无需手动"记住"
- **智能过滤** — 自动跳过读文件、调试打印等机械操作，只保留有价值的信息
- **上下文注入** — 新会话自动将历史记忆写入 CLAUDE.md
- **Web 查看器** — 内置页面，`localhost:37779` 直接查看所有记忆
- **跨平台** — Windows / macOS / Linux

## 快速开始

```bash
# 1. 安装
node install.cjs

# 2. 按提示输入 API Key（DeepSeek 或 Anthropic）
# 3. 完成！打开浏览器查看
open http://localhost:37779
```

安装脚本自动完成：创建目录 → 写入配置 → 复制程序 → 配置 Claude Code hooks → 启动后台服务。

## 效果

安装后，每次在 Claude Code 中操作，AI 会在后台分析并记录。下一段对话开始时，Claude Code 自动获得之前的记忆上下文。

**查看页面** `http://localhost:37779`：

- 左侧 "观察记录" — AI 生成的每条结构化记忆
- 右侧 "会话总结" — 每个会话的总结摘要
- 每条记录含：操作概括、用户意图、关键知识点、重要性标记

## 前置条件

- Node.js 22 或更高版本
- DeepSeek API key（[申请地址](https://platform.deepseek.com/api_keys)）或 Anthropic API key

## 手动管理

```bash
# 启动后台服务
node ~/.deep-mem/memory-worker.cjs

# 查看统计
curl http://localhost:37779/api/stats

# 输出当前项目的记忆上下文
node ~/.deep-mem/memory-worker.cjs --context
```

## 配置

配置文件位于 `~/.deep-mem/config.json`：

```json
{
  "apiKey": "sk-xxx",
  "baseUrl": "https://api.deepseek.com/anthropic",
  "model": "deepseek-v4-pro",
  "port": "37779"
}
```

同样支持环境变量（优先级更高）：

| 环境变量 | 说明 |
|----------|------|
| `ANTHROPIC_API_KEY` | API 密钥 |
| `ANTHROPIC_BASE_URL` | API 地址 |
| `ANTHROPIC_MODEL` | 模型名称 |
| `DEEP_MEM_PORT` | 服务端口 |

## 工作原理

```
Claude Code hooks (PostToolUse)
       │  每次工具调用后
       ▼  HTTP POST JSON
┌─────────────────────────┐
│  memory-worker.cjs       │  localhost:37779
│  Node 22 内置 sqlite     │
│       + fetch            │
└────────┬────────────────┘
         │  调用 AI API
         ▼
  DeepSeek / Anthropic
  返回 JSON 结构化分析
         │
         ▼
  SQLite 数据库
  (自动过滤低价值操作)
         │
         ▼  SessionStart
  CLAUDE.md ← 记忆上下文
  (下次会话自动读取)
```

每条工具调用经 AI 分析后，判定重要性：

- **0 分** — 不记录（读文件、临时调试等）
- **1 分** — 值得注意
- **2 分** — 重要（配置变更、关键决策、bug 修复等）

## 项目结构

```
deep-mem/
├── memory-worker.cjs   # 主程序（HTTP 服务 + AI 处理 + 查看页面）
├── install.cjs          # 安装脚本
└── README.md
```

## License

MIT
