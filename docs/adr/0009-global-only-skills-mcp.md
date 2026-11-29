# ADR-0009：技能与 MCP 全局化（移除工作区级 / 会话级，MCP 归官方 mcp-manager）

- 状态：已采纳（2026-11-29）
- 版本：3.0.0
- 取代：2.1.3 的自造 \`$DSH_HOME/mcps\` 全局账本与 root Loader 挂载；0.11.x 的工作区 \`.mcp.json\` 挂载层；技能工作区/会话分层。

## 背景：病根是「多真源 + 删除只碰一处」

用户报告「在面板删掉若干 MCP，重启 DSH 后全部回来」。逐条核对源码与现场后，确认 MCP 至少有四条加载通路：

1. 自造全局账本 \`~/.dsh/mcps/<name>/mcp.json\`，启动时 \`hydrateGlobalMcpServers\` 挂回 root Loader（\`mcp-status.ts\`）。
2. profile patch 里的静态 host 行（如 web 的 \`mcp-anysearch\`）：\`removePatchEntry\` 只删内存 Loader，不改 patch，重启从 patch 回插。
3. 工作区 \`<ws>/.mcp.json\`：\`installWorkspaceMounts\` 每个 \`agent/created\` 都 \`agent.ctx.plugin(...)\` 重挂，且**没有删除路由**，永远回来。
4. 预设 \`config.plugins\` 的 mcp-client 行。

现场实测同时有 **3 个 \`codegraph serve --mcp\` 进程**在跑，坐实重复挂载。更关键的是：官方 DSH 文档对 \`.mcp.json\`、\`mcpServers\`、\`mcps\` **零命中**（\`docs/subsystems/mcp.zh.md:24\` 要求把服务器配成 Cordis 组合里的 \`@deepseek-ai/dsh-mcp-client\` 行）；这两套目录都是本插件自造。官方「全局 MCP」= \`@deepseek-ai/dsh-mcp-manager\` 的 volatile \`config.servers\`（Settings→ConfigEditor 落 profile \`cordis.patch.yml\`）。

技能侧同类：物理删除只 \`rm\` 掉 \`~/.dsh/skills\` 的软链，真实内容在 \`~/.aivault/skills\`，重同步/重装即复活；bundled/office/插件技能根本删不掉。

## 目标 / 非目标

**目标**
- 删除语义跨重启可靠：单真源 + 删除即从真源移除。
- 技能与 MCP 只保留 **全局 + preset** 两层；移除 **workspace** 与 **session（当前会话）** 全部处理。
- 全局 MCP 落到官方 mcp-manager 的 \`config.servers\`。
- 技能删除加「墓碑」，堵外部重同步复活。

**非目标**
- 不改 DSH 源码（仍纯插件）。
- 不删除 preset 层能力（预设 MCP 行、预设技能开关、遮蔽、工具级启停、apply-all 保留）。

## 决策

- **D1 作用域**：技能与 MCP 只保留 global + preset；移除 workspace（项目 \`.mcp.json\`、（\`<ws>/.dsh|.agents/skills\`）与 session（最新会话取数、每会话挂载）。提示词 tab 的 \`/session\` 只读视图一并下线（ADR-0008 记为死代码）。
- **D2 全局 MCP 真源**：\`ctx.mcpManager\` 的 \`config.servers\`；经 \`ctx.settings.mutate\`（或 configEditor）整表写回 profile \`cordis.patch.yml\`（当前 profile）。删除 = 从 \`servers\` 移除；继承（bundle 自带）项不可移除，只能 \`enabled:false\`。
- **D3 硬依赖**：缺 \`mcpManager\` 的 profile，MCP 全局板块不挂并显式告警；绝不回退自造账本。
- **D4 存量迁移**：一次性把 \`~/.dsh/mcps\` 与 profile patch 静态全局 mcp-client 行并入 \`config.servers\`（同名去重），随后删除 \`~/.dsh/mcps\` 与静态 insert 行；工作区 \`.mcp.json\` 与 workspace 账本直接移除、不提升为全局。
- **D5 技能全局化**：面板只列/管全局来源（user-dsh、user-agents、bundled、runtime）；关闭 = 全局 mask（DB，重启保留，不改 SKILL.md）；删除 = 真实目录可写才物理删（软链解析）+ 写全局 hidden 墓碑；workspace 两根不管理但标注内核仍加载。
- **D6 preset 层保留**：预设 MCP 行走 \`config.plugins\`；预设技能开关、预设遮蔽、工具级启停、apply-all 全保留。

## 后果

- 面板不再有「工作区级 / 跟随当前会话」入口；显示集合与注入集合更一致。
- 全局 MCP 的持久化由 DSH 官方链路负责，删除后重启不复活。
- 迁移后 \`~/.dsh/mcps\` 与项目 \`.mcp.json\` 不再被读取。

## 验证与反例

任一成立即判定失败：
1. 删除任一全局 MCP 后重启仍被加载。
2. 项目 \`<ws>/.mcp.json\` 仍被每会话挂载。
3. 全局 MCP 仍写 \`~/.dsh/mcps\` 或 root Loader。
4. 关闭技能后外部重同步回来即恢复可见（墓碑失效）。
