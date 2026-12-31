# TrajViz Obs 使用指南

[English](README.md) · [OpenCode](opencode/README.md) · [Pi](pi/README.md) · [DevEco Code](deveco/README.md)

TrajViz Obs 帮你在编程过程中找出耗时最长的步骤、反复失败的工具调用，以及占用上下文最多的内容。建议先用 `/obs` 看当前问题，需要核对完整过程时再打开仪表盘。

## 第一次使用

| 编程工具 | 安装与启动 |
| --- | --- |
| [Claude Code](README.md#claude-code) | 在 Claude Code 中运行 `/plugin install trajviz-obs --marketplace rshu/TrajViz-Obs`，确认安装范围，再运行 `/reload-plugins`。 |
| [OpenCode](README.md#opencode) | 用 Bun 构建仓库中的 `opencode` 目录，按版本配置绝对路径并重启。1.x 使用 `plugin`，2.x 使用 `plugins`。桌面版和终端版的版本号可能不同。 |
| [Pi](README.md#pi) | 在终端运行 `pi install git:github.com/rshu/TrajViz-Obs`，进入项目并启动 Pi。已打开的 Pi 可运行 `/reload`。 |
| [DevEco Code](README.md#deveco-code-experimental) | 构建 `deveco` 目录，在 `tui.json` 中添加 `dist/tui.js` 的绝对文件网址，重启后运行 `/obs-help`。 |

请先安装 [uv](https://docs.astral.sh/uv/) 或带有 `venv` 和 `pip` 的 Python 3.11 及以上版本。首次分析和首次打开仪表盘时需要联网下载依赖。

在项目中让助手完成一轮任务。然后逐条输入以下命令。

```text
/obs language zh-CN
/obs help
/obs
```

- 用 `/obs language` 查看当前语言，`/obs language en` 切回英文。切换仅影响当前智能体界面，重启后可能需要重新选择。原始命令、会话内容和模型回答保持原文。
- OpenCode 2 桌面版也可点击面板里的 **中文** 或 **EN**。OpenCode 1 桌面版通过聊天模型处理命令，语言设置限当前会话，每次调用可能产生费用。
- DevEco Code 终端用 `/obs-language` 在中英文之间切换，用 `/obs`、`/obs-issues`、`/obs-patterns`、`/obs-dashboard` 查看概览、问题、模式和仪表盘。
- 浏览器仪表盘默认使用简体中文。右上角的 **EN | 中** 独立控制网页语言。

## 从一个问题查到具体步骤

以下操作适用于 Claude Code、Pi 和 OpenCode 终端。OpenCode 2 桌面版可以直接点击页签和按钮。聚焦面板后，按 **?** 查看快捷键，按 **/** 输入命令。

1. 打开 `/obs`，先看概览中的首要问题和建议。已恢复的错误仍计入失败总数。
2. 按 **3** 查看全部问题。用 **j / k** 选择问题，按 **e** 查看相关步骤和工具输入。按 **i** 可请 AI 分析当前问题，调用前请核对发送内容和费用。
3. 按 **4** 查看重复操作和用量突增。按 **7** 查看时间线，再按 **e** 仅看错误。已知步骤编号时，直接运行 `/obs step 142`。
4. 按 **d** 或运行 `/obs dashboard`，在浏览器中查看图表、工作流和上下文变化。用完运行 `/obs dashboard stop`，DevEco Code 使用 `/obs-dashboard-stop`。

| 终端按键 | 用途 |
| --- | --- |
| **1–7** | 概览、工具、问题、模式、智能体、上下文、时间线 |
| **t / u** | 在概览的活动图中查看最慢的步骤 / 令牌用量最高的步骤 |
| **[** / **]** | 在问题或模式页签中切换关联步骤，按 **e** 查看，按 **b** 返回 |
| **v** | 在工具或智能体页签中打开完整视图 |
| **t** | 在时间线中按顺序浏览全部步骤，包括用户提示词 |
| **b / n** | 在分页结果中查看上一页 / 下一页 |
| **?** | 查看当前页签可用的快捷键 |
| **r / w** | 手动刷新 / 开关自动刷新 |
| **f** | 展开详细指标与趋势，或恢复紧凑视图 |
| **0** | 从已固定的历史会话返回当前会话 |
| **Esc / x** | 返回输入框或退出当前层级 / 关闭面板 |

## 按问题编号试用修复建议

Claude Code、Pi 和 OpenCode 2 可以在独立的 Git 工作树和分支会话中试用一条项目指令。OpenCode 1 提供手动建议。DevEco Code 的诊断命令只读。

**先区分问题编号和步骤编号。** 例如，问题 `#3` 可能引用步骤 `142`。用 `/obs step 142` 核对证据，用 `/obs auto_fix #3` 预览修复。步骤从 0 开始，问题从 1 开始。会话更新后排名可能变化，请核对当前标题和编号。

1. 运行 `/obs issues` 查找标有 `[auto-fix]` 的问题。用 `/obs issue_export -o review.json` 导出问题编号、关联步骤和中英文建议。
2. 运行 `/obs auto_fix #3`，也可用 `/obs auto_fix --issue 3` 或 `/obs auto_fix 3`。仅输入 `/obs auto_fix` 时，如果有多项可修复的问题，会先列出选项。在问题页签也可选中一项并按 **a**。
3. 核对建议和目标文件。存在未提交修改时可预览或复制建议，应用前需先处理本地修改。确认后，Obs 在工作树副本的 `CLAUDE.md` 或 `AGENTS.md` 中添加一条指令。原项目不会被自动修改、提交或合并。
4. 在运行智能体的机器上执行结果中给出的完整启动命令，进入副本并恢复分支会话。运行 `/obs auto_fix --retry` 查看原提示词，用相同模型原样提交。提示词或关键记录不匹配时，对比可能无法得出结论。
5. 在分支会话中运行 `/obs auto_fix --finish`，比较问题步骤数、工具调用次数、错误数、最大输出、令牌用量和步骤耗时。确认任务结果也正确后，再决定是否将建议复制回原项目。
6. 关闭分支会话，回到原会话运行 `/obs auto_fix cleanup`，核对副本路径后确认清理。副本中有其他修改时会停止清理。

## 长会话与常见问题

- **刷新卡顿**　先运行 `/obs watch off` 暂停自动刷新，需要时按 **r**。Claude Code 的会话文件超过 32 MiB 后需要手动刷新。
- **查找指定步骤**　运行 `/obs step N`，将 N 换成实际编号。也可用 `/obs timeline --offset 500 --limit 50` 分页查看。
- **超过 2,000 步**　仪表盘和问题导出只覆盖前 2,000 步。问题报告被截断时，自动修复会暂停。用 `/obs json --with-trajectory` 导出完整解析轨迹。
- **指标缺失**　用 `/obs view data_quality` 查看缺少哪些记录。破折号表示未知，费用前的 `~` 表示估算。
- **环境异常**　用 `/obs doctor` 检查运行环境。确需安装或修复依赖时再运行 `/obs setup`。
- **继续排查**　用 `/obs help all` 查看命令目录，`/obs help auto_fix` 查看某条命令的详细用法。OpenCode 1 桌面版和 DevEco Code 支持的命令较少，分别查看 `/obs help` 和 `/obs-help`。

`/obs analyze`、`/obs fixes`、`/obs label` 会调用模型，可能产生费用。会话导出文件可能包含代码、路径和提示词，请在分享前检查内容。详见[数据和模型使用说明](README.md#data-and-model-use)。
