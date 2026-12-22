# Relay Workbench

Relay Workbench 是 Windows 本地多 Agent 编程工作台。它在同一个项目里调度 Codex、Claude Code、DeepSeek Harness 和 Antigravity，保存待办、项目约束、运行记录和测试证据。Git 项目可在独立工作区完成改动和并行测试，审核后再应用。

你可以让 Codex 修代码，让 Claude Code 审查，再让 DeepSeek Harness 和 Antigravity 各跑一次完整测试。工作台收集文件差异、测试命令、退出码和日志，等你审阅后再将改动应用到原项目。

## 演示

这段录屏展示 Jest 接力 #12 的完整过程，从对话派活、测试失败和自动返工，到人工确认应用。应用后在原项目重跑完整 Jest，3 项用例全部通过。

[观看完整演示（1 分 19 秒，MP4）](docs/media/jest-relay-demo.mp4)

## 功能

| 功能 | 能做什么 |
| --- | --- |
| 同一个对话派活 | 使用 `@Codex`、`@Claude`、`@DSH` 或 `@Antigravity` 派任务，查看运行进度并交接。 |
| 工作流画布 | 保存可复用的接力模板，查看运行节点、失败日志、Git 快照和返工轮次。 |
| Git 隔离与并行审查 | 在独立工作区修改代码，两位审查 Agent 可基于同一份快照分别测试。测试失败时由 Codex 按配置返工，应用前由人确认。 |
| 项目记忆与待办 | 保存项目约束、长期记忆和待办。从待办或项目记录打开对应运行证据，供后续 Agent 续办。 |
| 定时报告 | 每日拉取 HTTP JSON，检索项目资料，生成 Markdown 报告，再向指定 Webhook 投递。 |
| 桌面工具 | 内置浏览器、终端和额度监控。Agent 登录和模型路由使用本机配置。 |

## 第一次使用

1. 按下方「本地开发」启动工作台，或构建 Windows 桌面包。
2. 安装想用的 Agent CLI，并按各提供商的方式登录。在「设置 → Agent 与模型」里打开右上角「⋯ → 检测本机 Agent」，检查检测到的启动路径和连接状态。
3. 点左侧「打开项目」，选择本地 Git 仓库。在对话框输入 `@Codex 先以只读方式介绍这个项目，并找出运行测试的命令`。
4. 想多人接力时，进入「工作流」选择模板或编辑画布。完成后在「改动与测试」查看逐文件差异和测试证据，再决定是否应用。

首次使用时，Codex、Claude Code 和 DSH 可以从「安装与版本」安装到工作台。再检测本机 Agent 时，会优先保留已有选择。没有其他启动程序且工作台只安装了一个可用版本时，扫描会识别它。装了多个版本时，在「检测已安装版本」中选择。扫描只核对启动程序，登录和连接验证需要另行完成。

## 从上次停下的地方继续

- 「任务中心」汇总不同项目中运行、暂停、失败和等你确认的任务。点任务进入对应的运行详情或审阅页。展开「当前项目的 Agent 资源」可查看本机主进程的内存与累计 CPU 时间，并调整空闲休眠时间。
- 「改动与测试」可以按行批注、合并多条意见交给 Codex 返工、比较快照、记录已阅文件。DSH 和 Antigravity 各跑完整测试。测试失败按设置返工，审查意见不一致或缺少明确结论时，需要人工核对。记录保留理由后仍需另行确认应用。
- 「项目记录」里可以追溯任务、约束、记忆来源和引用结果。历史对话可选取相关消息，提取待办，交给另一个 Agent。DSH 和 Antigravity 会带着选中内容创建新会话，原始记录保持不变。
- 在「设置」顶部选择「全局默认」或当前项目，通过「Agent 与模型」管理指定模型和连接验证。指定模型会改变会话标识，已有接力沿用原配置。若同一连接在 10 分钟内连续遇到 3 次网络、上游或额度类错误，手动验证通过后才能继续。
- 工作流支持独立测试、变量、条件、循环、子流程、并行汇总和人工审批。浏览器支持本地预览与页面点选，终端可收起后恢复。外部触发、工具执行、账号登录和实际投递需要各自的配置与授权。
- 在对话中输入 `@Midjourney` 和提示词，或在画布的「流程节点」中添加「Midjourney 图片导入」。复制提示词，自行生成图片，选择不超过 16 MB 的静态 PNG、JPEG 或 WebP 后点「导入并继续」。原图保存在本机工作台数据库中，可从对话或运行详情下载。后续节点可引用 `{{last.run}}`、`{{last.width}}`、`{{last.height}}` 和 `{{last.sha256}}` 等信息。此步骤不调用生图服务，图片内容不会随变量传给其他节点。

## 定时报告

在「工作流 → 定时报告」添加项目资料，新建报告并填写 JSON 数据地址、检索关键词、每日时间和接收端 Webhook。报告可由模板生成，也可调用已有的 Codex 或 Claude Code 配置。

先点「试运行」检查报告内容和资料引用。试运行会访问配置的数据接口，Webhook 投递会跳过。开启「定时投递」后，工作台到点通过 HTTP POST 发送报告。在运行记录里可以查看失败步骤和接收端回执。执行时需要本机工作台服务在线。

定时报告和画布的「投递报告」节点都会检查回执。接收端可以返回 HTTP 204 或 `{"ok":true}`。即使 HTTP 状态为 200，顶层 `ok`、`success` 或 `accepted` 为 `false`，`errcode` 为非零整数，或 `status` 为 `failed`、`rejected`、`denied`、`error` 时，投递仍会标为失败。其他自定义字段需要与接收端另行核对，HTTP 202 仅表明请求已受理。

如果接收端返回网页、JSON 回执损坏、超过 1 MB，或连接在收到完整回执前断开，工作台会提示「发送结果未知」。请先在接收端核对，工作台不会自动重发同一次投递。接收端可使用请求头 `Idempotency-Key` 识别单次请求。定时报告正文的 `id` 与该值相同。

## 项目结构

| 文件 | 职责 |
| --- | --- |
| [server.mjs](server.mjs) | 本地 HTTP 服务和工作台 API。 |
| [agent-connections.mjs](agent-connections.mjs)、[agents.mjs](agents.mjs) | Agent 发现、配置和调用。 |
| [relay.mjs](relay.mjs)、[workflow-graph.mjs](workflow-graph.mjs) | 工作流编排、接力与返工。 |
| [git-workspace.mjs](git-workspace.mjs) | Git 工作区、快照、差异生成和应用。 |
| [scheduled-reports.mjs](scheduled-reports.mjs) | 报告调度、资料检索、生成和投递。 |
| [index.html](index.html)、[assets](assets)、[packaging](packaging) | 工作台界面与 Windows 桌面打包。 |

## 本地开发

使用 Windows x64、Git 和 Node.js 24.x。克隆源码并运行全部测试。

```powershell
git clone https://github.com/553574842-sys/relay-workbench.git
cd relay-workbench
node --test
```

运行开发服务时，指向一个独立的数据目录并使用空闲端口。

```powershell
$env:WORKBENCH_DATA = Join-Path $PWD 'data'
$env:WORKBENCH_PORT = '8741'
node server.mjs
```

浏览器访问 http://127.0.0.1:8741 。桌面浏览器与底部终端通过打包后的桌面程序使用。

## 构建 Windows 桌面包

准备含 npm 的 Windows x64 Node.js 24.x 发行包、WebView2 SDK 和 .NET Framework 4.x 的 x64 C# 编译器。在 packaging 目录运行 npm ci 准备已锁定的桌面依赖。

Windows 构建使用 Node.js 24.24.0。手动触发 Windows desktop 工作流时，会在托管 Windows 上用便携包安装三种 npm CLI，另行校验 Antigravity CLI 下载文件，检查四个启动程序的一键配置和重启恢复。该检查不登录账号，也不请求模型。涉及启动程序和验收脚本的主分支提交也会触发这项检查。

```powershell
npm.cmd ci --prefix packaging
./packaging/build-windows.ps1 -OutputPath ./dist/RelayWorkbench.exe `
  -NodeRoot 'C:/tools/node' `
  -DesktopDependencies ./packaging `
  -WebView2Sdk 'C:/tools/webview2-sdk'
```

构建供另一台电脑使用的包时省略 ExistingDataDirectory。首次打开桌面程序需要 Microsoft Edge WebView2 Runtime。使用工作流前，在目标电脑安装所需的 Agent CLI 和 Git，分别完成账号或路由配置，再用工作台的一键配置检测连接。

项目数据库、模型凭据、测试输出和桌面二进制文件独立于源码仓库保存。

## 发现外部任务

打开左侧「发现的任务」，按需启用 Codex 或 Claude Code。工作台会在现有用户 Hook 配置后追加任务事件采集，并保留原设置备份。Codex 首次启用后，在 Codex 的 Hook 设置中信任 Relay Workbench 的定义，再从外部会话提交任务。

任务列表显示外部 Agent、任务标题、状态和项目路径。Git 项目显示仓库根目录，并保留实际会话目录。可直接打开目录或将项目添加到工作台。采集只在本机保存短标题、路径和状态。运行中超过 30 分钟未收到新事件时，显示「状态待确认」。

启用对应选项后，还能只读发现近期 DSH 和 Antigravity CLI 会话。外部工具自身未写出会话或事件时，工作台无法推断其实时状态。

## Grok Bot 桌面交接

需要例程触发和结果回传时，参阅 [Grok Bot 只读交接](GROK-BOT.md)。实际发送前需指定目标并配置回传网关，默认不会自动发送。

在 Windows 上检测已安装的 Grok Bot 桌面应用。对话里用 `@GrokBot` 派发只读任务，也可以把 Grok Bot 加为工作流的审查节点。点「打开 Grok Bot」后，在桌面应用核对并发送草稿，再把回复粘贴到工作台，点「导入回复并继续」。超过官方链接长度的草稿可从工作台复制全文。

工作台会等待回复导入。Grok Bot 的执行权限、登录和模型由桌面应用管理，导入的回复按人工提供的交接记录处理。

## 额度监控

右上角的「额度监控」读取 ai-usagebar 的 `usage --json`。打包时可用 `-UsagebarExecutable` 和 `-UsagebarLicensePath` 一起附带 Windows CLI 和许可证。开发环境可以使用 PATH 中的 CLI，也可以用 `WORKBENCH_USAGEBAR` 指定其路径。当前桌面包使用经校验的 [ai-usagebar v1.55.2](https://github.com/akitaonrails/ai-usagebar/releases/tag/v1.55.2)。

面板优先读取已配置的 ai-usagebar 数据源。缺少该配置时，工作台会创建自己的配置以查询 Codex、DeepSeek API 余额和 Antigravity。百炼通过 `bl usage token-plan --output json` 读取 Token Plan，火山方舟通过 `arkcli usage plan --format json` 查询已订阅的 Agent Plan 和 Coding Plan。两者各自使用对应控制台的本机授权。

可把官方 npm 包 `bailian-cli` 和 `@volcengine/ark-cli` 安装到工作台数据目录的 `quota-clis` 下。也可以通过 `WORKBENCH_BAILIAN_CLI` 和 `WORKBENCH_ARKCLI` 指定 CLI 路径。

## 版本管理与发布

### Windows x64 公开测试版

日常使用个人版。窗口标题和「设置 → 数据与系统」标明版本及数据范围。个人版和 Beta 使用独立的项目库，在另一个版本看不到记录时请先核对入口，两套数据不会自动合并。旧版 1.2.0 的设置分类名为「Agent 与连接」，新版改为「Agent 与模型」。

双击带 `-beta.N` 版本号的 `RelayWorkbench.exe`，确认后安装到当前用户的 `%LOCALAPPDATA%\Programs\RelayWorkbenchBeta`。从开始菜单的「Relay Workbench Beta」启动。测试版使用独立端口 18739 和数据目录 `%LOCALAPPDATA%\RelayWorkbenchBeta\data`。首次启动会在本机检查已安装程序的版本，不会发送模型请求。缺少程序时打开「设置 → 全局默认 → Agent 与模型 → 选择 Agent → 高级设置 → 安装与版本」。自定义目录的 Antigravity CLI 可以放到测试版数据目录下的 `managed-runtimes\antigravity\agy.exe`，重启后自动检测。使用独立工作区需要 Git 和至少一次提交。

测试版只检查同一仓库中标为预发布的 `vX.Y.Z-beta.N` 新版本，自动更新默认关闭。也可在关闭所有测试版窗口并等待任务结束后，直接运行新版测试安装包。程序核对原安装记录、备份数据库和旧程序后再切换。要退回上一版，请在「设置 → 通用 → 程序更新与回退」确认回退，关闭全部窗口，等待切换完成后从开始菜单打开。回退保留当前记录。测试版与正式版独立管理，不要覆盖原有 EXE 或复制个人数据库。

### 正式版

在桌面版「设置 → 通用 → 程序更新与回退」中检查更新。工作台只从 [本仓库的正式发布](https://github.com/553574842-sys/relay-workbench/releases) 获取高于当前版本的 Windows x64 程序。下载后核对文件大小、GitHub 资产的 SHA-256、提交号和发布清单。校验值由同一发布渠道提供，不能替代独立的代码签名。没有正式包时不安装任何文件。

自动更新默认关闭。手动选择安装或启用自动更新后，程序会在所有窗口关闭、任务空闲后切换。下次打开仍用原来的快捷方式。回退会关闭自动更新并保留当前数据库，包括升级后新增的记录。更新前的数据库副本保存在数据目录的 `updates` 子目录中，仅覆盖数据库。原项目、独立工作区和账号配置仍需单独备份。

[Windows 构建流程](.github/workflows/windows.yml) 对主分支推送和拉取请求运行完整测试，并从干净提交打包，使用临时数据验证启动和重启。推送形如 `v1.2.3` 的版本标签进入正式发布步骤，形如 `v1.3.0-beta.2` 的标签只生成预发布。发布包不使用本机数据路径。手动构建正式包时，向构建脚本传入完整的 `-SourceCommit` 和 `-ReleaseVersion`，将输出写到仓库外，保留程序旁的 `release.json`。

## 便携包升级与项目数据恢复

便携包默认使用 %LOCALAPPDATA%\RelayWorkbench\data。通过 WORKBENCH_DATA 或 ExistingDataDirectory 指定过目录的安装，升级时继续使用原数据路径。工作台记录和代码项目有各自的存放目录。

1. 等正在执行的任务结束，退出桌面窗口并停止此安装实例的后台工作台进程。用实际的端口和进程路径确认实例。端口仍由旧版服务占用时，新桌面程序会连接该服务。
2. 备份完整工作台数据目录，包括 workbench.sqlite 及同目录中存在的数据库辅助文件、独立 Git 工作区和审阅资料。另行备份原 Git 项目目录，保留 Git 元数据。
3. 保留旧可执行文件的副本，替换成新版，再用原数据目录启动。核对项目、待办、约束、运行历史和待审改动。
4. 恢复时先停止工作台。保留故障现场的目录副本，把备份恢复到原数据路径，并保留原 Git 项目路径，再启动核对。

Agent 的登录、运行程序、模型路由，以及桌面界面在浏览器配置目录中保存的草稿和位置，由相应的本机配置管理。换机时需单独准备。

## 许可证

本项目自有代码采用 [PolyForm Noncommercial License 1.0.0](LICENSE)。源码公开，允许按许可证为非商业目的使用、修改和分发。商业用途需项目权利人另行授权。许可证正文载明了个人用途和部分公益、教育及公共机构的许可范围。

Required Notice: Copyright (c) 2026 Relay Workbench contributors.

使用第三方组件时，请保留各自的许可证及公告。参见 [第三方组件声明](THIRD_PARTY_NOTICES.md)。
