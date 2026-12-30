# Toolbox Enhanced 0.1.16

- 在原版已提供原生工具发现时，沿用原版的检索、权限与加载策略。热启前已存在的会话也按该策略收窄声明；没有待加载工具时撤回检索入口。原版卸载后已有会话继续使用独立检索。
- 兼容以默认环境主目录标识的工作区，保留旧版目录授权；侧栏快捷入口跟随原版面板的注册与卸载。
- 在 DSH 0.4.0-rc.2 的隔离宿主验证社区版 2.4.2，保留 1.16.1 旧适配与无原版回归。使用 257 个模拟 MCP 工具验证模型实际声明、按名检索和执行。

# Toolbox Enhanced 0.1.15

- 原版缺席时独立按需加载原生工具，原版服务恢复后自动交还。支持精确查找、关键词、分页、会话隔离和近期使用淘汰。
- 增加实装宿主回归，覆盖 257 个延迟工具、运行中撤权、原版热切换及卸载。保留原有审批和工具授权。

# Toolbox Enhanced 0.1.14

- 修复 Desktop 官方检索插件独立挂载 SQLite 时窄窗查询仍走全库索引的问题。按原生工具自身作用域核对引擎和会话存储，保留工作区授权及当前步骤边界。

# Toolbox Enhanced 0.1.13

- 仅在 DSH 0.3.0-rc.5 原生工具中补查中文片段。小会话优先全文检索；长活会话显式限定当前正文和序号窗口时，按窗读取，避开全库索引重建。冷会话及其他版本沿用原生搜索。详见[调用示例](README.md#中文片段检索)。
- 隔离宿主覆盖 37,000 条事件、工作区授权、正文边界、取消、超时、卸载和冷会话降级。

# Toolbox Enhanced 0.1.10

- 适配 DSH 0.3.0-rc.1 原生工具注册表。社区原版 1.16.1 和 1.16.4 在新版上能加载，但读取列表会因 `ctx.tools.schemas` 不存在而失败。增强仅在原版工具箱网关内按作用域读取 `getAll`，使用宿主的 `projectToolSchema` 返回独立的参数快照，卸载即撤销。
- 兼容 React 19 的面板 `ref`，保留 React 18 的原版引用和焦点处理；集成测试覆盖两代客户端的 SlotCore 加载及注册恢复。
- 在 DSH 0.2.2-rc.5、0.3.0-rc.1 上分别使用社区原版 1.16.1、1.16.4 回归。未连接真实 MCP，也未操作桌面。社区版的会话级 ToolSearch 不在网关适配范围内，0.3.0-rc.1 上仍可能退化。建议保留已有的 `toolLoading.mode: all-resident`，或仅对本次启动设置 `DSH_MCP_TOOL_SEARCH=off`，保留权限审批和会话门控，详见 [安装说明](README.md#安装)。

# Toolbox Enhanced 0.1.9

- 修复 `lib/local-policy.js` 权限漏覆盖：为 `playwright-chrome` 补齐与 `playwright` 完全一致的权限限制（只读及未知非可写模式禁止、工作区读写弹窗审批、完全权限放行）；恢复 `leo-env` 10 项工具白名单、非完全权限拦截及副作用审批（保留 `pm2_control` `list`/`jlist` 只读豁免），恢复 `knowledge` 4 项只读工具白名单，防止未登记工具被额外放权。
- 按「无损往返或安全阻止」原则收紧插件范围内 MCP 配置往返：
  - 全局层 `exportGlobalJson`、`previewImport`、`importJson`、`add` 支持 `startupTimeoutMs` 单次原子往返；强制复用实装 `@deepseek-ai/dsh-atomic-write` 与（当存在 `profileContext` 时的）`@deepseek-ai/dsh-app-boot`，缺少 `cordis.patch.yml`、原子写锁或组合 API 时在写入前明确拒绝，不降级裸写、不回退丢字段，热应用失败时原子回滚。
  - 项目层先校验已注册工作区再读取配置；只读 `exportWorkspaceJson` 无损保留 `startupTimeoutMs`，运行时通过 Cordis `internal/config` 扩展点补回原版 `toMcpClientConfig` 丢弃的 `startupTimeoutMs`。凡涉及 `startupTimeoutMs` 的项目写操作（含已有文件含 `startupTimeoutMs`）均在写入前明确拒绝（`TOOLBOX_WORKSPACE_STARTUP_TIMEOUT_UNSUPPORTED`）且不改原件，避免不安全的二次补写；不含 `startupTimeoutMs` 的普通项目操作继续走原版路径。
- 修复整容器及不可安全往返 `!!js` 表达式损坏问题：导出与导入前拦截整容器 `!!js`（`env`、`headers`、`args`、`reconnect`）及不可安全往返的表达式，避免原版 `specToMcpEntry` 将 `env` 拆成单字符或静默丢弃 `args`；明确拒绝（`TOOLBOX_UNSAFE_EXPRESSION_ROUNDTRIP`）且绝不修改原件。
- 保持既有全局 `update` 编辑保护（`TOOLBOX_STARTUP_TIMEOUT_EDIT_UNSUPPORTED`）及原版 RPC / 客户端契约，卸载增强可完整恢复原版方法及事件钩子。

本版在 DSH 0.2.2-rc.5 上搭配实装社区原版 `dsh-toolbox-ui@1.16.1` 及本地原版 `1.12.0`，通过隔离 Host 集成、导入导出往返、失败零改动回归、权限矩阵、客户端槽位注册/卸载及归档包体检测试。

# Toolbox Enhanced 0.1.8

- 移除 `lib/local-policy.js` 中遗留的个人旧环境 `leo-env` 硬编码规则，保持策略完全通用（仅保留 Playwright 在只读模式下禁止、工作区读写下弹窗审批）。

# Toolbox Enhanced 0.1.7

- 「工作区读写（`workspace-write`）」模式下允许使用 Playwright 浏览器 MCP（通过 DSH 原生审批弹窗确认），不再硬拦截；只读模式继续禁止浏览器 MCP。
- 移除对 `knowledge` MCP 工具名的硬编码白名单，避免未来新增知识库工具被误拦。
- 工具箱弹窗左上角标题与无障碍标签统一跟随本地化文案（中文「工具箱」/ 英文 `Toolbox`），与侧边栏保持一致。

# Toolbox Enhanced 0.1.6

- 将增强包的 `dsh-toolbox-ui` peer 版本要求改为 `*`。仍需启用社区原版；增强包不按原版版本号拦截，原版自己的 DSH 要求不变，未测试的组合不保证兼容。
- 保留原有适配检查：不改造未识别的面板结构，不包装原版未提供的 Host 方法。带 `startupTimeoutMs` 的 MCP 连接仍在写入前拒绝通过工具箱保存，可改用 DSH 原生配置编辑；导出仍保留启动超时，权限规则不变。

本版在 DSH 0.2.2-rc.5 上分别搭配原工具箱 1.12.1、1.14.0，通过隔离 Host 集成、客户端槽位注册与卸载测试，验证了中英文侧栏名称。未在实际界面验证点击、主题和焦点。

请保持原版工具箱启用，通过 DSH 原生插件管理器安装本版 `.tgz`。管理器提示需要重启时先结束任务；不要同时启用旧 `@local/dsh-toolbox-native`。账号、MCP 配置和技能文件不随安装包分发。
