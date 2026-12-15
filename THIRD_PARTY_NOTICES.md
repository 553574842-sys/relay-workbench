# 第三方组件声明

本项目的 PolyForm 非商业条款适用于 Relay Workbench 自有代码。第三方组件继续适用各自的许可。

| 组件 | 使用方式 | 许可及声明 |
| --- | --- | --- |
| markdown-it 15.0.3 | 随源码附带浏览器构建，用于呈现 Markdown。 | [MIT 许可](assets/vendor/markdown-it.LICENSE) · [浏览器构建随附库声明](assets/vendor/markdown-it-deps.LICENSE) |
| xterm.js、@xterm/addon-fit | 用于桌面终端，打包时从 npm 安装。 | [xterm.js MIT 许可](https://github.com/xtermjs/xterm.js/blob/master/LICENSE) |
| node-pty、node-addon-api | 用于桌面伪终端及 Node.js 原生扩展。 | [node-pty MIT 许可](https://github.com/microsoft/node-pty/blob/main/LICENSE) · [node-addon-api MIT 许可](https://github.com/nodejs/node-addon-api/blob/main/LICENSE.md) |
| Node.js 和 npm | Windows 桌面包的 JavaScript 运行时及包管理工具。 | [Node.js 许可及第三方声明](https://github.com/nodejs/node/blob/main/LICENSE) · [npm CLI 许可](https://github.com/npm/cli/blob/latest/LICENSE) |
| playwright-core | 本地浏览器验收。 | 随包保留其 LICENSE、NOTICE 和 ThirdPartyNotices.txt。参见 [Playwright 许可](https://github.com/microsoft/playwright/blob/main/LICENSE)。 |
| Microsoft Edge WebView2 SDK | Windows 桌面容器使用 SDK 的 .NET 程序集和加载器。 | 使用所选 SDK 包内的 `LICENSE.txt` 和 `NOTICE.txt`。参见 [微软分发文档](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)。 |
| ai-usagebar | 可选额度查询工具，可在构建 Windows 桌面包时附带。 | [v1.55.2 MIT 许可](https://github.com/akitaonrails/ai-usagebar/blob/v1.55.2/LICENSE) |

桌面依赖版本见 [packaging/package-lock.json](packaging/package-lock.json)。分发构建产物时请同时提供本项目的许可证和声明，并按所选版本保留第三方许可及公告。

Codex、Claude Code、DeepSeek Harness、Antigravity 以及 Grok Bot 由用户自行安装和配置，各自适用提供方条款。
