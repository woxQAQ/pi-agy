# pi-agy

在 Pi 里使用本机 Antigravity CLI（`agy`）提供的模型。插件注册 `agy` provider，沿用 `agy login` 的登录状态。运行时只依赖 Pi 和 `PATH` 中的 `agy`，无需额外配置 API Key。

## 使用

已在 Pi 1.10.0 和 agy 1.6.1 上验证。在项目根目录使用 Nushell 临时加载插件，先确认账号可用的模型 ID。

```nu
agy models
pi -e . --list-models agy
pi -e . --model agy/gemini-4-neon:low
```

如果 `agy models` 提示未登录，先运行 `agy login`。以 `pi -e . --list-models agy` 列出的模型 ID 为准。同一模型的推理档位合并显示，例如 `gemini-4-neon-low` 和 `gemini-4-neon-high` 都归入 `agy/gemini-4-neon`。在 Pi 里按 `Shift+Tab` 切换可用档位，命令行可用 `:high` 或 `--thinking high` 指定。

要让后续 Pi 会话自动加载这个目录，可以在项目根目录安装本地包。Pi 直接引用该目录。

```nu
pi install ($env.PWD)
pi --model agy/gemini-4-neon --thinking low -p '只回复你好'
```

在交互模式下用 `/model` 搜索 `agy`。模型列表首次从 `agy models` 获取，在 Pi 配置目录的 `cache/pi-agy.json` 中缓存一小时。启动时刷新失败会保留旧列表。登录或切换账号后用 `/agy-refresh` 立即更新。`--offline` 只影响启动时的模型发现，生成回复仍需联网。

## 请求与工具

每次模型调用都启动独立的 `agy` 进程。临时目录内的专用 agent 只包含固定的协议说明，关闭默认工具和斜杠命令展开。插件核对 `init` 返回的 agent、模型和 `strict` 权限模式后，通过标准输入发送 JSON，其中 `system`、`tools` 和 `messages` 分别包含 Pi 的系统提示、工具定义和对话历史。`agy` 将整个请求作为一条用户消息接收，由专用 agent 按字段解释各角色。正常结束、报错和取消时都会清理临时目录。`agy` 自身仍可能按其设置保存会话和日志。

```mermaid
sequenceDiagram
    participant P as Pi
    participant E as pi-agy
    participant A as agy CLI
    P->>E: 系统提示、可用工具和消息
    E->>A: 启动专用 agent，校验后发送完整请求
    alt 请求工具
        A-->>E: 带本轮标记的 JSON
        E-->>P: toolCall
        P->>P: 校验参数并执行工具
        P->>E: 带 toolResult 的下一轮历史
    else 文本回复
        A-->>E: step_update 和 result
        E-->>P: 文本增量和 token 用量
    end
```

工具调用通过提示约定实现。只有整条回复以本轮标记开头、后接单个合法 JSON 对象且工具名在当前列表中时，插件才会向 Pi 提交调用。模型可能偏离格式。每轮最多调用一个工具，读取一次文件再回答需要两次模型调用。

如果模型误用原生函数调用，且 `agy` 明确报告当前 Pi 工具为 `unknown tool`，插件会等待同一轮后续的文本回复，最多容许一次这样的失败。插件不会把原生调用参数转交 Pi。只有模型重新生成符合上述格式的请求，Pi 才会执行工具。原生工具已执行、权限被拒或执行状态不明时，插件会报错停止。

## 限制

- 只支持文本输入，含图片的消息或工具结果会报错。历史会跳过模型内部思考内容。
- `agy models` 仅提供 ID 和名称。Pi 使用 128000 的上下文窗口和 16384 的最大输出作为估计值。实际限制由上游决定。token 用量来自 `agy`，价格未知时费用显示为 0。
- 实测 `agy 1.6.1` 会在约 192,000 字节处截断包装后的输入。插件为 CLI 预留空间，将请求 JSON 限制在 184,000 个 UTF-8 字节内。超限时按时间顺序将旧工具输出替换为省略提示，保留调用记录、所有用户消息和末尾整批工具结果。原始 Pi 会话不变。如果仍然超过限制，插件返回 `request_too_large`，可用 `/compact` 压缩历史或缩短当前输入。
- 每轮重发历史会增加延迟和 token 消耗。默认每次调用超时为 5 分钟，Pi 提供的正数 `timeoutMs` 优先。上游限流时 `agy` 可能在内部重试，可在 Pi 中取消。

## 排查 429

`RESOURCE_EXHAUSTED (code 429)` 表示上游拒绝了这次请求。即使登录有效、`agy usage` 显示还有额度，也可能出现此错误。先核对额度和报错里的具体模型 ID，再用相同档位直接调用 `agy` 对照。只有 CLI 明确提示认证失败时才需要重新登录。

## 开发

```nu
bun install --frozen-lockfile
bun run check
bun test
```

集成测试在独立的 Pi 配置目录内启动真实 `pi`，通过 `test/fixtures/agy` 模拟 CLI，无需登录或消耗模型额度。
