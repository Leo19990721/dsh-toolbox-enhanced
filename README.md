# Toolbox Enhanced

配合社区原版 [dsh-toolbox-ui](https://github.com/Imzl-zl/dsh-toolbox-ui) 使用的独立增强插件。原版负责 MCP、技能、工具管理和检查更新；本插件保留设置页风格、上方侧栏的「工具箱」（英文界面为「Toolbox」）入口、既有 MCP 启动超时和工具权限规则。

## 安装

0.1.14 在 DSH 0.3.0-rc.5 隔离宿主搭配 `dsh-toolbox-ui` 1.16.1 验证，支持官方会话检索插件的独立查询引擎。增强包沿用原版的宿主版本要求。原版 ToolSearch 退化时，增强为原生注册表恢复按需加载，PTC 注册表保持原样。设 `DSH_MCP_TOOL_SEARCH=off` 或 `toolLoading.mode: all-resident` 可恢复全量常驻。工作区连接仍由原版管理，工具定义按作用域读取。

先在 DSH 插件管理器确认社区原版已启用，再从本仓库 [Releases](https://github.com/Leo19990721/dsh-toolbox-enhanced/releases) 下载 `.tgz`，安装该文件的绝对路径。也可直接填写 Release 的安装包下载 URL。

升级时安装新版本的同名包 `@local/dsh-toolbox-enhanced`，保留各台电脑的 MCP 配置。管理器返回“需要重启”时，先结束正在执行的任务再重启 DSH。停用增强可恢复原版组件；不要同时启用旧 `@local/dsh-toolbox-native`。

自定义技能根目录自动使用当前 DSH 数据目录下的 `skills/user`，不包含作者电脑路径或技能文件。安装包不携带账号、密钥、会话或 MCP 连接配置。保持既有的 `native-toolbox-user` provider 标识，方便从旧版本升级。

## 中文片段检索

仅 DSH 0.3.0-rc.5 的原生 `session_event_search` 启用。指定已挂载的 `session_id`，查询须含汉字且不超过 96 个 UTF-16 单元。补查只取 `current` 上真人输入、模型回复的可见文本块，保留原生授权、当前步骤边界、时间过滤、结果上限和超时。

- **小会话（≤256 条事件）**：可省略两端序号。原生全文检索无结果时才补查。
- **长会话**：必须同时指定两端序号（含首尾最多 256 条）、`surfaces: ["current"]`、`event_types` 仅选 `user/message`、`assistant/message` 中的一种或两种。例如：

```json
{"session_id":"目标会话ID","query":"中文片段","seq_from":36980,"seq_to":36999,"surfaces":["current"],"event_types":["user/message","assistant/message"]}
```

长会话按序号返回字面命中，跳过全库索引重建，标题取在线投影（缺失时 `untitled`）。超过 65,536 个可见节点、4,096 个内容块或 1,048,576 个正文单元时停止并报错。冷会话没有安全的限窗投影入口，沿用原生搜索，中文子串仍可能漏查。其他查询也沿用原生搜索，可能触发全库索引同步。

## 使用范围

增强继续使用原版的窗口大小、管理操作和社区更新提示。原版升级后需要重新验证适配；未识别的面板结构保留原样。0.1.9 起，增强在插件范围内按「无损往返或安全阻止」原则处理 `startupTimeoutMs` 与 `!!js` 表达式：
- 全局层：`exportGlobalJson`、`previewImport`、`importJson`、`add` 在具备宿主原生原子写入（`@deepseek-ai/dsh-atomic-write`）与组合热应用（`@deepseek-ai/dsh-app-boot`，当存在 `profileContext` 时）的条件下单次原子往返 `startupTimeoutMs`；缺少原生原子/组合能力或无法定位 `cordis.patch.yml` 时在写入前直接拒绝，绝不降级裸写或丢字段。0.1.2 起的既有全局 `update` 编辑保护保持不变：拒绝通过工具箱编辑带 `startupTimeoutMs` 的连接并提示改用 DSH 原生配置编辑。
- 项目层（`.dsh/mcp.json`）：仅校验已注册工作区后才读取配置。只读导出（`exportWorkspaceJson`）无损保留 `startupTimeoutMs`，项目挂载期通过 Cordis `internal/config` 扩展点补回原版 `toMcpClientConfig` 丢弃的 `startupTimeoutMs`。凡涉及 `startupTimeoutMs` 的项目写入、导入、编辑、复制或改写（含目标文件已含 `startupTimeoutMs`），因原版内部写入队列未开放合并点，增强在写入前直接拒绝并提示直接编辑 `.dsh/mcp.json`，杜绝二次补写损坏配置；不含 `startupTimeoutMs` 的普通项目操作完整保持原版路径。
- 表达式保护：遇到整容器 `!!js`（`env`、`headers`、`args`、`reconnect`）、非字符串控制字段 `!!js` 或不可无损往返的表达式时，导出与导入均明确拒绝（`TOOLBOX_UNSAFE_EXPRESSION_ROUNDTRIP`）且绝不修改原件。

权限规则覆盖 `playwright`、`playwright-chrome`、`leo-env`、`knowledge` 四个同名工具来源：`playwright`、`playwright-chrome` 在只读模式下禁止，在工作区读写模式下要求原生审批，在完全权限下放行；`leo-env` 按白名单控制，高权限工具（`url_ssh`、`url_ssh_restore`、`pm2_control`）仅允许在完全权限下使用并需副作用审批（`pm2_control` 的只读查询 `list`/`jlist` 除外）；`knowledge` 仅放行 4 项只读检索工具，未列入白名单的工具一律拒绝。增强不会创建这些 MCP 连接，也不修改 DSH 默认权限或自动升级原版。

## 开发

用 Node.js 24 和 pnpm，依次运行 `pnpm install --frozen-lockfile --ignore-scripts`、`pnpm build`、`pnpm test`。便携单测使用锁定的原版 1.12.1；实装集成测试用 `DSH_TEST_TOOLBOX_MANIFEST` 指向社区原版 1.16.1 的包清单。

Windows 的 `pwsh -NoProfile -File scripts/pack.ps1` 会构建、测试，检查归档文件并在 `.local-install` 生成版本包和 SHA-256。加 `-InstalledRuntime` 会使用 `DSH_INSTALL_DIR` 和 `DSH_NODE_EXECUTABLE` 所指的已安装 DSH 再验证版本门禁、Host 共存和客户端槽位；测试只用项目依赖和自己创建的临时配置。它不读取或修改当前 DSH 配置，不启动浏览器。`-NodePath`、`-PnpmPath` 可显式指定已有工具。

正式发布在本仓库 GitHub Releases 附上 `.tgz` 和校验文件，通过 DSH 插件管理器安装。

原代码来源及 MIT 许可见 [NOTICE](./NOTICE) 和 [LICENSE](./LICENSE)。本项目独立维护。
