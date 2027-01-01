<p align="center"><img src="./assets/logo/dsh-baton.svg" width="96" alt="dsh-baton logo"></p>

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/hero-dark.gif"><img src="./assets/readme/zh/hero.gif" width="100%" alt="dsh-baton：让 Claude Code、Codex 或 Antigravity 把接力棒交给 DeepSeek Harness，界面实时可见，跑完那一刻就交回给你"></picture>
</p>

<p align="center">
  <a href="README.md"><img src="https://img.shields.io/badge/English-8B95A5?style=for-the-badge" alt="English"></a>
  <img src="https://img.shields.io/badge/%E4%B8%AD%E6%96%87-2563EB?style=for-the-badge" alt="中文">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-baton-host"><img src="https://img.shields.io/npm/v/dsh-baton-host?label=dsh-baton-host&color=CB3837" alt="npm version"></a>
  <img src="https://img.shields.io/badge/macOS-%E6%94%AF%E6%8C%81-000000?logo=apple&logoColor=white" alt="macOS 支持">
  <a href="WINDOWS.md"><img src="https://img.shields.io/badge/Windows-%E8%AF%B4%E6%98%8E-0078D4" alt="Windows 说明"></a>
  <img src="https://img.shields.io/badge/Node.js-%E4%B8%8D%E7%94%A8%E8%A3%85-5FA04E?logo=nodedotjs&logoColor=white" alt="不用装 Node.js">
  <img src="https://img.shields.io/badge/%E4%BE%9D%E8%B5%96-%E9%9B%B6-2EA44F" alt="零依赖">
  <a href="LICENSE"><img src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-MIT-DFB317" alt="MIT 许可证"></a>
  <a href="https://glama.ai/mcp/servers/JialaoLiu/dsh-baton"><img src="https://glama.ai/mcp/servers/JialaoLiu/dsh-baton/badges/score.svg" alt="dsh-baton MCP server on Glama"></a>
</p>

<p align="center"><a href="#快速上手"><b>快速上手</b></a> &nbsp;·&nbsp; <a href="#看它跑"><b>看它跑</b></a> &nbsp;·&nbsp; <a href="#和其他做法的区别"><b>和其他做法的区别</b></a> &nbsp;·&nbsp; <a href="#token-用量实测"><b>Token 用量</b></a> &nbsp;·&nbsp; <a href="#工作原理"><b>工作原理</b></a> &nbsp;·&nbsp; <a href="#工具"><b>工具</b></a> &nbsp;·&nbsp; <a href="#安全与限制"><b>安全</b></a></p>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/clients-dark.svg"><img src="./assets/readme/zh/clients.svg" width="100%" alt="已支持 Claude Code、Codex 和 Antigravity。它们发到 Harness 的消息分别标着由 Claude、由 ChatGPT、由 Antigravity 从另一个聊天发送。"></picture></p>

<br>

把 Claude Code、Codex 或 Antigravity 的编码任务交给本机的 DeepSeek Harness：任务在 Harness 界面里实时跑，跑完主 Agent 收到一次结果，带回改了哪些文件、项目自己的测试结果，以及逐条需求对照表。

- **看得见、能插话**：任务在 Harness 界面里实时跑，你随时能插话；每条消息都写明来自哪个对话（“由 Claude 从〔对话名〕发来”），点名字就能跳回去（Antigravity 只能打开软件）。Harness 中途提问时，主 Agent 把问题转给你。
- **省额度**：Codex 长任务占 ChatGPT Plus 5 小时额度，从 86% 降到 16%（GPT-6 Astra，看板案例）。其他数字在 [Token 用量实测](#token-用量实测)。
- **不用盯**：主 Agent 等着结果、不轮询，做完就交回；几个任务同时跑时，每个做完 1 秒内就拿到。

需要 DeepSeek Harness ≥ 0.2.1-rc.2（已登录），以及 Claude Code、Codex 或 Antigravity。[快速上手 →](#快速上手)

## 这是什么

dsh-baton 是一个 MCP 服务器加一个 Harness 小插件。主 Agent 用一次工具调用把任务交给一个普通的 Harness 对话：你在界面里看着它跑，随时能插话；跑完主 Agent 只收到一次结果，不用轮询。和普通的 MCP 桥接另一个模型相比，过程看得见，证据随结果一起带回来。

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/divider-dark.svg"><img src="./assets/readme/zh/divider.svg" width="100%" alt=""></picture></p>

## 和其他做法的区别

|  | **dsh-baton** | 换模型网关 | 后台子代理 |
|---|---|---|---|
| 主 Agent 还是原来的模型 | **是** | 不是，整个对话换成另一个模型 | 是 |
| 过程看得见 | **看得见，在 Harness 界面里实时跑** | 看得见，就在当前对话里 | 主对话只拿到总结 |
| 能中途插话 | **能，在 Harness 里直接说，或由主 Agent 插队** | 能 | 通常不能 |
| 消息标明是谁发的 | **每条都标着由 ChatGPT / Claude 发送** | 只有一方 | 不需要 |
| 做完带回改动文件和测试结果 | **dsh-baton 自己列出改动文件、跑项目测试** | 没有交接这一步 | 子代理自己写的总结 |
| 提问能转给你 | **能，经主 Agent 转给你** | 直接问你 | 通常不能 |

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/divider-dark.svg"><img src="./assets/readme/zh/divider.svg" width="100%" alt=""></picture></p>

## 为什么要分工

省钱之外，分工本身也有好处：

- **先写规格，再动手**。主 Agent 先把你模糊的需求拆成明确的要求再交出去，Harness 拿到的是一份明确的规格，而不是直接转达“帮我做个 X”。
- **验收看证据**。结果带回改动文件、项目自己的测试输出和逐条需求对照；没做到的条目再发回去改，不靠一句“做完了”。
- **主对话只留决策**。几百步的读文件、改代码、跑测试都留在 Harness 对话里，主对话里只有你的需求和结论。

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/divider-dark.svg"><img src="./assets/readme/zh/divider.svg" width="100%" alt=""></picture></p>

## 快速上手

**一步装好，两步验证。**

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/install-dark.svg"><img src="./assets/readme/zh/install.svg" width="100%" alt="安装：Harness → 插件 → 添加插件 → 输入 dsh-baton-host → 安装 → 立即启用，它会为 Claude Code、Codex 和 Antigravity 注册 dsh-baton。然后验证能用：在 Claude Code、Codex 或 Antigravity 里新开一个对话（Antigravity 先重启一次；Codex 第一次会请你批准 dsh-baton 的工具），让它调用 dsh_list_workspaces，会列出你的 Harness 工作区。"></picture>
</p>

别的都不用装：不用 Node.js，也不用开终端。macOS 和 Windows 完全一样。

**安装**：在 Harness 里 **插件** → **添加插件** → 输入 `dsh-baton-host` → **安装** → **立即启用**。插件启用后会为 Claude Code、Codex 和 Antigravity 注册 dsh-baton（对所有文件夹生效），Harness 里会弹出提示。

**验证**：

① **新开对话**：在 Claude Code 或 Codex 里**新开**一个对话，之前开着的对话还看不到 dsh-baton。Antigravity 只在启动时加载 MCP，插件启用后要重启它一次。Codex 调用 MCP 工具时会请你批准，批准 `dsh-baton` 的工具即可（无人值守的 `codex exec` 加上 `--approve-for-me`）。

② **检查**：让它调用 `dsh_list_workspaces`，会列出你的 Harness 工作区。

就这些。要转交任务，在需求最后加一句“交给 DeepSeek Harness 去做”。更新、卸载、Windows，以及插件没能注册时怎么手动注册，在[后面](#安装细节)。

**刚发版就安装？** 新版本发布后大约一天内，Harness 装的是上一个版本，安装弹窗里会说明。打开插件详情页点 **更新到 x.y.z**，或者添加插件时带上版本号，比如 `dsh-baton-host@x.y.z`。

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/divider-dark.svg"><img src="./assets/readme/zh/divider.svg" width="100%" alt=""></picture></p>

## 看它跑

Codex 和 Claude 轮流往同一个 Harness 对话发消息，每条都标着是谁发的：

<p align="center">
  <img src="./assets/demos/s8-label-zh.gif" alt="Harness 对话里 Codex 和 Claude 的消息交替出现，每条上方都标着“由 ChatGPT / Claude 从另一个聊天发送”">
</p>

排队和插队：先发的任务正在跑，插队的要求进了同一轮，排队的追问等在输入框上方：

<p align="center">
  <img src="./assets/demos/s3-steer-zh.gif" alt="Harness 对话里，第一条任务正在跑，插队的要求作为同一轮的新消息出现，排队的追问显示在输入框上方的队列里">
</p>

<p align="center"><a href="docs/demos.zh-CN.md">全部演示（完整录屏）→</a></p>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/divider-dark.svg"><img src="./assets/readme/zh/divider.svg" width="100%" alt=""></picture></p>

## Token 用量实测

**一句话：大活、长活交给它**。Claude Code 连 DeepSeek 一起算，总花费少 51–78%；Codex 用 GPT-6 Astra 少 47–81%，分阶段的看板应用占 ChatGPT Plus 5 小时额度从 86.01% 降到 16.01%。

**适合转交**：大任务、长任务，以及 5 小时额度快用完的时候。每个案例、每个模型，主 Agent 自己的花费都少了 61–87%。

**三个测试案例**，都按普通用户的口吻提需求（原文可以直接点开看）：
- **案例 1 · 命令行工具**：用 Node 写一个命令行任务管理工具，零依赖，分模块，带测试。[需求原文](docs/benchmarks/token-usage-2026-10/natural/medium.md)
- **案例 2 · 任务管理网页**：Node 服务器加前端页面，REST 接口、统计、测试和 README。[需求原文](docs/benchmarks/token-usage-2026-10/natural/large.md)
- **案例 3 · 看板应用（分阶段）**：只用 Node 内置模块和原生前端的看板应用，三个阶段在同一个对话里依次给：① 主体（REST 接口、持久化、前端拖拽）；② 标签、截止日期、搜索语法、归档、撤销重做、活动日志、导入导出；③ 版本冲突检测、WIP 上限、批量操作、SSE 实时同步、统计。事先写好 55 项验收测试，两组用同一套。需求原文：[阶段 1](docs/benchmarks/token-usage-2026-10/xxl/seed/docs/phase1.md) · [阶段 2](docs/benchmarks/token-usage-2026-10/xxl/seed/docs/phase2.md) · [阶段 3](docs/benchmarks/token-usage-2026-10/xxl/seed/docs/phase3.md)

| 案例 3 | 自己做 | 转交 |
|---|---|---|
| Opus 5.5 high | 55/55，39 分钟 | 55/55，93 分钟 |
| GPT-6.1 Sol high | 55/55，18 分钟 | 55/55，101 分钟 |
| GPT-6 Astra high | 55/55，约 31 分钟 | 55/55，约 87 分钟 |

每个任务的花费，按标价计，DeepSeek V4.1 Flash 1017 按高峰价。Opus 5.5 跑在 Claude Code 里，GPT-6.1 Sol 和 GPT-6 Astra 跑在 Codex 里，推理强度都是 high：

| 案例 | 模型 | 自己做 | 转交：主 Agent | 转交：DeepSeek | 转交合计 | 合计变化 | 主 Agent 变化 |
|---|---|---|---|---|---|---|---|
| 案例 1 · 命令行工具 | Opus 5.5 high | $1.07 | $0.42 | $0.10 | $0.52 | −51.2% | −60.8% |
| | GPT-6 Astra high | $0.79 | $0.30 | $0.12 | $0.42 | −47.4% | −62.0% |
| 案例 2 · 任务管理网页 | Opus 5.5 high | $2.13 | $0.47 | $0.13 | $0.60 | −71.7% | −77.7% |
| | GPT-6 Astra high | $2.27 | $0.30 | $0.13 | $0.42 | −81.4% | −86.9% |
| 案例 3 · 看板应用（分阶段） | Opus 5.5 high | $14.18 | $2.32 | $0.84 | $3.16 | −77.7% | −83.6% |
| | GPT-6 Astra high | $8.69 | $1.62 | $0.74 | $2.35 | −72.9% | −81.4% |

Codex 占 ChatGPT Plus 5 小时额度的比例，以及主 Agent 自己的花费：

| 案例 | 模型 | 5 小时额度，自己做 → 转交 | 主 Agent 变化 |
|---|---|---|---|
| 案例 1 · 命令行工具 | GPT-6.1 Sol high | 2.08% → 0.77% | −62.9% |
| | GPT-6 Astra high | 7.83% → 2.98% | −62.0% |
| 案例 2 · 任务管理网页 | GPT-6.1 Sol high | 5.08% → 0.79% | −84.5% |
| | GPT-6 Astra high | 22.43% → 2.94% | −86.9% |
| 案例 3 · 看板应用（分阶段） | GPT-6.1 Sol high | 13.71% → 2.67% | −80.5% |
| | GPT-6 Astra high | 86.01% → 16.01% | −81.4% |

<p align="center">
  <img src="./docs/benchmarks/token-usage-2026-10/charts/cost.zh.svg" width="100%" alt="每个任务花了多少钱（美元），自己做对转交，按模型分组。Opus 5.5 high：$1.07 对 $0.52，$2.13 对 $0.60，$14.18 对 $3.16。GPT-6 Astra high：$0.79 对 $0.42，$2.27 对 $0.42，$8.69 对 $2.35">
</p>

<p align="center">
  <img src="./docs/benchmarks/token-usage-2026-10/charts/quota.zh.svg" width="100%" alt="Codex 占 ChatGPT Plus 5 小时额度，自己做对转交，按模型分组。GPT-6.1 Sol high：2.08% 对 0.77%，5.08% 对 0.79%，13.71% 对 2.67%。GPT-6 Astra high：7.83% 对 2.98%，22.43% 对 2.94%，86.01% 对 16.01%">
</p>

**更大的任务：灯塔动画**。同一份 23 项需求，一字不差，都用 GPT-6 Astra，dsh-baton 0.6.5：

| | 自己做 | 转交 |
|---|---|---|
| ChatGPT Plus 5 小时额度 | 178%–186%（跨了 3 个 5 小时窗口） | 80%–84% |
| 每周额度 | 30% | 14% |
| Codex 请求数 | 142 | 40 |
| DeepSeek 花费 | — | $4.20（按高峰价），930 步 |

自己做时，Astra 给自己打了 23/23，独立验收只有 17/23。转交后，验收的一方不是写代码的一方。

<details>
<summary>测了什么、怎么测的</summary>

- **转交组唯一的区别**，是在需求末尾多一句：交给 DeepSeek Harness 去做。
- 两组用同一个模型、同样的推理强度；每次都用同一套验收脚本检查，模型看不到这个脚本。
- 案例 1、2：每格 3 次取平均。案例 3：每格 1 次。全部通过验收，没有返工。
- 价格按标价算。DeepSeek 按高峰价；实际 DeepSeek 账单大约是这个数的 58%。
- 5 小时额度按每次运行的花费换算：GPT-6.1 Sol 每 $1 合 12.27 个百分点，GPT-6 Astra 合 9.90 个。
- Codex 的数据是用 dsh-baton 0.6.1 到 0.6.3 测的。

</details>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/divider-dark.svg"><img src="./assets/readme/zh/divider.svg" width="100%" alt=""></picture></p>

## 工作原理

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/architecture-dark.gif"><img src="./assets/readme/zh/architecture.gif" width="100%" alt="MCP 客户端通过 stdio 调用 dsh-baton-mcp，再经仅当前用户可访问的本地套接字连到 Harness 里的 dsh-baton-host 插件，插件驱动 Harness 的对话并实时显示；只有显式设置 headless 才走命令行"></picture>
</p>

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/flow-dark.gif"><img src="./assets/readme/zh/flow.gif" width="100%" alt="典型流程：新建工作区、派发任务、不轮询地等待（Claude Code 结束时被唤醒一次，Codex 每小时一次 dsh_wait，任务多长都行）、在同一个对话里续接追问"></picture>
</p>

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/comparison-dark.svg"><img src="./assets/readme/zh/comparison.svg" width="100%" alt="插件模式（默认）和手动启用的 headless 对比，两者都是 dsh-baton：只有插件模式能在 Harness 界面实时可见、续接桌面版的对话、使用桌面版智能体预设；两者都沿用桌面版登录"></picture>
</p>

**指定模型**：直接说用哪个就行，比如「交给 DeepSeek，用 V4 Pro」。`dsh_send` 会把它作为 `model`（以及 `reasoning_effort`）传过去，按 Harness 自己的模型列表匹配，所以 Harness 以后新加的模型一出现就能用。只对这个对话生效，Harness 的默认模型保持不变。`dsh_list_models` 可以看有哪些模型。

**转交默认模型**：新开的转交对话如果没点名模型，就跟随 Harness 的默认模型，而在 Harness 的模型菜单里选一次模型，默认就会跟着变。想让转交固定用一个模型，在 Harness 的 dsh-baton 插件页（插件 → dsh-baton）的**转交默认模型**里选好，推理强度也可以一起设。设一次就对 Claude Code、Codex 和 Antigravity 都生效，下一次转交就用上，不用重启。对话里点名的模型仍然优先，续接的对话保持它自己的模型。点名的名字对得上好几个供应商的模型时（比如 DeepSeek 和 WorkBuddy 插件都有 DeepSeek-V4.1-Flash），就用这里选好的那个，回复里会说明。没设的话，Harness 的默认模型和上一次新开转交时不一样时，回复里会说一句。

**智能体团队**：直接说要用就行，比如「交给 DeepSeek，用智能体团队做」。`dsh_send` 会传 `team: true`，这个对话就开着 Harness 的智能体团队协作跑（需要 Harness 0.2.2-rc.2 及以上）：lead 和队友在共享任务板上分工，都做完了才交回。`team: false` 可以再关掉。

**审批**：经 dsh-baton 转交的任务已经由 Claude Code、Codex 或 Antigravity 交代过，所以转交过程中 Harness 弹出的审批会直接放行，回复里会逐条列出放行了什么（`approvals_allowed`）。Harness「自动审查」模式拒掉的调用不会这样放行，仍在 Harness 里等你处理；设置文件读不了时，所有审批也都等你处理。插件页的**转交会话里的审批**选**交给我在 Harness 里处理**后，所有审批都等你点，回复会说这个转交在等你。

**提问**：转交过程中 Harness 向你提问时，问题会回到主 Agent，由它用自己的方式问你（它自己的问题卡片或一条消息），再把你的回答发给 Harness。你也可以直接在 Harness 窗口里回答。

**Git 工作树**：会话切到新的 Git 工作树时（Harness 的「Git 工作树」插件），证据里的 `worktrees` 会列出这个工作树的分支、提交和改动文件，检查也在那里跑。要不要合并分支由你决定。

**同时等多个任务**。一个任务拆给几个会话做时，主 Agent 全部发出去再一起等；哪个先做完就先拿到哪个，马上检查、发返修，其他的接着跑。

**带 Harness 目标的会话**。用 `/goal` 设了目标的会话会自己一轮接一轮地做；dsh-baton 等到目标停下才交回，也可以按你要的间隔汇报进度。

<details>
<summary>等待的细节：各客户端、多个任务、目标会话、中途改需求</summary>

- **Claude Code** 在后台等待任务（`dsh_send` 返回的 `wait_command`），任务结束时只被唤醒一次。
- **Antigravity** 在 macOS 和 Windows 上都这样等：在后台运行 `wait_command`，结束这一轮，任务结束时被唤醒。如果它的沙箱终端打不开 Harness 的管道，这个命令会改读 `~/.dsh-baton/host-runs` 里的运行记录文件。Antigravity 的 MCP 工具调用超过 3 分钟就会被掐断，所以在它里面 `dsh_wait` 每次最多等 170 秒。
- **Codex** 在 `dsh_wait` 里等待。插件把 Codex 对 dsh-baton 的工具超时设为一小时（`tool_timeout_sec = 3600`），所以任务多长都能等，每小时只调一次：一小时以内跑完的任务，等待只花一次模型请求，结果作为普通的工具结果回到对话里。超过 59 分钟会返回 `timed_out`，只带状态，Codex 直接再调用一次，不会去总结进度。等待中按停止会立刻停下。Codex 不会收到 `wait_command`：它的终端无法在命令结束时唤醒它，只能轮询。没有这项设置的对话每次最多等 270 秒。实测（Codex 桌面端）：28 分钟的任务只调了 1 次 `dsh_wait`；62 分钟的任务调了 2 次，第一次等满 59 分钟返回 `timed_out`，接着再等 3 分钟拿到结果；期间没有调用 `dsh_status`。
- **同时等多个任务**。一个任务拆给几个会话做时（比如接口文档、前端、后端，各在自己的 worktree 里），客户端先全部发出去，再一起等：Claude Code 给每个任务在后台各开一个 `wait_command`，Codex 调一次带 `run_ids` 的 `dsh_wait`。只要其中任何一个做完或停下来问人，这次调用就立刻返回，带上所有已经做完的（`ended`）和还在跑的（`still_running`）；客户端检查这些结果、马上发返修，再带着剩下的和返修的一起接着等。实测一个分三部分的任务：一次只等一个时，最先做完的后端晚了 2 分 53 秒才被看到；用 `run_ids` 一起等时，每个结果都在做完 1 秒内拿到。
- **带 Harness 目标的会话**。有了目标（以 `/goal` 开头的消息会设置目标），Harness 在一个回合结束后会自己开始下一轮。通过 `dsh_send` 发 `/goal 目标内容`，会用 Harness 自己的目标服务设置目标，和在 Harness 里直接输入一样，目标内容作为这次任务的消息发过去；`/goal edit 新内容` 改掉现有目标的内容。`/goal pause`、`resume`、`clear` 只能在 Harness 窗口里用，通过 dsh-baton 发会被拒绝；会话里已有未完成的目标时再发新的 `/goal` 也会被拒绝。发给这种会话的任务会一直等到目标停下，而不只是第一轮，所以一句“交给 Harness”就能拿回做完的结果；没有目标的会话照旧等待。用户要求汇报进度时（“每 10 分钟汇报一次”），客户端传 `until` 为 `turn`：距上次报告满 10 分钟（`every_minutes`）后的第一个回合结束时报告，带上这期间的每一轮。想不发消息只跟进某个会话，客户端用 `session_id` 调 `dsh_wait`（Claude Code 则在后台运行 `follow_command`）。每份报告带着自上次报告以来的每一轮（最新一轮的结尾回复（最多 1500 字），之前每一轮一行摘要和用过的工具；任何一轮的全文可以用 `dsh_read_session` 看）、文件夹里自上次报告以来改动的文件（第一份从任务开始算起）、目标状态（阶段、已开始的轮数和上限、Harness 会不会自己接着做），以及下次调用要传回的 `cursor`，所以两种方式之间切换既不会重复也不会漏掉哪一轮。两种方式在这些情况下都会立刻返回：Harness 提问（用 `dsh_answer` 加 `session_id` 回答）或等待审批；目标完成、暂停、受阻或被清除；Harness 不会自己接着做（比如 Harness 重启后，要等你按“继续”）。在 Codex 里，一次调用最多跟进 15 分钟，然后 Codex 再接着调用，所以你打的新消息最晚 15 分钟内就能被看到；这种中途返回只带目标状态和还有几轮没报告，不带各轮全文。
- **等待中想改需求**。Codex：在输入框里用**引导**发出新要求，Codex 会立刻停止等待，用 `dsh_send`（`mode` 为 `steer`）把它插进同一个 Harness 对话，改等新的任务，Harness 在同一轮里把新要求一起做完；用**排队**发的话，要等这次任务做完才会被看到。也可以先按停止再发。Claude Code：随时发就行，它在后台等待，马上就能把新要求插队转给 Harness。插队的任务和原任务同时结束，共用一份结果；排队的任务单独返回。同一个文件夹里同时跑多个任务时，结果里会标出其他任务，不会删掉别人的文件。

</details>

### 转交之后怎么验收

不用光听 DeepSeek 自己说做完了。运行前，dsh-baton 先记下文件夹里有什么；运行结束后，它会列出到底新建、修改、删除了哪些文件，并亲自跑一遍项目自己的测试（`npm test`，或者客户端在 `checks` 里给的命令）。发送时带了 `checks`，默认会请另一个只读的 DeepSeek 子智能体对照需求逐条检查，最后给一张表：哪条需求、做到没有、依据在哪个文件第几行。Claude 或 GPT 只看这些，没做到的一次性发回去改，只有表里写着「没做到」的地方才去翻代码。不用 `cwd` 指定的话，新对话就开在你当前工作的文件夹里。

<p align="center">
  <img src="./docs/benchmarks/token-usage-2026-10/charts/evidence-chain.zh.svg" width="100%" alt="一次真实转交的证据链：用户提需求，Codex 写规格和验收命令，dsh-baton 给文件夹拍快照，DeepSeek Harness 写出 11 个文件，dsh-baton 自己列出改动并跑 npm test，Codex 主动打回一处，dsh-baton 再次验收，Codex 通过，基准测试自己的验收 13/13 通过">
</p>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/divider-dark.svg"><img src="./assets/readme/zh/divider.svg" width="100%" alt=""></picture></p>

## 工具

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/tools-dark.svg"><img src="./assets/readme/zh/tools.svg" width="100%" alt="工具列表里有 10 个：列出工作区、列出对话、读取对话、列出模型、发送、状态、等待、回答、取消、dsh_call。另外 6 个不常用的，Claude Code 和 Antigravity 直接列出，Codex 里经 dsh_call 调用：新建和改名工作区、对话动态、给对话改名、修改排队消息、列出运行"></picture>
</p>

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/states-dark.gif"><img src="./assets/readme/zh/states.gif" width="100%" alt="运行状态：queued、running、waiting、completed、failed、cancelled，Harness 中途重启则为 interrupted。对话正忙时，followup 进排队栏，steer 在下一步插话；不传时跟随 Harness 设置"></picture>
</p>

需要查每个工具的具体参数和返回字段时：

<details>
<summary>完整工具说明</summary>

服务器的 MCP instructions 只有一句话；怎么转交、怎么等、怎么回答问题，都写在各个工具自己的说明里。Codex 会在每个工具的说明前面重复一遍 instructions，所以它给模型看的工具目录从约 2.43 万字符降到约 0.97 万字符。

| 工具 | 作用 |
|---|---|
| `dsh_list_workspaces` | 列出 Harness 侧边栏里的工作区 |
| `dsh_create_workspace` | Codex 里经 `dsh_call` 调用。把一个文件夹登记为工作区（文件夹不存在会先创建）；已登记的直接返回原来那个 |
| `dsh_list_sessions` | 列出对话（最新在前），带标题、目录、是否在跑和 `model`（下一次请求用的模型）；可按目录或关键字过滤。已归档的对话不会列出 |
| `dsh_list_models` | 列出 Harness 能用的模型（provider、id、名称、推理强度）和它的默认模型 |
| `dsh_read_session` | 读某个对话最近的消息和回复（含用到的工具名）；已归档的对话会带 `archived: true` |
| `dsh_send` | 发消息。带 `session_id` 续接那个对话。不带时，如果当前对话在这个文件夹里已经有一个空闲的对话，就续接它，Harness 保留之前的上下文（结果里的 `continued_session` 会说明；`new_session` 为 `true` 时新开一个）；正忙的对话不会被续接，所以并行发出的几部分仍各开一个对话。其余情况新开对话，建在 `cwd` 或 `workspace_id` 指定的位置，都不带时建在当前对话所在的文件夹（`cwd` 还不是工作区时会先登记；指定的 `cwd` 在当前对话文件夹之外也可以，结果里的 `folder_note` 会提醒）。`cwd` 在当前对话文件夹里面时，不再单独建工作区，而是进当前对话文件夹的工作区：对话开在那个文件夹，消息里写明要在哪个子文件夹工作（`work_folder`），`checks` 也在子文件夹里跑。客户端给每个对话单独建的文件夹各自共用一个工作区：Codex 没选项目的对话（Codex chats）、Claude 的 scratch 文件夹（Claude scratch）、Codex 的 worktree（Codex worktrees）、同一项目的 Claude worktree（Claude worktrees）。本来就是工作区的文件夹，或者 Git worktree，仍用它自己的工作区。`checks`：运行结束后 dsh-baton 自己跑的测试命令（见[转交之后怎么验收](#转交之后怎么验收)）。立即返回 `run_id`。Harness 里这条消息会标注「由 Claude / ChatGPT 从另一个聊天发送」。已归档的对话会被拒绝：先在 Harness 里取消归档，或新开对话。对话正忙时，`mode` 为 `followup` 会排在当前回合之后，`steer` 会插进正在跑的回合；不传时跟随 Harness 自己的设置（设置 → 繁忙时的发送行为：排队发送或插话发送），读不到设置时按 `followup`。返回里的 `mode_source` 说明用的是哪种。`model` 只在用户点名模型时传（如“DeepSeek-V4 Pro”“v4-pro”；`reasoning_effort` 同理）：按 Harness 自己的模型列表匹配，不分大小写，忽略空格、连字符和开头的 DeepSeek，所以 Harness 以后上线的模型（如 V4.1 Pro）一出现在列表里就能用；匹配不到或匹配到多个时，发送直接失败、什么都不创建，并列出可用模型（用 `provider/model` 指定其一）。模型在消息发出前设到该对话上，Harness 的默认模型会恢复原样（Harness 会把对话里选的模型同时存成默认）。不传时，续接的对话沿用它自己的模型，新对话用插件页的转交默认模型，没设就用 Harness 默认模型。返回值的 `model` 和 `model_source`（`requested`、`handover_default`、`default` 或 `session`）写明用的是哪个；转交默认模型用不上，或 Harness 的默认模型和上一次新开转交时不一样时，`model_note` 会说明。`team`（需要 Harness 0.2.2-rc.2 及以上）：`true` 在消息发出前为该对话打开智能体团队协作，`false` 关闭；Harness 版本太旧或传的是子智能体的对话时，直接拒绝、什么都不发 |
| `dsh_status` | 查看运行进度：状态、最近的文字和工具调用、最终回复；回合结束但子智能体/后台任务还在跑时给出 `waiting_on`（子智能体会一直等到结束；后台任务和提醒在回合结束后最多再等 5 分钟，之后运行算完成，并用 `left_running` 列出还在跑的任务）；中途有人在 Harness 界面里发消息时给出 `human_interjections`；被 Harness 重启打断的任务状态为 `interrupted`；以及这次运行发送时用的 `model`。用 `session_id` 代替 `run_id` 时：会话正在做什么、它的 Harness 目标，以及上一回合的回复 |
| `dsh_wait` | 等运行结束；发消息时带了 `checks` 的，结束后会附上 `evidence`（改了哪些文件、测试结果）（或者等到它停下来问人，见 `dsh_answer`）：Codex 每次最多等 3540 秒（它对 dsh-baton 的工具超时减 60 秒；没设时 270 秒），Antigravity 170 秒（它的工具调用超过 3 分钟就会被掐断），其他客户端 50 秒。没做完会带 `timed_out`，只返回状态，再调用一次即可。能在后台等待的客户端改用 `dsh_send` 返回的 `wait_command`；某个任务已经有后台 `wait_command` 在等时，`dsh_wait` 会立即返回（`waiting_in_background`），不再重复等待。`dsh_status` 只用来看一眼，不用来等待。发到带 Harness 目标的会话的任务会一直等到目标停下（要汇报进度时用 `until` 为 `turn` 和 `every_minutes`）。用 `session_id` 代替 `run_id` 时，不发任何消息，跟进这个会话的 Harness 目标（`until`、`cursor`、`every_minutes`；见“各客户端怎么等待”）。用 `run_ids` 时同时等多个任务，任何一个做完或提问就返回（`ended`、`still_running`） |
| `dsh_answer` | 把你对运行中途提问的回答发回去（Harness 的 ask_user_question）：每道题可以填选项编号或选项文字、自由填写，或者跳过；单选题填了文字就以文字为准。运行一提问，`dsh_wait` 和 `wait_command` 就立刻返回，带上题目（`needs_input`、`question`；Harness 模型推荐的选项在 `harness_suggested`），由主 Agent 问你并把你的回答发回去。你也可以直接在 Harness 窗口里回答，谁先答就算谁的 |
| `dsh_session_activity` | Codex 里经 `dsh_call` 调用。对话此刻在做什么：正在跑的回合、子智能体（任意层级）、后台任务；已归档的对话会带 `archived: true` |
| `dsh_update_queued` | Codex 里经 `dsh_call` 调用。按 `run_id` 修改还在忙碌对话队列里等待的消息：`edit` 改文字，`remove` 撤回，`steer` 立刻插进正在跑的回合。消息一旦进入对话就改不了了 |
| `dsh_card` | Codex 里经 `dsh_call` 调用。Harness 打开“个性化推荐”插件后（PTC 模式下没有卡片），回答末尾可能带一张卡片：建议创建一个页面，或建议启用一个内置插件。卡片只显示在 Harness 窗口里，所以 `dsh_wait`、`wait_command` 和 `dsh_status` 会把它作为 `card` 返回（`kind`、`title`、`brief`、`details`、`state`、`choices`），由主 Agent 问你。按你的回答，它做的就是卡片按钮做的事：`create`（用 `slot` 或 `custom_location` 换个位置）、`enable`、`not_now`、`cancel`、`undo` 或 `restore`。创建页面要几分钟，也会用掉不少 token |
| `dsh_cancel` | 按 `run_id` 或 `session_id` 停掉整个对话的工作：当前回合、子智能体、后台任务。Harness 会同时清掉队列里等待的消息，这些运行记为 `cancelled` |
| `dsh_archive_session` | Codex 里经 `dsh_call` 调用。按 ID 归档指定的空闲对话，保留记录，可在 Harness 中恢复 |
| `dsh_rename_session` | Codex 里经 `dsh_call` 调用。给对话改名 |
| `dsh_rename_workspace` | Codex 里经 `dsh_call` 调用。给工作区改名（只改侧边栏标题，不动文件夹） |
| `dsh_list_runs` | Codex 里经 `dsh_call` 调用。列出最近的运行，可按会话筛选 |
| `dsh_call` | 按名字调用任意 `dsh_*` 工具：不常用的工具（新建和重命名工作区、重命名对话、归档对话、对话动态、修改排队消息、运行列表）不再出现在工具列表里，好让每次请求更短，改由这里调用；对话的工具列表还是更新前的旧版时也用它。名字不存在时会列出所有可用工具 |

在 Codex 里后台归档一个对话，调用 `dsh_call` 时传入以下参数。

```json
{"name":"dsh_archive_session","arguments":{"session_id":"session-xxxx"}}
```

批量时把 `arguments` 换成 `{"session_ids":["session-xxxx","session-yyyy"]}`。只处理明确列出的 ID，按首次出现顺序去重。子对话需单独列出。Harness 归档时会取消该对话的置顶。单条检查 `archived`，批量逐项检查 `results`。已归档会返回 `already_archived: true`，忙碌等拒绝原因见 `error`。和在 Harness 窗口里归档一样，Harness 会清理该对话自己建的工作树，除非打开了“归档时不删除工作树”。需要宿主插件正在运行，不会启动 Harness 或取消任务。批量归档中途取消时，会在下一个对话前停下。连接中断后可用 `dsh_session_activity` 核对状态。

### 不打开 Harness，核对一次任务

任务结束时，聊天里的回复末尾会带一行由 dsh-baton 自己统计的数字，例如：*10 步 · 1 步没成功 · 改了 2 个文件 · 检查 2/2 · DSH token：新输入 20k，输出 7.6k，缓存 428k*。想细看就直接问（“哪步没成功？”“它打开过哪些网页？”），主 Agent 只去查你问的那一点。下面的 `summary` 里是同样的数字：`steps` 是用了多少次工具（PTC 模式下算 `run_code` 里面的工具，不算 `run_code` 本身）。`unsuccessful` 统计工具报错或 bash 结果末尾退出码非零的步骤，外层和没成功的内层不重复计数。没成功的步骤若在同轮用相同工具和参数再次调用成功，`later_ok` 给出对应编号。grep 没找到也可能计入，需看具体结果。`files` 和 `checks` 来自 Baton 的文件快照和检查，快照截断或有同时改动时可能不准。

`tokens` 取消息到达到该轮结束的 Harness 会话用量差，分新输入、输出、缓存（读和写）。独立子会话不计入。排队、插话等情况可能包含别的工作，标为 `shared`，不要跨单相加。缺数据时为 null。目标跑了多轮时，只算首轮（`first_round_only`）。

所有客户端都通过 `dsh_call` 按需查询，不增加常驻工具。

```json
{"name":"dsh_trace","arguments":{"run_id":"hrun-xxxx","view":"errors"}}
```

`view` 可选概览 summary、没成功的步骤 errors、全部步骤 steps、来源 sources、文件 files、详情 item。查详情时带上列表里的 `id`，例如 `E27`。工具的 `part` 可选 result（默认）、args、error。S、F、C 分别指来源、文件引用和已保存的检查。也可用 session_id 和可选的数字 turn 代替 run_id。按任务查只看消息真正进入会话到该轮结束的记录，找不到起点就说明，不拿最近一轮代替。

继续读取时保留原参数，把 `next_cursor` 作为 `cursor` 传回。列表默认 5 条（limit 1–20），详情默认 1024 字节（bytes 64–8192）。truncated 表示还有下一页，omitted 表示预览省略，truncated_at_source 表示上游已截断。没有记录会标明不可用。搜索命中、回答提到和实际取回分开显示。文件只给引用，不按路径读盘或发送图片。分页前遮挡明显凭证，路径和其他敏感文字仍可能保留，请只取需要的内容。需要兼容宿主正在运行，不轮询日志，不重新执行检查。

</details>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/divider-dark.svg"><img src="./assets/readme/zh/divider.svg" width="100%" alt=""></picture></p>

## 命令行和配置

想在终端或脚本里直接驱动 Harness，而不是通过对话时：

<details>
<summary>命令行</summary>

```bash
dsh-baton workspaces
dsh-baton new-workspace ~/code/new-app --title "New App"
dsh-baton sessions --cwd ~/code/new-app
dsh-baton send --cwd ~/code/new-app "搭项目骨架"
dsh-baton send --session session-xxxx "继续：补上测试"
dsh-baton send --session session-xxxx --mode steer "插话：先别改 API"
dsh-baton ask --cwd ~/code/new-app "这个项目是做什么的？"   # 发送并等待，一条命令打印回复
dsh-baton wait hrun-xxxx              # 阻塞到结束，打印最终回复；成功退出码 0
dsh-baton status hrun-xxxx
dsh-baton follow session-xxxx --until turn --every 10m   # 跟进会话的 Harness 目标：阻塞到下一份报告
dsh-baton activity session-xxxx       # 正在跑的回合、子智能体、后台任务
dsh-baton cancel --session session-xxxx
dsh-baton archive session-xxxx session-yyyy
dsh-baton trace hrun-xxxx steps
dsh-baton trace hrun-xxxx item --id E27   # 从步骤或错误列表复制编号
dsh-baton trace --session session-xxxx sources --turn 2
dsh-baton rename session-xxxx 新标题
dsh-baton rename-workspace ~/code/new-app 新名字
```

（从源码运行时用 `node src/cli.mjs …`。）

</details>

<details>
<summary>ChatGPT Dot</summary>

Dot 跑在 OpenAI 云端，不会加载你电脑上的 MCP 服务器。但它连上你的电脑后能在上面跑命令，这就够了：`ask` 一条命令把任务交给 Harness 并打印回复，Harness 里这条消息和 Codex 的一样，标着由 ChatGPT 发送。不指定文件夹时，Dot 的对话都进固定的工作区 `~/ChatGPT_Dot`（侧边栏显示 ChatGPT Dot）。跟 Dot 说一次：

> 以后我让你用 DSH 或 dsh-baton 时，在我电脑上运行 `npx -y dsh-baton ask --from dot "<任务>"`，把回复告诉我。要在同一个 Harness 对话里接着聊，就运行输出 hint 里的命令。这件事不要操控屏幕。

</details>

需要更换套接字路径、调整启动等待时间或选择 headless 模式时，可以设置以下环境变量。

<details>
<summary>环境变量</summary>

重新注册会保留你在 MCP 服务器条目 `env` 中设置的环境变量。

| 变量 | 默认值 | 作用 |
|---|---|---|
| `DSH_BATON_BACKEND` | `auto` | `auto` 和 `host` 都通过插件发送。只有显式设置 `headless` 才通过 CLI 运行任务 |
| `DSH_BATON_LAUNCH_WAIT_S` | `60` | 后台启动 Harness 后等待插件响应的秒数。设为 `0` 禁止自动启动 |
| `DSH_BATON_CHECKS_REVIEW` | `subagent` | 带 `checks` 时，`subagent` 请只读子代理逐项核对并列表，`self` 由 Harness 自查并列同一张表，`none` 不追加要求，客户端只根据 `evidence.checks` 判断 |
| `DSH_BATON_HOME` | `~/.dsh-baton` | 套接字和 headless 运行记录的位置 |
| `DSH_BATON_SOCKET` | `$DSH_BATON_HOME/host.sock` | 插件套接字路径（插件和 MCP 两边要一致）；Windows 上映射为按用户区分的命名管道，见 [WINDOWS.md](WINDOWS.md) |
| `DSH_BATON_WAIT_S` | Codex：它对 dsh-baton 的 `tool_timeout_sec` 减 60（插件设的是 3540，没设时 270）；其他 `50` | 一次 `dsh_wait` 等多久；要小于客户端的工具超时 |
| `DSH_BIN` | macOS 应用内的 `dsh`，否则查 `PATH` | headless 模式用的 Harness 命令行 |
| `DSH_HOME` | `~/.dsh` | Harness 数据目录（headless 模式读取对话用） |
| `DSH_BATON_ACCOUNT` | `1` | headless 模式下设为 `0` 则改用 API key 路线 |
| `DSH_BATON_PATCHES` | 空 | headless 模式额外的 `--patch` 覆盖文件，用 `:` 分隔 |

</details>

插件没有响应时，MCP 和 CLI 在 macOS 和 Windows 上会尝试在后台启动 Harness，等插件响应后再发送。启动失败或等待超时，任务就不会发出。Linux、连接被拒绝访问、等待已有任务或跟随目标时都不会自动启动。所有模式都能读取已有的 headless 运行记录。

<details>
<summary>手动启用 headless 模式</summary>

要在不开桌面应用的情况下运行任务，请设置 `DSH_BATON_BACKEND=headless`。Harness 自带的 `dsh headless` 默认通过 [`patches/account.patch.yml`](patches/account.patch.yml) 沿用桌面版的 DeepSeek 账号登录，费用从该账号余额扣除。即使在桌面版中选了第三方模型插件，也会使用该账号。headless 只能续接自己新建的对话，不加载 `standard` 等桌面版智能体预设。新对话不会出现在桌面版侧边栏。

</details>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/divider-dark.svg"><img src="./assets/readme/zh/divider.svg" width="100%" alt=""></picture></p>

## 安装细节

版本历史见 [GitHub Releases](https://github.com/JialaoLiu/dsh-baton/releases)。更新或卸载插件、从 dsh-bridge 升级、从源码运行，或者插件没能注册时：

<details>
<summary>插件做了什么、更新、卸载、从 dsh-bridge 升级、从源码安装、Windows</summary>

**插件启用时做了什么**。它把 MCP 服务器复制到 `~/.dsh-baton/app` 这个固定的文件夹，再直接把 MCP 注册写进 `~/.claude.json` 和 `~/.codex/config.toml`，各留一份 `*.bak-dsh-baton` 备份。电脑上有 Node.js ≥ 22.15（在 `PATH` 里能找到）就用它启动服务器；没有的话，就用 Harness 自带的 Node.js（没有自带 Node.js 的版本，用 Harness 应用本身以 Node 模式运行，`ELECTRON_RUN_AS_NODE=1`），不用另外安装任何东西。两种情况下，只装了桌面应用、`claude` / `codex` 不在 `PATH` 里也能用。每次 Harness 启动都会再检查一遍：已经正确的注册、或者指向另一份可用 dsh-baton 的注册，都不会改动。在 Harness 里输入包名后，安装源会自动切到「npm 官方源」（英文界面是 "Official npm registry"），不用另外选择，也不用重启。不想让插件自动注册，给 Harness 设置 `DSH_BATON_AUTO_REGISTER=0`。

**Codex 的工具超时**。Codex 默认 300 秒就会停掉一次 MCP 工具调用，除非服务器那张表里设了 `tool_timeout_sec`。插件会在 `~/.codex/config.toml` 的 `[mcp_servers.dsh-baton]` 里写入 `tool_timeout_sec = 3600`，已有的表没有这一项时也会补上；你自己设过的值会保留。服务器读这个值，每次 `dsh_wait` 等它减 60 秒。Codex 在启动或载入对话时读取这项设置，并且一直沿用：新对话不用重启 Codex 就能用上，Codex 重启后的所有对话也一样；只有从那之前一直开着的对话仍然是 Codex 的 300 秒上限。dsh-baton 按对话和 Codex 进程的开始时间区分（`~/.dsh-baton/codex-timeout.json` 记着这项设置写入的时间），这些对话每次照旧只等 270 秒。

**Codex 里 dsh-baton 的 cwd**。除非那张表里设了 `cwd`，Codex 会在对话所在的文件夹里启动 MCP 服务器；那个文件夹不在了（比如项目在没接上的移动硬盘上），服务器就启动不了，这个对话里也就没有 `dsh_*` 工具。插件会在 `[mcp_servers.dsh-baton]` 里写入 `cwd`（你的主文件夹），已有的表没有这一项时也会补上；你自己设过的 `cwd` 会保留。

**更新不用重启**。新版本装进 `~/.dsh-baton/app` 后（插件更新、`setup`，或手动复制并重写了 `package.json`），或者同一版本但文件有改动、`package.json` 也重新写过时，Claude Code、Codex 和 Antigravity 里已经开着的对话，下一次调用 `dsh_*` 工具时就会用上：服务器每次调用前检查这个文件夹，启动新版本，并在这次调用的结果里提示一次已经更新。正在进行的 `dsh_wait` 会先在旧版本里跑完。新版本启动失败时，旧版本继续工作，结果里会说明原因。新版本新增的工具，Claude Code 里马上就能用（服务器会通知客户端工具列表变了）；Codex 一直用对话开始时的工具列表，新工具要到下一个新对话才会显示；不过旧对话里也能通过 `dsh_call` 马上用上新功能（更新提示里会写明），已有的工具也会立刻用上新代码。

**没能注册时**，插件页（插件 → dsh-baton-host）会写明原因，并有一个 **再试一次** 按钮；退出 Harness 再打开也会重试。两种都不用 Node.js，也不用开终端。

**`npx -y dsh-baton-mcp setup`** 在终端里做同样的注册，给从 MCP 目录过来的用户用。这条命令需要电脑上有 Node.js（`npx` 是它自带的）。插件已经注册过时它什么都不改；插件没装的话，它会提示去添加。

**更新**。Harness 0.2.1-rc.5 及以上：插件 → dsh-baton-host → 版本一栏里的 **更新到 x.y.z**；如果还显示已是最新版本，先点 **重新检查**。更早的 0.2.1 没有这个按钮的话：**卸载**，再**添加插件** → `dsh-baton-host`。新版本发布后大约一天内，Harness 装的是上一个版本（pnpm 的 `minimumReleaseAge` 会暂缓刚发布的版本，安装弹窗里会说明）；想马上用新版，输入带版本号的名字：`dsh-baton-host@x.y.z`。预发布版必须写确切版本号添加，比如 `dsh-baton-host@0.6.0-next.0`：Harness 会把 `@next` 解析成一个坏掉的占位包。只输入 `dsh-baton-host` 装的是最新正式版。重新启用后，插件会把 MCP 服务器也更新到同一版本，新开的对话就会用上。万一两边版本对不上，第一次发现不一致的工具调用会提示，并写明哪一边旧、另一边的确切版本号。

**卸载**。Harness → 插件 → dsh-baton-host → **卸载**，再运行 `npx -y dsh-baton-mcp setup --remove`。插件分不清"被卸载"和"Harness 退出"，所以 MCP 注册交给这条命令删，它也会删掉 `~/.dsh-baton/app`；运行记录留在 `~/.dsh-baton`，不需要的话自己删掉。没装 Node.js 的话，用 Harness 自带的来运行同一条命令：

```bash
# macOS
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node" ~/.dsh-baton/app/src/cli.mjs setup --remove
```

```powershell
# Windows（PowerShell）；Harness 装在别处的话，改一下前面的路径
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" "$HOME\.dsh-baton\app\src\cli.mjs" setup --remove
```

**从 dsh-bridge 升级**。在 Harness 里先卸载 `dsh-bridge-host`，再添加 `dsh-baton-host`；启用后它会替换掉旧的 `dsh-bridge` MCP 注册。`DSH_BRIDGE_*` 环境变量和已有的 `~/.dsh-bridge` 文件夹暂时继续可用。工具前缀变成 `mcp__dsh-baton__…`，权限白名单里写了旧前缀的要改一下。

**从源码安装**（想跟进 `main` 或改代码）：`git clone https://github.com/JialaoLiu/dsh-baton.git`，然后在 Harness 里从克隆目录的 `host` 文件夹添加插件（添加插件 → 粘贴路径）。启用后注册的就是克隆目录本身，改动在发布前就能跑起来；更新用 `git pull`。在终端里运行 `node dsh-baton/src/cli.mjs setup` 也能注册克隆目录。

**Windows**。步骤相同；[WINDOWS.md](WINDOWS.md) 说明了不同之处（用命名管道代替套接字文件），以及插件页装不上或卸不掉时的修法。

</details>

手动注册，或者想在 Claude 桌面聊天应用（不是 Claude Code）里用 dsh-baton 时：

<details>
<summary>手动注册与 Claude 桌面应用</summary>

插件和 `setup` 写入的内容和下面两条命令等价（用 `node` 的绝对路径，因为桌面应用启动 MCP 服务器时没有你 shell 的 `PATH`）：

```bash
claude mcp add dsh-baton -s user -- "$(command -v node)" "$PWD/dsh-baton/src/server.mjs"
codex mcp add dsh-baton -- "$(command -v node)" "$PWD/dsh-baton/src/server.mjs"
```

`-s user` 很关键：不加的话，Claude Code 只给当前项目文件夹注册。

**Claude 桌面应用（可选）**：聊天应用的连接器（和 Claude Code 是两回事），把下面这段加到 `~/Library/Application Support/Claude/claude_desktop_config.json`，然后重启应用，会显示为 "Local dev" 连接器。

```json
{ "mcpServers": { "dsh-baton": { "command": "/node 的绝对路径", "args": ["/dsh-baton 的绝对路径/src/server.mjs"] } } }
```

</details>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/divider-dark.svg"><img src="./assets/readme/zh/divider.svg" width="100%" alt=""></picture></p>

## 安全与限制

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/security-dark.svg"><img src="./assets/readme/zh/security.svg" width="100%" alt="仅当前用户可连（macOS/Linux 用 0600 套接字，Windows 用按用户的命名管道），不开网络端口，沿用 Harness 的沙箱和审批"></picture>
</p>

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/limits-dark.svg"><img src="./assets/readme/zh/limits.svg" width="100%" alt="使用须知：任务进行中在界面里发的话会作为人工插话记到任务上；任务记录在 Harness 重启后还在，被打断的标为 interrupted；Claude Code 只在运行结束时被唤醒一次，Codex 每小时一次调用，任务多长都行"></picture>
</p>

任何能以你的身份运行程序的进程都能通过这个套接字驱动 Harness，这和直接运行 `dsh` 的权限一样。本项目依赖 Harness 的内部服务接口（目前支持 0.2.1、0.2.2 和 0.3.0），Harness 大版本更新后可能需要跟进。

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh/divider-dark.svg"><img src="./assets/readme/zh/divider.svg" width="100%" alt=""></picture></p>

## 许可证

MIT
