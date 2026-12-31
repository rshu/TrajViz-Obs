/** User interface only. Keep commands, captured text and model output in their original language. */
export type Language = 'en' | 'zh-CN'

export function languageCommand(raw: string, current: Language): { language: Language; text: string } | undefined {
  const unquote = (token: string | undefined) => token?.replace(/^(['"])(.*)\1$/, '$2')
  const [name, arg, ...rest] = raw.trim().toLowerCase().split(/\s+/).map(unquote)
  if (name !== 'language' && name !== 'lang') return
  const language = !arg ? current : ['zh', 'zh-cn', '中文', '简体中文'].includes(arg) ? 'zh-CN'
    : arg === 'en' || arg === 'english' ? 'en' : undefined
  if (!language || rest.length) return {
    language: current, text: (current === 'zh-CN' ? '用法' : 'Usage') + ' · /obs language en | zh-CN',
  }
  return { language, text: language === 'zh-CN'
    ? '界面语言 · 简体中文   /obs language en → English'
    : 'Interface language · English   /obs language zh-CN → 简体中文' }
}

const labels: Record<string, string> = {
  All: '全部', Success: '成功率', Good: '良好', Warning: '警告', 'Needs attention': '需关注', loops: '循环', pace: '节奏', Loops: '循环', Pace: '节奏',
  'Nothing to analyze yet: this session has no assistant steps. Run /obs after the first turn.': '等助手完成首次回复后，再运行 /obs。',
  'Saved session · return to live session to preview fix.': '历史会话 · 返回当前会话后可预览修复。',
  'Partial evidence: file counts reflect recorded activity.': '文件统计仅包含已记录的活动。',
  'File activity unavailable: tool inputs were not recorded.': '未记录工具输入，无法查看文件活动。',
  'Skill activity unavailable: tool inputs were not recorded.': '未记录工具输入，无法查看技能活动。',
  'View issue': '查看问题', 'Confirm AI call': '确认调用 AI', 'Pane shortcuts': '面板快捷键',
  'Select a tab': '选择页签', 'Next / previous tab': '下一个 / 上一个页签', 'Next / previous tab (→ / ←)': '下一页签 / 上一页签 (→ / ←)',
  'Show all steps': '全部步骤', 'Show errors only': '仅看错误', 'Ask AI about this issue': '向 AI 咨询此问题',
  'Inspect data quality': '查看数据质量', 'Inspect hotspots': '查看热点', 'Inspect agent activity': '查看智能体活动',
  'Previous / next cited step': '上一个 / 下一个关联步骤', 'Scroll one page': '翻页', 'First / last row': '首行 / 末行',
  'Turn off live watch': '暂停监控', 'Turn on live watch': '开启监控', 'Watch: Paused': '监控已暂停',
  'Reopen last result': '打开上次结果', 'Show controls': '显示控件', 'Hide controls': '隐藏控件', 'Return to prompt': '返回输入框',
  'No recent steps.': '暂无最近步骤。', 'Earlier findings': '较早的问题', 'No recorded errors in these steps.': '这些步骤中未记录错误。',
  'Suggested fix': '修复建议', 'Cache read': '缓存读取', 'Context est.': '估算用量',
  'Tool': '工具', 'Status': '状态', 'Speed': '速度', 'Phases': '阶段', 'Try': '建议',
  'Current': '当前', 'peak': '峰值', 'Suggestion': '建议', 'Fill': '占用', 'Next step': '下一步',
  'assistant': '助手', 'user': '用户', 'tool calls': '工具调用', 'final': '最终回复', 'unknown': '未知',
  'No snapshot yet. Press r, or start a turn.': '暂无快照。请按 r 刷新或开始新一轮对话。',
  'Refreshing session…': '正在刷新会话…', 'Loading…': '正在加载…',
  'Window source': '窗口来源', 'Occupancy (earlier → later)': '占用量（从早到晚）',
  override: '手动设置', declared: '会话记录', engine: '引擎报告', measured: '实测',
  model: '按模型估算', default: '默认估值', assumed: '默认估值',
  'Token use': '令牌用量', 'Recent steps': '最近步骤', 'Full workflow': '完整工作流',
  'fresh': '新输入', 'input': '输入', 'cache read': '缓存读取', 'cache write': '缓存写入', 'output': '输出',
  'reasoning': '推理', 'total': '总计', 'Capture notes': '记录说明', 'Status line: On': '状态栏已开',
  'Status line: Off': '状态栏已关', 'Inspecting session…': '正在检查会话…', 'Opening the dashboard…': '正在打开仪表盘…',
  'Runtime health': '运行环境', 'Check updates': '检查更新', 'Review update': '确认更新', 'Show commands': '查看命令',
  'Ranked issues': '按优先级查看问题', 'Top pattern': '主要模式', 'Cancel inspection': '取消检查',
  'No chat turns · Esc to close': '不经过模型 · Esc 关闭', 'Doctor': '环境检查',
  '— Issues unavailable': '— 无法判断问题', '✓ No observed issues in this session.': '✓ 本次会话未发现问题。',
  '— Issues unavailable: required evidence was not recorded.': '— 缺少必要记录，无法判断问题。',
  Explore: '深入查看', 'Step rankings · /obs view hotspots': '步骤排名 · /obs view hotspots',
  'Missing evidence · /obs view data_quality': '缺失的依据 · /obs view data_quality', 'Patterns unavailable': '模式不可用',
  'No recurring problems or unusual spikes in the recorded data.': '已记录的数据中未发现重复问题或异常峰值。',
  'No recurring problems or unusual spikes found.': '未发现重复问题或异常峰值。',
  'No rows.': '暂无记录。', 'Unknown outcomes': '结果未知', 'Observed errors': '已确认错误', 'Peak': '峰值',
  'step error': '步骤出错', 'blind retry': '盲目重试', 'edit loop': '反复编辑', 'repeat search': '重复搜索',
  'repeat failure': '重复失败', 'no progress': '无进展', reread: '重复读取', 'shell reads': '命令行读取',
  'large output': '输出过长', 'stalled plan': '计划停滞', 'plan resets': '重置计划', 'repeat prompt': '重复提问',
  'unchecked edits': '未验证修改', 'context grew': '上下文增长', 'early compact': '过早压缩', 'thin context': '上下文不足',
  'idle wait': '空闲等待', 'slow tool': '工具缓慢', 'high context': '高上下文占用', 'slow inference': '推理缓慢',
  'slow step': '耗时步骤', 'failure chain': '连续失败', 'system error': '系统错误', recovered: '已恢复',
  'tool error': '工具错误', error: '错误', 'Saved': '历史', 'working': '处理中',
  Overview: '概览', Main: '概览', Tools: '工具', Issues: '问题', Patterns: '模式', Agents: '智能体',
  Context: '上下文', Timeline: '时间线', Pat: '模式', Agt: '代理', Ctx: '上下文', Log: '时间线',
  Steps: '步骤', Step: '步骤', Health: '健康状况', Session: '会话', Files: '文件', Skills: '技能',
  Bottlenecks: '耗时瓶颈', Prompt: '提示词', Prompts: '提示词', Last: '上次结果', Turn: '轮次',
  'Context usage': '上下文用量', 'Tool outcomes': '工具执行结果', 'Top issues': '主要问题',
  'Top issue': '首要问题', Issue: '问题', Details: '详情', 'Ask AI': '询问 AI', 'Preview fix': '预览修复',
  'Data quality': '数据质量', Notes: '备注', 'Saved session': '历史会话', 'Current session': '当前会话',
  'Watch: On': '监控已开', 'Watch: Off': '监控已关', Refresh: '刷新', Dashboard: '仪表盘',
  'Last result': '上次结果', Close: '关闭', Cancel: '取消', Fullscreen: '全屏', Expand: '展开',
  Restore: '收起', Scroll: '滚动', Keys: '按键', Pane: '面板', 'Partial data': '数据不完整',
  'Data unavailable': '暂无数据', Preview: '预览', Pause: '暂停', Watch: '监控', Full: '展开', Sync: '刷新',
  Web: '网页', Back: '返回', 'Back · Esc': '返回 · Esc', Updated: '更新', Updating: '更新中',
  Time: '耗时', Cost: '费用', Elapsed: '用时', Duration: '耗时', Tokens: '令牌', Errors: '错误',
  'Cache efficiency': '缓存效率', 'Cache Efficiency': '缓存效率', Cache: '缓存', 'Tool success': '工具成功率',
  'Tool Success': '工具成功率', Throughput: '吞吐量', 'Peak ctx': '峰值', 'Peak context': '上下文峰值',
  'Tool calls': '工具调用', 'Agent activity': '智能体活动', 'Activity by step': '按步骤查看活动',
  'Context window': '上下文窗口', 'Context occupancy': '上下文占用', 'Other issues': '其他问题',
  'Trends · earlier → later': '趋势 · 从早到晚', 'Step time': '步骤耗时', 'Tokens/step': '每步令牌',
  'Step duration': '步骤耗时', 'Tokens per step': '每步令牌', 'Tool usage': '工具用量',
  Live: '实时', 'Live session': '当前会话', Pinned: '已固定', 'manual refresh': '手动刷新',
  'Back to live': '返回当前会话', 'Return to live session': '返回当前会话', 'Next tab · Shift+Tab previous': '下一页签 · Shift+Tab 上一页签',
  'Choose tab': '选择页签', 'Next / previous issue': '下一个 / 上一个问题', 'Scroll down / up': '向下 / 向上滚动',
  'Refresh session': '刷新会话', 'Pause watch': '暂停监控', 'Start watch': '开启监控', 'Open dashboard': '打开仪表盘',
  'Restore pane': '收起面板', 'Expand pane': '展开面板', 'Close pane': '关闭面板', 'Copy URL': '复制网址',
  'Ask AI (confirm first)': '询问 AI（需确认）', 'Inspect agent spawn step': '查看启动智能体的步骤',
  'Copy dashboard URL': '复制仪表盘网址', 'Copy comparison URL': '复制对比页网址', 'Copy result': '复制结果',
  'Copy labels command': '复制标签命令', 'Copy launch command': '复制启动命令',
  'Copy answer': '复制回答', 'Copy fixes': '复制建议', 'Copy overview': '复制概览', 'Copy analysis': '复制分析',
  'Open URL': '打开网址', 'Open in pane': '在面板中打开', Previous: '上一页',
  'Copy instruction': '复制指令', 'Apply fix': '应用修复', 'Show all': '显示全部', 'Errors only': '仅看错误',
  Older: '较早', Newer: '较新', Next: '下一个', Prev: '上一个', Recent: '最近', Findings: '发现的问题',
  Activity: '活动', Pattern: '行为模式', 'Full evidence': '完整依据', 'All issues': '全部问题',
  'Recovery seen': '已恢复', 'Verify the result before retrying.': '请先确认结果，再决定是否重试。',
  'No observed issues.': '未发现问题。', 'No issues flagged.': '未发现问题。', 'Evidence unavailable': '缺少依据',
  'No tool calls recorded.': '未记录工具调用。', 'No skill calls recorded.': '未记录技能调用。',
  'No agent activity recorded.': '未记录智能体活动。', 'No bottlenecks detected.': '未发现耗时瓶颈。',
  'No clear patterns in the recorded steps yet.': '已记录的步骤中暂未发现明显模式。',
  'Issues unavailable: required evidence was not recorded.': '未记录所需依据，无法判断是否存在问题。',
  'Complete an assistant response in this session, then run /obs.': '请等待助手完成一次回复，再运行 /obs。',
  'No snapshot yet: press r or run /obs.': '暂无快照，请按 r 或运行 /obs。',
  'Breakdown unavailable. Try /context.': '暂无明细，请尝试 /context。',
  'Saved session · Only recorded context is available.': '历史会话只能查看已记录的上下文。',
  'Claude Code context': 'Claude Code 上下文', 'Esc restore': 'Esc 收起', 'Esc back': 'Esc 返回',
  'Esc prompt': 'Esc 输入', 'Esc to return to prompt': 'Esc 返回输入框', 'Esc close': 'Esc 关闭',
  'Esc to close': 'Esc 关闭', 'Ctrl+X Tab to focus': 'Ctrl+X Tab 聚焦', 'Press ? for keys': '按 ? 查看快捷键',
  'Ctrl+X Tab, then 3 for evidence': '按 Ctrl+X Tab 聚焦，再按 3 查看依据',
  'Ctrl+X Tab to focus · 3 Details': 'Ctrl+X Tab 聚焦 · 3 详情', 'Copy': '复制',
  'Waiting for session activity.': '等待会话活动。', 'Refresh failed. Try /obs doctor.': '刷新失败，请运行 /obs doctor。',
  'Session refreshed.': '会话已刷新。', 'Checking the TrajViz runtime…': '正在检查 TrajViz 运行环境…',
  'Analyzing session…': '正在分析会话…', 'Open Dashboard for detailed charts.': '打开仪表盘查看详细图表。',
  'Agent swimlane': '智能体泳道图', 'File': '文件', Reads: '读取', Writes: '写入', Name: '名称',
  Agent: '智能体', Type: '类型', Calls: '调用', On: '开', Off: '关', Ready: '就绪', Run: '运行',
  'Go to step': '跳至步骤', Inspect: '查看', 'Inspect step': '查看步骤', 'Review fix': '检查修复',
  'Full tool ranking': '完整工具排名', 'Full timeline': '完整时间线', 'Cancel loading': '取消加载',
  'Enter inspect · Esc cancel': 'Enter 查看 · Esc 取消', 'Next page': '下一页', 'Previous page': '上一页',
  'Prev step': '上一步',
  'Cancelled — no changes made': '已取消，未做任何更改。', 'AI analysis': 'AI 分析', 'Fix preview': '修复预览',
  'Opening session…': '正在打开会话…', 'Analyzing steps…': '正在分析步骤…',
  'Asking AI…': '正在询问 AI…', 'Preparing preview…': '正在准备预览…',
  'Applying the reviewed fix…': '正在应用已确认的修复…', 'Result copied.': '结果已复制。',
  'Instruction copied. No files changed.': '已复制指令，未修改任何文件。',
  'Clipboard unavailable. Select and copy the text manually.': '剪贴板不可用，请手动选择并复制文本。',
  'URL copied.': '网址已复制。', 'Clipboard unavailable. Select and copy the URL manually.': '剪贴板不可用，请手动选择并复制网址。',
  'Hotspots': '热点', 'Language': '语言', 'Keyboard shortcuts': '快捷键', 'Shortcuts': '快捷键',
  'Sessions': '会话列表', 'Result': '结果', 'Main agent peak': '主智能体峰值',
  'Browse': '浏览', 'Inspect issue': '查看问题', 'No issues': '没有问题', 'Selected issue': '已选问题',
  'Dashboard · Running': '仪表盘运行中', 'Stop dashboard': '停止仪表盘', 'Dashboard stopped.': '仪表盘已停止。',
  'No TUI dashboard is running for this session.': '当前会话没有运行中的终端仪表盘。',
  'Use Load to refresh this session.': '点击加载以刷新会话。', 'Help': '帮助', 'Overview keys': '概览快捷键',
  'Hide title': '隐藏标题', 'Loading session data…': '正在加载会话数据…', 'Press r to retry.': '按 r 重试。',
  'Setup': '安装', 'Error': '错误', 'Unable to draw the obs pane.': '无法绘制 obs 面板。',
  'Ask AI about this issue?': '向 AI 咨询此问题？', 'Apply fix?': '应用修复？', 'Update TrajViz Obs?': '更新 TrajViz Obs？',
  'Remove detached copy?': '移除独立副本？', 'Install dashboard components?': '安装仪表盘组件？',
  'No samples': '暂无数据', 'Scale unavailable': '无可用比例', 'No phases.': '暂无阶段。', 'No agents.': '暂无智能体。',
  'Spawned at': '启动于', 'Highest cost': '最高费用', 'Latest phase': '最新阶段', 'Switch language': '切换语言',
  'Inspect launch step': '查看启动步骤', 'failures unknown': '结果未知', 'No failures observed': '未观察到失败',
  'Unavailable: timing evidence is incomplete.': '耗时依据不完整，无法显示。',
  'Unavailable: tool inputs were not recorded.': '未记录工具输入，无法显示。',
  'Partial evidence: counts reflect recorded activity.': '部分依据：统计仅反映已记录的活动。',
  'First occurrence': '首次出现', 'Fix preview · OpenCode 1 supports manual review only.': '修复预览 · OpenCode 1 仅支持手动检查。',
  'Waiting for session data': '等待会话数据', 'Unread': '未读', 'New': '新', 'New result ready': '新结果已就绪',
  'Review': '检查', 'Original prompt': '原始提示词', 'Read-only preview': '只读预览', 'Remove copy': '移除副本',
  'Confirm': '确认', 'Update available': '发现新版本', 'Up to date': '已是最新版本', 'Update plan': '更新计划',
  'Before applying': '应用前注意', 'Switch interface language': '切换界面语言',
  'Compare': '对比', 'Live pane': '实时面板', 'Pin in pane': '固定在面板中', 'Export JSON': '导出 JSON',
  'AI fixes': 'AI 修复建议', 'AI analyze': 'AI 分析', 'Agents & phases': '智能体与阶段', 'Trends': '趋势',
  'This request has ended.': '此请求已结束。', 'Copy prompt': '复制提示词',
  'Copied. Close this view and paste to retry.': '已复制。关闭此视图并粘贴以重试。',
  'Review and copy the prompt to retry it in this fork. Nothing is sent automatically.': '查看并复制提示词以在此分支重试，不会自动发送。',
  'Read-only preview. Copy the proposed line for manual review.': '只读预览。可复制建议内容供手动检查。',
  'Run /obs issues for evidence and affected steps.': '运行 /obs issues 查看依据和相关步骤。',
  'Pin this saved session to inspect the evidence in Issues.': '固定此历史会话后可在“问题”页签查看依据。',
  'Use /obs pane --session with the same selection to pin this view.': '使用相同的 --session 参数运行 /obs pane 可固定此视图。',
  'Issues unavailable. Evidence was not recorded.': '缺少必要记录，无法判断问题。',
  'You can close this pane while setup continues.': '安装将在后台继续，您可以先关闭此面板。',
  'Showing the last snapshot. Press r to retry.': '当前显示上次快照。按 r 重试。',
  'Press r to retry, or x to close.': '按 r 重试，或按 x 关闭。',
  'Unable to refresh': '无法刷新', 'Command failed': '命令执行失败',
  'Fixes': '修复建议', 'Step labels': '步骤标签', 'Update check': '检查更新', 'Update': '更新',
  'Checking for updates…': '正在检查更新…', 'Updating and building TrajViz Obs…': '正在更新并构建 TrajViz Obs…',
  'Next: /obs-update to review the update.': '下一步：运行 /obs-update 查看并确认更新。',
  'The checkout is current.': '当前工作区已是最新版本。',
  'Restart DevEco Code to load the rebuilt plugin.': '请重启 DevEco Code 以加载重新构建的插件。',
  'Rebuild the DevEco adapter, then restart DevEco Code.': '请重新构建 DevEco 适配器，然后重启 DevEco Code。',
  'Finish work in sessions that share this checkout.': '请先完成共享此代码目录的其他会话。',
  'Obs will pull, install locked deps, and rebuild.': 'Obs 将拉取更新、安装锁定依赖并重新构建。',
  'Restart DevEco Code to load the update.': '完成后请重启 DevEco Code 以加载更新。',
}

/** Localize the pager's generated caption only, leaving the result itself intact. */
export function localizedPageLabel(language: Language | undefined, label: string): string {
  if (language !== 'zh-CN') return label
  const range = /^(Rows|Lines|Findings) (\d+–\d+) of (\d+)$/.exec(label)
  if (range) {
    const unit = range[1] === 'Findings' ? '项' : '行'
    return `第 ${range[2]} ${unit} · 共 ${range[3]} ${unit}`
  }
  const empty = /^No (rows|lines|findings)(?: at this offset · (\d+) total)?$/.exec(label)
  if (!empty) return label
  if (!empty[2]) return empty[1] === 'findings' ? '未发现问题' : '暂无数据'
  return `本页无数据 · 共 ${empty[2]} ${empty[1] === 'findings' ? '项' : '行'}`
}

export function tr(language: Language | undefined, english: string): string {
  if (language !== 'zh-CN') return english
  if (Object.hasOwn(labels, english)) return labels[english]!
  const numbered = /^(Step|Issue|Preview|Inspect step|Inspect launch step) (#?\d+)$/.exec(english)
  return numbered ? labels[numbered[1]!] + ' ' + numbered[2] : english
}

/** Only pass plugin-owned UI fragments here. Never pass transcript or command output. */
export function uiText(language: Language | undefined, text: string): string {
  if (language !== 'zh-CN') return text
  return text.split(' · ').map(chunk => {
    const translated = tr(language, chunk)
    if (translated !== chunk) return translated
    return chunk.replace(/^(\S+ )?([A-Z].*?)( #?\d+)?$/, (_, key, label, n) =>
      (key ?? '') + tr(language, label) + (n ?? ''))
      .replace(/\b(observed failures?|unknown outcomes?|calls?|steps?|prompts?|compactions?|issues?|files?|reads?|writes?|searches|search|agents?|tools?|tokens?|skills?|failed|success|total|more)\b/g,
        word => units[word] ?? units[word.replace(/s$/, '')] ?? word)
  }).join(' · ')
}

const units: Record<string, string> = {
  'observed failure': '次已确认失败', 'unknown outcome': '次结果未知', call: '次调用', step: '步',
  prompt: '条提示词', compaction: '次压缩', issue: '个问题', file: '个文件', read: '次读取', write: '次写入',
  search: '次搜索', searches: '次搜索', agent: '个智能体', tool: '个工具', token: '令牌', skill: '项技能', failed: '次失败',
  fail: '次失败', unknown: '未知', success: '成功率', total: '项', more: '项其他结果',
}

export function localizedIssue<T extends {title: string; title_zh?: string; suggestion?: string; suggestion_zh?: string; category?: string}>(language: Language | undefined, issue: T): T {
  if (language !== 'zh-CN') return issue
  // Preserve the specific tool name and failure instead of replacing them with a generic error category.
  let title = issue.title
  if (issue.category && issue.title_zh && !/error|bottleneck/.test(issue.category)) {
    // The translated detector name is static. Keep the measured occurrence
    // count from the original title (the citation list can be truncated).
    const count = /\s+\(\d+×\)$/.exec(title)?.[0]
    title = issue.title_zh + (count && !issue.title_zh.endsWith(count) ? count : '')
  }
  return { ...issue, title, suggestion: issue.suggestion_zh || issue.suggestion }
}

// Help keeps the original syntax column, including platform-specific flags.
const helpLabels: Record<string, string> = {
  'Start here:': '快速开始', 'In the pane': '面板操作', 'More commands': '更多命令',
  'Open the seven tabs': '打开七个页签', 'Review findings and fixes': '查看问题和改进建议',
  'Inspect a cited step': '查看指定步骤', 'Open the browser dashboard': '打开浏览器仪表盘',
  'Browse all 37 views': '浏览全部 37 个视图', 'Find a saved session': '查找历史会话',
  'Ask AI about this session': '向 AI 咨询当前会话', 'Save findings and fixes': '保存问题和建议',
  'Choose a fix to preview': '选择问题并预览修复', 'Check setup without installing': '检查运行环境，不安装组件',
  'See labeling options': '查看步骤标注选项', 'Show usage and options': '查看命令用法和选项',
  'List every command': '列出全部命令', 'Switch interface language · 切换界面语言': '切换界面语言',
  'Use /obs language to see the current setting.': '运行 /obs language 查看当前设置。',
  'This changes the agent interface only. The dashboard has its own switch.': '只影响当前智能体界面。浏览器仪表盘可单独切换语言。',
  '1–7 tabs · j/k scroll or select · ? shortcuts for this tab': '1–7 切换页签 · j/k 滚动或选择 · ? 本页快捷键',
  'r refresh · w watch · d dashboard · f expand · x close': 'r 刷新 · w 监控 · d 仪表盘 · f 展开 · x 关闭',
  '3 issues · a preview · i ask AI · 7 timeline · e errors only': '3 问题 · a 预览修复 · i 询问 AI · 7 时间线 · e 仅看错误',
  '3 issues · a review guide · i ask AI · 7 timeline · e errors only': '3 问题 · a 查看建议 · i 询问 AI · 7 时间线 · e 仅看错误',
  'Click tabs 1–7 to switch views · Refresh, Watch, Dashboard, Last result': '点击页签 1–7 切换视图 · 刷新、监控、仪表盘、上次结果',
  'Expand Health on Overview · click Details, step, Ask AI, or Preview fix': '在概览中展开健康状况 · 点击详情、步骤、询问 AI 或预览修复',
  'Use the command field at the bottom to run any /obs command': '在底部输入框运行 /obs 命令',
  '1–7 or Tab/Shift+Tab switch tabs · r refresh · w watch · d dashboard': '1–7 或 Tab/Shift+Tab 切换页签 · r 刷新 · w 监控 · d 仪表盘',
  'f expand · 0 return to live · Esc prompt · x close': 'f 展开 · 0 返回当前会话 · Esc 返回输入框 · x 关闭',
  '3 Issues · Details, step, Ask AI, Preview fix · 7 Timeline · e errors': '3 问题 · 详情、步骤、询问 AI、预览修复 · 7 时间线 · e 仅看错误',
  Diagnostics: '诊断', 'Export and review': '导出与检查', Browser: '浏览器', Compare: '对比', Models: '模型', Setup: '设置',
  'Pin a summary above the editor': '将摘要固定在编辑器上方', 'Show a session summary': '查看会话摘要',
  'Pin live metrics in the sidebar': '在侧栏固定实时指标', 'Open the live pane': '打开实时面板',
  'Close the pane and unpin the summary': '关闭面板并取消固定摘要', 'Close the live pane': '关闭实时面板',
  'List recent sessions in this project': '列出本项目的最近会话', 'List session IDs in a capture': '列出记录中的会话 ID',
  'Reopen the previous result': '重新打开上次结果', 'Summarize the session': '查看会话摘要',
  'Ranked findings and suggestions': '按优先级查看问题和建议', 'Session health': '会话健康状况',
  'Ranked findings with evidence and next steps': '按优先级查看问题、依据和下一步', 'Workflow steps': '工作流步骤',
  'Inspect a step and its tool inputs': '查看指定步骤及工具输入', 'List views or inspect one': '列出视图或查看指定视图',
  'List issue IDs and save suggestions': '列出问题编号并保存建议', 'Choose or preview a fix by issue ID': '按问题编号选择或预览修复',
  'Apply a reviewed preview': '应用已确认的预览', 'Review the original prompt in the fork': '在分支会话中查看原始提示词',
  'Compare results and review cleanup': '对比结果并查看清理方式', 'Review removing the detached copy': '检查并清理独立副本',
  'Save a ZIP of the session': '将会话保存为 ZIP', 'Export view schemas': '导出视图结构',
  'Save a standalone page': '保存独立网页', 'Show or change the default port': '查看或更改默认端口',
  'Stop the dashboard': '停止仪表盘', 'Stop the comparison server': '停止对比服务',
  'View or compare step labels': '查看或对比步骤标签', 'Ask AI or start a fresh thread': '询问 AI 或新建分析对话',
  'Leave the saved thread unchanged': '单次提问，不修改已有分析对话', 'Ask for suggested fixes': '请求修复建议',
  'Classify steps': '为步骤分类', 'Show all labeling options': '查看全部标注选项',
  'Check setup without installing packages': '检查环境，不安装依赖', 'Refresh live metrics after turns': '每轮结束后刷新指标',
  'Show or hide the status line': '显示或隐藏状态栏', 'Check for an update': '检查更新',
  'Review and confirm a plugin update': '检查并确认插件更新', 'Show destination, queue and delivery': '查看目标地址、队列及发送状态',
  'Cancel the running command': '取消当前命令', 'Open a topic or the command index': '打开指定帮助或命令目录',
  'Select a saved session or capture': '选择历史会话或记录文件', 'Select a session inside a capture': '选择记录文件中的会话',
  'Write labels to this file': '写入标签文件', 'Choose the labeling model': '选择标注模型',
  'Limit the number of steps': '限制步骤数', 'Skip user steps': '跳过用户步骤', 'Load a custom taxonomy': '加载自定义分类',
  'Set the phase for user steps': '设置用户步骤的阶段', 'Set the action for user steps': '设置用户步骤的动作',
  'Limit input characters per step': '限制每步输入字符数', 'Limit output tokens per call': '限制每次调用的输出令牌数',
  'Wait between requests': '设置请求间隔', 'Override sampling temperature': '设置采样温度',
  'Model requests may incur charges. More than four calls require confirmation.': '模型请求可能产生费用，超过四次调用需要确认。',
  'Model commands require llm=env and a configured provider.': '模型命令需要设置 llm=env 并配置模型提供商。',
  'Auto-fix requires OpenCode 2. Use /obs issue_export to review suggestions.': '自动修复需要 OpenCode 2。请用 /obs issue_export 查看建议。',
  'Steps start at 0. Use the number shown in Issues or Timeline.': '步骤从 0 开始，请查看问题或时间线中的步骤编号。',
  'Use the issue ID marked [auto-fix] in /obs issues. Step numbers differ.': '请使用 /obs issues 中标有 [auto-fix] 的问题编号，注意区分步骤编号。',
  '/obs auto_fix #3 and /obs auto_fix 3 both mean /obs auto_fix --issue 3.': '/obs auto_fix #3 和 /obs auto_fix 3 都等同于 /obs auto_fix --issue 3。',
  'Without an ID, you can choose when several fixes are available.': '省略编号且有多个可修复的问题时，会显示可选列表。',
  'Applying requires a clean Git checkout and confirmation.': '应用前需确认，且 Git 工作区必须干净。',
  'Resume the fork using the displayed command. Review and repeat the prompt.': '使用显示的命令恢复分支会话。核对并重复原提示词。',
  'Use --finish in the fork to review the verdict and promotion steps.': '在分支会话中使用 --finish 查看对比结果和采纳方法。',
  'Run cleanup in the fork for the command to use in the original session.': '在分支会话中运行 cleanup，获取应在原会话运行的命令。',
  'Cleanup requires a second confirmation. The original stays unchanged.': '清理需再次确认，原工作区保持不变。',
  'j/k or ↑/↓ scroll · PgUp/PgDn page · Home/End jump to either end': 'j/k 或 ↑/↓ 滚动 · PgUp/PgDn 翻页 · Home/End 跳至首尾',
  '7 Timeline · e errors only': '7 时间线 · e 仅看错误',
  'Overview activity · t inspect slowest step · u inspect peak token use': '概览活动 · t 查看最慢步骤 · u 查看令牌用量最高的步骤',
  'Pin a saved session with --session ID. Press 0 to return to live.': '使用 --session ID 固定历史会话。按 0 返回当前会话。',
  'The status line and obs tool always follow the live session.': '状态栏和 obs 工具始终跟随当前会话。',
  'In fullscreen use 1–7. Tab moves focus between controls.': '全屏时用 1–7 切换页签，Tab 在控件间移动焦点。',
  'o/n recent timeline pages · b/n result pages · c copy result or URL': 'o/n 浏览近期步骤 · b/n 为结果翻页 · c 复制结果或网址',
  'v full Tools or Agents view · t full Timeline': 'v 完整工具排名或智能体活动 · t 完整时间线',
  'Issues and Patterns · [ or ] change cited step · e inspect · b back': '问题和模式 · [ 或 ] 切换关联步骤 · e 查看 · b 返回',
  'On the top or open issue, e inspects the step, i asks AI, a previews a fix.': '首要问题或已展开的问题 · e 查看步骤 · i 询问 AI · a 预览修复',
  'Overview · t slowest step · u most tokens · q data quality': '概览 · t 最慢步骤 · u 令牌最多的步骤 · q 数据质量',
  '3 Issues · j/k select · e evidence · i ask AI · a preview fix': '3 问题 · j/k 选择 · e 依据 · i 询问 AI · a 预览修复',
  'Tab 4 highlights repeated behavior and unusual resource use.': '第 4 个页签显示重复行为和资源消耗异常。',
  'Inspect a cited step with /obs step <number>.': '用 /obs step <number> 查看关联步骤。',
  'Use /obs view hotspots for the original table.': '用 /obs view hotspots 查看原始表格。',
  'Use /obs patterns --json for raw hotspots.': '用 /obs patterns --json 查看原始热点数据。',
  'Tab 7 shows recent steps newest first. Press e to toggle errors only.': '第 7 个页签按从新到旧排列步骤。按 e 切换为仅看错误。',
  'Use o (older) and n (newer) to page through steps.': '按 o 查看更早的步骤，按 n 查看更新的步骤。',
  'Use /obs step N for any recorded step.': '用 /obs step N 查看任意已记录的步骤。',
  'The named session is the reference. Use --reverse for the current session.': '指定的会话作为参考。用 --reverse 改为当前会话。',
  'The first named session is the baseline. Use --reverse for the current one.': '第一个指定会话作为基准。用 --reverse 改为当前会话。',
  '--labels names the current session first, then the named sessions in order.': '--labels 先写当前会话名称，再依次写指定的会话名称。',
  'With --no-self, list at least two saved sessions and label only those runs.': '使用 --no-self 时，至少指定两个历史会话，只为它们命名。',
  'Each saved answer shows its turn in this session’s analysis thread.': '保存的每条回答都会显示在本会话分析对话中的轮次。',
  '--reset is an alias for --new. The old thread stays until a reply arrives.': '--reset 等同于 --new。新回答到达前保留原对话。',
  'Quote flags or put them after -- to include them in a question.': '问题中若含选项，请用引号包裹或放在 -- 之后。',
  'Use llm=env for --temperature or a nonzero --delay.': '使用 --temperature 或非零 --delay 需设置 llm=env。',
  'Inspect a saved run once with /obs issues --session ID.': '用 /obs issues --session ID 临时检查一个历史会话。',
  'Pin only the pane with /obs pane --session ID. Press 0 to return to live.': '用 /obs pane --session ID 仅固定面板，按 0 回到当前会话。',
  'The first snapshot enables the live summary unless you opt out.': '除非手动关闭，首次生成快照后会显示实时摘要。',
  'Errors are counted across the session. Alerts highlight the latest turn': '错误数统计整个会话。告警关注最近一轮的错误，',
  'The first analysis installs the private runtime automatically.': '第一次分析会自动安装独立的运行环境。',
  'Core checks the installed runtime. Optional features can be off.': '核心检查显示运行环境是否可用。可选功能可以关闭。',
  'Use /obs setup if the runtime needs installation or repair.': '使用 /obs setup 安装或修复运行环境。',
  'Use --check to compare versions without changing the installation.': '用 --check 对比版本，不修改现有安装。',
  'In the terminal, press y to approve or Esc to cancel.': '在终端按 y 确认，按 Esc 取消。',
  'If Obs changes, Claude Code reloads all plugins when idle.': '如果 Obs 有更新，Claude Code 会在空闲时重载全部插件。',
  'The default collector is local at 127.0.0.1:8765.': '默认收集器位于本机 127.0.0.1:8765。',
  'Run /obs telemetry_destination for the URL.': '运行 /obs telemetry_destination 查看地址。',
  'Run /obs disable_telemetry to stop recording and pause uploads.': '运行 /obs disable_telemetry 停止记录并暂停上传。',
  'Use HTTPS for remote collectors or HTTP for loopback.': '远程收集器需使用 HTTPS，本机回环地址可用 HTTP。',
  'Choose a topic from /obs help all.': '请在 /obs help all 中选择一个主题。',
  'Press g to inspect a step by number.': '按 g 输入步骤编号查看详情。',
  'Press l in the pane to reopen the last result.': '在面板按 l 重新打开上次结果。',
  '3 Issues · j/k select · e evidence · i ask AI · a review guide': '3 问题 · j/k 选择 · e 依据 · i 询问 AI · a 查看建议',
  'Press t on Timeline to browse all steps in order, including user prompts.': '在时间线中按 t 可按顺序浏览所有步骤，包括用户提示词。',
  '--max-tokens and --temperature require llm=env.': '--max-tokens 和 --temperature 需要设置 llm=env。',
  'Use Back to live or press 0 to leave a saved pane.': '选择“返回当前会话”或按 0 退出历史会话。',
  'Overview · Expand Health · 7 Timeline · e errors only': '概览 · 展开健康状况 · 7 时间线 · e 仅看错误',
  '3 Issues · open Details to inspect a step, Ask AI or Preview fix': '3 问题 · 打开详情查看步骤、询问 AI 或预览修复',
  'Run commands or switch tabs from the command field at the bottom.': '在底部输入框运行命令或切换页签。',
  'Run /obs timeline for paged steps or click a step row.': '运行 /obs timeline 分页查看，或点击某一行。',
  'Use Copy answer or Last result in the panel.': '在面板中选择“复制回答”或“上次结果”。',
  'Use Copy fixes or Last result in the panel.': '在面板中选择“复制建议”或“上次结果”。',
  'Choose Back to live or press 0 to leave a saved pane.': '选择“返回当前会话”或按 0 退出历史会话。',
  'Choose Last result in the panel to reopen the previous result.': '在面板中选择“上次结果”即可重新打开。',
  'Click a session card to open it. Choose Back to live to leave a saved pane.': '点击会话卡片打开记录，选择“返回当前会话”退出。',
  'and context above 80%. A ~ marks estimated cost.': '以及超过 80% 的上下文占用量。~ 表示估算费用。',
  'c copies an answer · l in the pane reopens the last result': 'c 复制回答 · 在面板按 l 打开上次结果',
  'c copies suggestions · l in the pane reopens the last result': 'c 复制建议 · 在面板按 l 打开上次结果',
  'l last result · b/n page results · c copy a result or URL': 'l 上次结果 · b/n 翻页 · c 复制结果或网址',
  'f expand · l last · c cancel · / command · ? help · 0 live': 'f 展开 · l 上次结果 · c 取消 · / 命令 · ? 帮助 · 0 当前会话',
  'Esc focus prompt · x close · shortcuts pause in the command field': 'Esc 返回输入框 · x 关闭 · 输入命令时暂停快捷键',
  'f expand · 0 return to live · Esc return to prompt · x close': 'f 展开 · 0 返回当前会话 · Esc 返回输入框 · x 关闭',
  'z hide or show controls': 'z 显示或隐藏控件',
  Example: '示例',
}

export function helpText(language: Language | undefined, text: string): string {
  if (language !== 'zh-CN') return text
  return text.split('\n').map(line => {
    if (line.startsWith('TrajViz for ')) return 'TrajViz · ' + line.slice('TrajViz for '.length)
    const parts = /^(\s*\S.+? {2,})(\S.*)$/.exec(line)
    const label = parts?.[2] ?? line.trim()
    const translation = Object.hasOwn(helpLabels, label) ? helpLabels[label]! : tr(language, label)
    return translation === label ? line : (parts?.[1] ?? line.slice(0, line.length - line.trimStart().length)) + translation
  }).join('\n')
}

/** Only the bridge's read-only issue menu and advisory messages have translations.
 * Keep previews, approvals, retry prompts and captured content byte-for-byte intact. */
export function commandResultText(language: Language | undefined, sub: string, text: string, data?: unknown): string {
  if (sub === 'help') return helpText(language, text)
  if (sub !== 'auto_fix' || language !== 'zh-CN' || !data || typeof data !== 'object') return text
  const doc = data as Record<string, unknown>
  if (doc.text !== text || typeof doc.text_zh !== 'string' || !doc.text_zh.trim() || doc.text_zh.length > 64_000
    || /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(doc.text_zh)
    || Object.keys(doc).some(key => !['text', 'text_zh', 'issue'].includes(key))) return text
  return doc.text_zh
}
