# Toolbox Enhanced

配合社区原版 [dsh-toolbox-ui](https://github.com/Imzl-zl/dsh-toolbox-ui) 使用的独立增强插件。原版负责 MCP、技能、工具管理和检查更新；本插件保留设置页风格、上方侧栏的「工具箱」（英文界面为「Toolbox」）入口、既有 MCP 启动超时和工具权限规则。

## 安装

0.1.12 优化 DSH 0.3.0-rc.4 配合社区原版 1.16.1 的兼容层。批量导入预检只解析一次配置；ToolSearch 守卫按名称实时核对当前授权，动态段完整时跳过历史回放。仅查看列表时保留参数校验，打开详情时再复制参数。启动超时保护、手动停用和原版接管策略不变。

0.1.11 在 DSH 0.3.0-rc.1 的隔离 Host 上搭配社区原版 `dsh-toolbox-ui` 1.16.1 验证了服务器列表、工具详情、配置往返、客户端槽位以及原生工具注册表的按需 ToolSearch（0.2.2-rc.5 历史兼容与 1.12.0 基线保持原路径不变，本版未在旧版宿主上重复执行新增 0.3.0+ ToolSearch 实装用例）。增强包不限制 DSH 版本，仍须满足社区原版的要求：社区原版当前的 `engines.dsh` 为 `>=0.2.1-rc.5 <0.3.0`，预发布版可加载，正式版仍取决于原版清单。

**0.3.0-rc.1 ToolSearch 适配（0.1.11 新增）：** 当检测到 0.3.0+ 工具注册表（仅有 `tools.getAll` 而无旧版 `definitions`/`schemas`）且社区原版 ToolSearch 退化为 `legacy (assumed)` 时，增强在不拷贝原版代码、不修改全局 `ctx.tools` 或 `agent.ctx` 的前提下，将原版 `tool-search-runtime` 桥接到原生工具注册表的 `ToolStep`、`system-prompt/assemble` 与 `systemUpdates`，使 `toolLoading.mode: recommended` 及逐工具 `deferred` 策略、目录/能力提示段、`tool_search` 搜索加载（含远程执行宿主）与守卫自愈真正生效。该桥接仅针对原生工具注册表；PTC 根注册表（`dsh-tool-registry-ptc`，其公开契约仅暴露 `run_code` 而非程序绑定）会自动旁路而非按需延迟。未来社区原版原生支持 0.3.0+ 后，桥接会自动退让；需要临时回退全量常驻时，仍可设 `DSH_MCP_TOOL_SEARCH=off` 或将 `toolLoading.mode` 切回 `all-resident`。停用增强可完整恢复 `systemPrompt.assemble`、`updateToolSearchSettings`、原版 ToolSearch 运行时及原版读取逻辑，并自动退役动态提示段。

工作区 MCP 沿用社区原版的连接管理和会话投射。增强对原版网关的直接读取和 RPC 调用都按宿主作用域取定义，保留定义身份，面板详情仅提供参数快照。同名项目工具不会登记为全局工具，断开一个项目不影响另一个。停用增强恢复原版读取逻辑，不会代替原版拆除它仍在持有的连接；在 0.3.0-rc.1 上，原版未适配的工具视图可能再次不可用。

先在 DSH 插件管理器确认社区原版已启用，再从本仓库 [Releases](https://github.com/Leo19990721/dsh-toolbox-enhanced/releases) 下载 `.tgz`，安装该文件的绝对路径。也可直接填写 Release 的安装包下载 URL。

升级时安装新版本的同名包 `@local/dsh-toolbox-enhanced`，保留各台电脑的 MCP 配置。管理器返回“需要重启”时，先结束正在执行的任务再重启 DSH。停用增强可恢复原版组件；不要同时启用旧 `@local/dsh-toolbox-native`。

自定义技能根目录自动使用当前 DSH 数据目录下的 `skills/user`，不包含作者电脑路径或技能文件。安装包不携带账号、密钥、会话或 MCP 连接配置。保持既有的 `native-toolbox-user` provider 标识，方便从旧版本升级。

## 使用范围

增强继续使用原版的窗口大小、管理操作和社区更新提示。原版升级后需要重新验证适配；未识别的面板结构保留原样。0.1.9 起，增强在插件范围内按「无损往返或安全阻止」原则处理 `startupTimeoutMs` 与 `!!js` 表达式：
- 全局层：`exportGlobalJson`、`previewImport`、`importJson`、`add` 在具备宿主原生原子写入（`@deepseek-ai/dsh-atomic-write`）与组合热应用（`@deepseek-ai/dsh-app-boot`，当存在 `profileContext` 时）的条件下单次原子往返 `startupTimeoutMs`；缺少原生原子/组合能力或无法定位 `cordis.patch.yml` 时在写入前直接拒绝，绝不降级裸写或丢字段。0.1.2 起的既有全局 `update` 编辑保护保持不变：拒绝通过工具箱编辑带 `startupTimeoutMs` 的连接并提示改用 DSH 原生配置编辑。
- 项目层（`.dsh/mcp.json`）：仅校验已注册工作区后才读取配置。只读导出（`exportWorkspaceJson`）无损保留 `startupTimeoutMs`，项目挂载期通过 Cordis `internal/config` 扩展点补回原版 `toMcpClientConfig` 丢弃的 `startupTimeoutMs`。凡涉及 `startupTimeoutMs` 的项目写入、导入、编辑、复制或改写（含目标文件已含 `startupTimeoutMs`），因原版内部写入队列未开放合并点，增强在写入前直接拒绝并提示直接编辑 `.dsh/mcp.json`，杜绝二次补写损坏配置；不含 `startupTimeoutMs` 的普通项目操作完整保持原版路径。
- 表达式保护：遇到整容器 `!!js`（`env`、`headers`、`args`、`reconnect`）、非字符串控制字段 `!!js` 或不可无损往返的表达式时，导出与导入均明确拒绝（`TOOLBOX_UNSAFE_EXPRESSION_ROUNDTRIP`）且绝不修改原件。

权限规则覆盖 `playwright`、`playwright-chrome`、`leo-env`、`knowledge` 四个同名工具来源：`playwright`、`playwright-chrome` 在只读模式下禁止，在工作区读写模式下要求原生审批，在完全权限下放行；`leo-env` 按白名单控制，高权限工具（`url_ssh`、`url_ssh_restore`、`pm2_control`）仅允许在完全权限下使用并需副作用审批（`pm2_control` 的只读查询 `list`/`jlist` 除外）；`knowledge` 仅放行 4 项只读检索工具，未列入白名单的工具一律拒绝。增强不会创建这些 MCP 连接，也不修改 DSH 默认权限或自动升级原版。

## 开发

用 Node.js 24 和 pnpm，依次运行 `pnpm install --frozen-lockfile --ignore-scripts`、`pnpm build`、`pnpm test`。便携单测使用锁定的原版 1.12.0；在 DSH 0.3.0-rc.1 上运行实装集成测试时，用 `DSH_TEST_TOOLBOX_MANIFEST` 指向已安装的社区原版 1.16.1+ 包清单。

Windows 的 `pwsh -NoProfile -File scripts/pack.ps1` 会构建、测试，检查归档文件并在 `.local-install` 生成版本包和 SHA-256。加 `-InstalledRuntime` 会使用 `DSH_INSTALL_DIR` 和 `DSH_NODE_EXECUTABLE` 所指的已安装 DSH 再验证版本门禁、Host 共存和客户端槽位；测试只用项目依赖和自己创建的临时配置。它不读取或修改当前 DSH 配置，不启动浏览器。`-NodePath`、`-PnpmPath` 可显式指定已有工具。

正式发布在本仓库 GitHub Releases 附上 `.tgz` 和校验文件，通过 DSH 插件管理器安装。

原代码来源及 MIT 许可见 [NOTICE](./NOTICE) 和 [LICENSE](./LICENSE)。本项目独立维护。
