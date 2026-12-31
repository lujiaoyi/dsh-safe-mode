# DSH Safe Mode · 安全模式

> 给 DeepSeek Harness 的插件系安全网：插件报错时自动进入安全模式，隔离故障插件、读取日志、分诊并尝试安全修复；只有验证恢复后才会重新启用，屡次失败则隔离并生成报告。

## 它解决什么问题

一个第三方插件在启动或运行时失败，可能会让设置页/工具/服务出现一连串报错，甚至拖累你手动排查。安全模式是一个 Host 侧看门狗插件：它监听 Cordis 日志与 fiber 状态，自动把问题收敛到单个插件，不影响其他功能。

## 工作流程

1. **观察**：致命错误日志、导入失败日志或 `FAILED` fiber 会被匹配到对应的插件条目。
2. **隔离**：进入安全模式，通过 Plugin Manager 禁用故障插件（改动会持久化到 profile 配置）。默认跳过 `@deepseek-ai/*` 核心插件。
3. **分诊**：把错误归类为 `config` / `import` / `syntax` / `code` / `conflict` / `transient` / `unknown`，并截取最近的错误日志。
4. **修复**：配置类错误会通过 Config Editor 把该插件的用户配置行重置为继承默认值；随后重新启用。其他错误按 `backoffMs` 退避重试，最多 `maxAttempts` 次。
5. **验证**：每次重新启用后观察 `verifyMs`；期间若出现失败 fiber、导入失败或新的致命错误，立即判定本次尝试失败。
6. **隔离区**：全部尝试失败后保持禁用，记录冷却期 `cooldownMs`，并写一份 Markdown 事故报告。
7. **恢复**：验证通过则标记 `resolved`；所有事故都结束后自动退出安全模式。修好插件后可用 `safe_mode_retry` 手动重试。

## 安装

要求：DSH `^0.4.0-rc.2`，Node.js `>=22.19.0`。纯 Host 插件，无需构建。

1. 克隆本仓库（或下载源码目录）。
2. 在 DSH 中让 Agent 用 Plugin Manager 安装本地 bundle（目录需包含 `package.json` 与 `cordis.patch.yml`），或通过你常用的插件安装面板安装该本地目录。
3. 安装后确认 `dsh-safe-mode` 条目已启用；如提示需要重启，重启 DSH 即可生效。

## 工具

插件注册了三个工具，你可以直接让 Agent 调用：

| 工具 | 作用 |
| --- | --- |
| `safe_mode_status` | 查看安全模式开关、事故列表与最近错误摘要（JSON）。 |
| `safe_mode_scan` | 立即扫描 loader 的 fiber 与最近错误日志，返回新发现的问题。 |
| `safe_mode_retry`（`plugin`） | 清除某个插件的隔离冷却并重新走一轮修复，`plugin` 可填条目 id 或包名。 |

常用对话：

- “看看安全模式现在什么状态”
- “扫描一下有没有报错的插件”
- “插件 xxx 我修好了，帮我重试启用”

## 状态与报告

- 状态文件：`<stateDir>/state.json`，默认 `<profile 目录>/safe-mode/`。
- 事故报告：`<stateDir>/reports/<entry-id>.md`，在插件被隔离或受保护无法禁用时生成。
- 报告包含：插件条目、错误分类、首次/最近失败时间、错误与日志摘录、尝试记录、已执行动作、处置建议。

## 配置

所有字段均可选，写在 profile patch 中 `dsh-safe-mode` 插件行的 `config` 下。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。 |
| `monitorOfficial` | `false` | 是否也监控 `@deepseek-ai/*` 核心插件。 |
| `include` / `exclude` | `[]` | 按包名或条目 id 过滤（支持 `*` 通配）。 |
| `stateDir` | `<profile>/safe-mode` | 状态与报告目录。 |
| `maxAttempts` | `2` | 每轮修复最多尝试次数。 |
| `backoffMs` | `[1000, 3000]` | 每次尝试前等待的退避时间（毫秒）。 |
| `verifyMs` | `2500` | 重新启用后的观察窗口（毫秒）。 |
| `cooldownMs` | `300000` | 隔离冷却时间；期间用户重新启用会被再次隔离而不自动重试。 |
| `debounceMs` | `300` | 合并突发错误日志的防抖时间。 |
| `scanIntervalMs` | `15000` | 周期健康扫描间隔，`0` 关闭。 |
| `initialScanDelayMs` | `1500` | 启动后首次扫描延迟。 |
| `ignoreTransientErrors` | `true` | 插件仍存活时忽略网络/超时类瞬时错误。 |
| `errorThreshold` | `1` | `errorWindowMs` 内达到多少次致命日志才触发。 |
| `errorWindowMs` | `60000` | 错误计数窗口。 |
| `maxLogEntries` | `50` | 每个事故保留的错误日志条数上限。 |

## 安全边界

- 默认绝不触碰 `@deepseek-ai/*` 核心插件；可通过 `include` 精确放行或 `monitorOfficial` 全局开启。
- 从不直接编辑 profile 文件，只调用 `pluginManager` / `configEditor` 的服务接口；禁用和重置会按 DSH 的持久化规则生效。
- 只做两类自动修复：重置配置行、重新启用重试。不自动重装、升级、改代码或删除插件。
- 被 Plugin Manager 拒绝禁用的受保护插件会标为 `blocked` 并写报告，不会强行动作。
- 导入失败往往没有 fiber，因此额外从 loader 错误日志识别。
- 已加载模块有缓存：如果修复方式是改插件源码，请先重启/重载 DSH 让新代码生效，再执行 `safe_mode_retry`。

## 开发与测试

```bash
node test/safe-mode.test.mjs
# 常规环境也可用：npm test
```

测试使用内建的 Fake World，覆盖：瞬时错误忽略、致命日志隔离+修复、配置 fiber 重置、导入失败识别、持续失败隔离与报告、手动重试恢复、冷却期重新启用、重启后遗留事故处理、自身/核心/排除规则。

更详细的设计说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## License

MIT
