# ADR-0008：显示真值 = 注入真值（工具域），以及双闸接管

- 状态：已采纳（2026-11-23）
- 版本：2.3.0
- 修订：ADR-0006 D1（同源真值的数据源选错）、ADR-0006 D6（PTC 折叠的建模方式）
- 依赖：ADR-0002（名字 + 来源）、ADR-0005、ADR-0006、ADR-0007（面板 = 请求真值的**目标**仍成立，只是实现方式被本 ADR 替换）

## 背景：病根不是数字，是"显示与注入没有共用一条真值"

用户报告"界面显示 63 个工具、实际只注入 56 个"。逐个核对后发现 **63 与 56 都不是任何一段代码的产物**，而是两个**不同作用域的集合**被并排显示后的差值：

- 显示侧 = `toolSchemasOf(agent, mergeGlobal=true)`，即 `schemas(agent) ∪ schemas(global)`（`vendor/prompt-customizer/index.js:2009, 1288-1315`）；
- 注入侧 = `executor.describe(definitions(agent, toolSet)).schemas`（宿主 `packages/core/tools/src/index.ts:113-117`）。

两者从来没有在任何一处被比对过。ADR-0006 立下的不变式"面板 = 请求真值"在实现上**退化成了"面板 = 另一份自己算的视图"**。

四个具体背离（均有行号证据）：

1. **`mergeGlobal` 把 agent 已经 restrict 掉的工具又加回显示**（`index.js:1313`）。插件自己的注释在 `index.js:1291` 写明"agent scope 不合并全局，否则检测不到被 restrict 掉的工具"，但 `:2009` 传了 `true`。
2. **`/session` 端点从未被客户端调用**。`grep -rn "/session" src/client/` 为零命中；`buildSessionPreview`（`index.js:2266-2276`）用的是 `mergeGlobal=false` 的正确口径，却是死代码。
3. **PTC 折叠下显示是"塌缩前"的视图**。`buildPreview` 从不产出"模型实际收到"的列表；`PreviewPane.tsx:95-96` 打印的 `tools.length / registryTotal` 两侧都来自塌缩前目录，而真实请求只有 1 个 `run_code`。
4. **`masked-ptc` 是死代码**。服务端自 `index.js:2033-2039` 起不再发 `maskedByPtc`/`ptcCollapsed`（并被 `index.js:1816-1830` 白名单丢弃），客户端 `tool-pool.ts:34,46-48` 与 `ToolsPane.tsx:490-498` 的三个分支永不可达。

## 目标 / 非目标

**目标**

- **显示集合必须由"注入所用的同一次调用"派生**，且逐条可比对。
- 每一行都必须回答"可见性由谁决定、本插件能不能改"。
- 本插件能改的，关掉就**真的关掉**（模型收不到签名）。

**非目标**

- 不把工具域与提示词域耦合（见 D5）。
- 不改宿主源码（用户已定：只改插件自身的 vendor + src）。
- 不追求"未注册的工具也要显示"（用户已定：未注册的不显示）。

## 决策

### D1 显示集合 = describe 剪枝后的集合

面板显示的"模型可见"集合一律取 `ctx.tools.schemas(agent, toolSet)` 经 `executor.describe()` 之后、再经本插件剪枝的结果。任何额外并集（`schemas(global)`）、任何"补扫"、任何历史名单回填都**不得**进入显示集合。

`mergeGlobal=true` 在显示路径上作废。

### D2 双闸接管：restrict + describe 剪枝

宿主契约的限制（已验证）：

- `tools.restrict()` **只作用于继承的全局层**。`packages/core/tools/src/index.ts:219-225` 里 agent 作用域的 `own.tools` 被 `visible.set()` **无条件放行**，`restrictableNames` 只收集 inherited。所以对 agent 自注册的工具（dsh-ops 的 `ops_*`、MCP 工具等）`restrict` 无效，硬调会抛 `unknown global tool`。
- `run_code` 是保留名，`restrict` 与 `register` 都**显式拒绝**命名它（`:176-178`, `:140-143`）。

因此采用两闸：

- **闸一（restrict）**：全局层工具按阶段 `exclude` 走 `agent.ctx.tools.restrict({deny})`，真从 SDK 绑定与目录里移除。沿用 `tool-visibility.js` 现有实现。
- **闸二（describe 剪枝）**：本插件**已经**包裹了 `systemPrompt.assemble`（`index.js:643-663`）。在该环节把 `executor.describe(...).schemas` 按同一份名单剪掉。这一闸与工具的注册作用域无关，是 agent 自注册工具唯一真正"删签名"的手段。

`tools/pre-execute` 名字门禁保留为**执行期**第三道闸（拦调用），与剪枝同时生效。

### D3 降级：拿不到 toolSet 就只显剪完的结果

插件拿不到 `modelSelection` / `signal`，无法复刻宿主每步的 `tools.resolve()` 准入（`when` 准入门、entitlements）。因此：

- **不**把"注册视图"冒充成"注入真值"，**不**在降级时补算一个近似值，**不**加"可能还差几条"的模糊声明。
- 显示 = 本插件名单剪完之后的结果。用户口径："就显我们剪完的结果"。

### D4 未注册的工具不显示

因插件开关关闭、注册期 `when` 准入门未通过、或无活动会话而**从未注册**的工具，不进显示集合，也不额外解释。

这与"外部遮蔽"是**不同**的失败方式，但两者都**不应**出现在主列表里；外部决定的若仍可见于注册视图，则以只读形式呈现，绝不给勾选框。

### D5 工具定义与提示词段分离（互不相干）

- **工具定义**（名称、`description`、JSON Schema）= 由工具面板管，落点在 `tools.exclude/add` 与双闸。
- **工具提示词段**（`tool:<name>` / `tool:<group>`）= 由提示词面板管，落点在 `sections*` 名单。

关掉一个工具**不碰**它的提示词段；关掉一个提示词段**不碰**工具。`vendor/prompt-customizer/tool-prompt-map.js` 开篇已写明该映射"是 UI / inventory 的展示元数据，不参与运行时过滤"——本 ADR 确认并强化该边界。

> 注：PTC 折叠下"关工具"仍按本 ADR D2 剪签名 + 运行时拒绝，**不**连带关闭提示词段。此前讨论中"PTC 反选 = 不注入对应段"的表述与 D5 冲突，以 D5 为准。

### D6 PTC 折叠的显示

- `run_code` 是唯一传输通道，**锁定常驻**，不可隐藏。
- 被折叠的工具**保留可勾选**（因为 D2 的 describe 剪枝能真实改变 SDK 绑定），但必须显式标注"PTC 绑定内可用"，且**绝不**声称在模型的函数表里。
- 显示集合与注入集合都按塌缩后的形态计算（PTC 下注入集合恒为 1 个 `run_code`，除非剪枝介入）。

## 后果

- 面板显示的数量**会下降**——这是修正，不是回归。显示的每一行都应能对应到注入集合里的一行。
- `masked-ptc` 若保留，必须由服务端真实发出；否则按死代码删除，不留不可达分支。
- 需要一条"显示 == 注入"的总断言用例兜底，四个不变式各一条红用例先红后绿。

## 验证与反例

以下任一成立即判定实现失败：

1. 显示集合 ≠ `describe` 剪枝后的集合（逐条比对，非计数比对）。
2. PTC 下注入只有 `run_code`，而面板把塌缩前目录当作"模型可见"呈现。
3. agent 自注册的外部工具在面板上可勾选、勾了却改不了注入集合。
4. 关掉工具连带影响了它的 `tool:*` 提示词段（违反 D5）。
