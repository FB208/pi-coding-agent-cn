# 环境变量

Pi 以三种方式使用环境变量：

- 诸如 `PI_OFFLINE` 的变量用于配置 Pi 进程。
- Pi 会设置 `PI_CODING_AGENT`，使子进程能够检测自己正在 Pi 内运行。
- 由 LLM 调用的 Bash 工具所执行的命令会收到描述当前会话的 `PI_*` 变量。

Provider API 密钥变量单独记录在[提供商](providers.md#environment-variables-or-auth-file)中。

## 进程标记

CLI 和 RPC 入口会设置 `PI_CODING_AGENT=true`。子进程会继承该变量，并可用它检测自己正在 Pi 内运行。它不属于特定会话；通过 SDK 嵌入 Pi 时不会自动设置。

## Bash 工具会话环境

Bash 工具执行的命令会收到当前 Pi 会话状态：

| 变量 | 说明 |
|----------|-------------|
| `PI_SESSION_ID` | 当前会话 ID |
| `PI_SESSION_FILE` | 当前会话 JSONL 文件的绝对路径；临时会话中不设置 |
| `PI_PROVIDER` | 当前选择的模型 Provider |
| `PI_MODEL` | 当前选择的模型 ID |
| `PI_REASONING_LEVEL` | 当前生效的推理级别：`off`、`minimal`、`low`、`medium`、`high`、`xhigh` 或 `max` |

这些值在每条命令启动时解析。因此，切换模型或更改推理级别后，无需重启 Pi，下一条 Bash 命令即可获得新值。`PI_PROVIDER` 和 `PI_MODEL` 标识所选择的 Pi 模型，而不是路由器可能在内部选择的其他上游模型。

当被询问正在运行哪个模型或 Provider 时，请检查这些变量，不要根据系统提示词进行推断：

```bash
printf '%s/%s\n' "$PI_PROVIDER" "$PI_MODEL"
printf 'reasoning=%s session=%s\n' "$PI_REASONING_LEVEL" "$PI_SESSION_ID"
```

如果会话是持久化的，可以直接检查会话文件：

```bash
if [ -n "$PI_SESSION_FILE" ]; then
  tail -n 1 "$PI_SESSION_FILE"
fi
```

这些变量会注入到可由 LLM 调用的 Bash 工具中，不会注入到用户输入的 `!` 或 `!!` 命令中。

### 自定义 Bash 工具

使用 `createBashTool()` 创建的 Bash 工具注册到 Pi 后，默认会公开会话环境。注入发生在 `spawnHook` 之前，因此钩子会通过 `ctx.env` 接收这些变量：

```typescript
const bashTool = createBashTool(cwd, {
  spawnHook: (ctx) => ({
    ...ctx,
    env: { ...ctx.env, CI: "1" },
  }),
});
```

可独立于 Spawn 钩子禁用会话元数据：

```typescript
const bashTool = createBashTool(cwd, {
  exposeSessionEnvironment: false,
  spawnHook: (ctx) => ctx,
});
```

禁用后，Pi 会移除这些变量继承到的值，避免嵌套 Pi 进程暴露过时的父会话元数据。

## Pi 进程配置

以下变量由 Pi 自身读取：

| 变量 | 说明 |
|----------|-------------|
| `PI_CODING_AGENT_DIR` | 覆盖配置目录；默认为 `~/.pi/agent` |
| `PI_CODING_AGENT_SESSION_DIR` | 覆盖会话存储目录；其优先级低于 `--session-dir` |
| `PI_PACKAGE_DIR` | 覆盖包目录，适用于 Nix/Guix 存储路径 |
| `PI_OFFLINE` | 禁用启动时的网络操作，包括更新检查、包更新和安装/更新遥测 |
| `PI_SKIP_VERSION_CHECK` | 禁用对 `pi.dev` 最新版本接口的请求 |
| `PI_TELEMETRY` | 覆盖安装/更新遥测和 Provider 归因标头：`1`/`true`/`yes` 或 `0`/`false`/`no` |
| `PI_CACHE_RETENTION` | 在 Provider 支持时设为 `long`，使用延长的提示词缓存 |
| `PI_SHARE_VIEWER_URL` | 覆盖基础 URL，供此命令使用：`/share` |
| `PI_HARDWARE_CURSOR` | 设为 `1` 以显示硬件光标；参阅[终端设置](terminal-setup.md) |
| `VISUAL`、`EDITOR` | 未设置 `externalEditor` 时使用的外部编辑器回退项 |
| `HTTP_PROXY`、`HTTPS_PROXY` | 代理出站 HTTP 请求 |

诸如 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY` 的 Provider 凭据和云 Provider 配置列在[提供商](providers.md#environment-variables-or-auth-file)中。
