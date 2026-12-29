import { tr, type Language } from './shared/language.js'

/** OpenCode-specific chrome. Never run session data or CLI arguments through this dictionary. */
const captions: Record<string, string> = {
  'Fresh input': '新增输入', 'Cache written': '缓存写入', '× Missing / partial': '× 缺失或不完整',
  '× Unknown': '× 未知', '△ Outlier in range': '△ 区间内有异常值', 'Occupancy': '占用率',
  'Work step': '步骤', 'tokens': '令牌', 'seconds': '秒', '% of window': '窗口占比（%）',
  'Observed failures': '已确认失败', 'Failures': '失败', 'Range': '范围', 'Unknown samples': '未知样本',
  'Token usage was not recorded.': '未记录令牌用量。', 'Step timing was not recorded.': '未记录步骤耗时。',
  'Context occupancy or its window was not recorded.': '未记录上下文用量或窗口大小。',
  'Hover to inspect values, or focus the chart and use the arrow keys.': '悬停查看数值，或聚焦图表后用方向键查看。',
  'Each bar shows the slowest measured step in its range. Recorded subagent waits are excluded when available. Timeline shows the full duration.': '每根柱显示区间内最慢的步骤，已知的子智能体等待时间已扣除。时间线显示完整耗时。',
  'Up to eight tools ranked by call count. Each bar includes every recorded call.': '按调用次数列出前八个工具。每个条形包含所有已记录的调用。',
  'Bars mark steps with recorded agent activity. Gaps can include user messages. Dense ranges group several steps.': '条形表示智能体活动，空隙可能包含用户消息。密集区间会合并多个步骤。',
  'Session metrics': '会话指标', 'Session actions': '会话操作',
  'Open the live pane for more issues.': '打开实时面板查看更多问题。',
  'No automatic fix is available for this issue.': '此问题暂无自动修复方案。',
  'Return to the live session before running auto-fix.': '请先返回当前会话再运行自动修复。',
  'Dismiss error': '关闭错误提示', 'Dismiss update notice': '关闭更新提示',
  'Complete a response and refresh to inspect this session.': '请等待助手完成一次回复，再刷新查看会话。',
  'Choose Refresh to inspect this session.': '点击刷新查看会话。',
  'No calls': '无调用', 'No recorded tool calls.': '暂无工具调用。',
  'No timeline steps yet.': '暂无步骤。', 'Review guide': '查看指南',
  'OpenCode 1 supports manual review only.': 'OpenCode 1 仅支持手动检查。',
  'Refresh the current session to preview this fix.': '刷新当前会话以预览修复。',
  'Ask AI about issue': '请 AI 分析问题', 'Inspect launch step': '查看启动步骤',
  'Spawned at step': '启动于步骤', 'Full timeline': '完整时间线',
  'Inspect step hotspots': '查看高消耗步骤', 'Full tool ranking': '完整工具排名',
  'Full ranking': '完整排名', 'Full agent activity': '完整智能体活动', 'Full activity': '全部活动',
  'Select tab': '选择标签页', 'Change cited step': '切换关联步骤', 'Next tab': '下一页签',
  'Previous tab': '上一页签', 'First / last line': '首行 / 末行', 'Cancel loading': '取消加载',
  'Toggle watch': '切换自动刷新', 'Expand / restore': '展开 / 还原',
  'Toggle full title': '显示或收起完整标题', 'Back to live session': '返回当前会话',
  'Show only errors': '仅显示错误', 'Before and after': '修复前后对比', 'Token use': 'Token 用量',
  'Tokens / step · shared scale': '每步 Token 用量 · 统一刻度', 'Cache write': '缓存写入',
  'Fresh': '新增', 'Rate': '速率', 'Outlier': '异常值', 'Flags': '标记', 'Compaction': '压缩',
  'Seconds': '秒', '% window': '窗口占比', 'Success': '成功', 'Failed': '失败',
  'Unknown': '未知', 'Window': '窗口', 'Last': '上次', 'Refreshing…': '正在刷新…',
  'Manual refresh': '手动刷新', 'Loading session data…': '正在加载会话…',
  'Command or tab name': '命令或页签名称', 'Command for saved session': '已保存会话的命令',
  'Toggle health details': '展开或收起健康详情', 'View issues and evidence': '查看问题与证据',
  'View details': '查看详情', 'Open tabs': '打开面板', 'Awaiting first turn': '等待首次回复',
  'No measured samples.': '没有测量数据。', 'Run /obs doctor': '运行 /obs doctor',
  'Help & shortcuts': '帮助与快捷键', 'Export JSON': '导出 JSON',
  'No recorded activity lanes.': '没有记录到活动。', 'Review manual fix': '查看手动修复建议',
  'Ref': '刷新', 'Saved': '已保存', 'Saved capture': '已保存的记录',
  'Agent work-step activity': '智能体活动', 'Read': '读取', 'Write': '写入', 'input': '输入',
  'output': '输出', 'cache read': '缓存读取', 'cache write': '缓存写入', 'reasoning': '推理',
  'Output': '输出', 'Succeeded': '成功', 'Unavailable': '不可用',
  'No tool activity recorded.': '暂无工具调用。', 'Window size unknown.': '窗口大小未知。',
  'Click a sample to inspect its step · hover for values': '单击样本查看步骤，悬停查看数值。',
  'Amber bars mark outliers.': '橙色柱表示异常值。',
  'Dashed lines mark compactions.': '虚线表示上下文压缩。',
  'Some measurements are missing.': '部分测量值缺失。', 'How to read this chart': '图表说明',
  'Unavailable: timing evidence is incomplete.': '时间记录不完整。',
  'Issues unavailable. Required evidence was not recorded.': '未记录所需依据，无法判断是否存在问题。',
  'Not reported': '未报告', 'reported by OpenCode': 'OpenCode 报告值', 'estimated': '估算值',
  'Good': '正常', '✓ Good': '✓ 正常', '! Warning': '! 警告', '× Needs attention': '× 需关注',
  '— Unavailable': '— 不可用', 'Warning': '警告', 'Needs attention': '需关注', 'good': '项正常',
  'unrated': '项未评估', 'warnings': '项警告', 'warning': '项警告', 'needs attention': '项需关注',
  'need attention': '项需关注', '! Partial data': '! 数据不完整', 'Retry': '重试',
  'Install': '安装', 'Update': '更新', 'Remove copy': '移除副本', 'Doctor': '检查环境',
  'Open pane': '打开面板', 'Copy summary': '复制摘要', Copied: '已复制', 'Working…': '正在处理…',
  'Loading page…': '正在加载页面…', 'Command failed': '命令执行失败',
  'Display clipped. Copy result for the complete text.': '内容已截断，复制结果可获取全文。',
  'Apply fix?': '是否应用修复？', 'Update TrajViz Obs?': '是否更新 TrajViz Obs？',
  'Ask AI about this issue?': '是否请 AI 分析此问题？', 'Proposed change': '拟议修改',
  'Enter/y confirm · Esc/n cancel': 'Enter/y 确认 · Esc/n 取消', 'Enter/y apply · Esc/n cancel': 'Enter/y 应用 · Esc/n 取消',
  'Select a session to open in the live pane:': '选择要在实时面板中打开的会话：',
  'Command result. Press c to copy, b or n to change page.': '命令结果。按 c 复制，按 b 或 n 翻页。',
  'Saved on the server:': '已保存到服务器：',
  'Open URL': '打开网址', 'Collapse': '收起', 'Browse full timeline': '查看完整时间线',
  'Back to overview': '返回概览', 'Obs command': 'Obs 命令',
  'Limit the next tool result to the relevant lines.': '将下一次工具输出限制在相关行。',
  'Read the changed section before editing it again.': '重新编辑前先查看已修改的部分。',
  'Change the search term or widen the search scope.': '更换搜索词或扩大搜索范围。',
  'Run a focused test for the changed behavior.': '针对改动运行相关测试。',
  'Inspect the failure before retrying the command.': '重试前先检查失败原因。',
  'Review the first flagged step in the dashboard.': '在仪表盘查看首个标记的步骤。',
  'Tool errors': '工具错误', 'System error': '系统错误',
  'Frequent system errors': '频繁出现系统错误', 'Failure cascade': '连续失败',
  'Fruitless search streaks': '连续搜索无结果', 'Bash-for-reading': '使用 Bash 读取文件',
  'Stalled plan items': '计划项停滞', 'Plan resets': '计划重置',
  'Failed edit retries': '编辑失败后重试', 'Repeated empty search': '重复搜索无结果',
  'Oversized tool outputs': '工具输出过大', 'Blind retry': '盲目重试',
  'User repeated a message': '重复提问', 'Code changes were never validated': '代码变更未经验证',
  'Re-read an unchanged file': '重复读取未变更文件',
  'Compactions that grew the context window': '压缩后上下文反而增加',
  'Premature compactions': '过早压缩', 'Post-compaction write': '压缩后写入',
  'Idle/queue bottleneck': '等待时间过长', 'Tool bottleneck': '工具耗时过长',
  'Context/cache bottleneck': '上下文或缓存瓶颈', 'Inference bottleneck': '推理耗时过长',
  'Tool error': '工具错误', 'Performance bottleneck': '性能瓶颈',
  'Correctness risk': '正确性风险', 'Workflow issue': '流程问题',
}

export function caption(lang: Language | undefined, label: string): string {
  if (!lang || lang === 'en') return label
  return Object.hasOwn(captions, label) ? captions[label]! : tr(lang, label)
}

/** The compact English buttons omit "page". In Chinese, use the page
 * controls rather than the separate next-item caption used by Issues. */
export function pageButtonLabel(lang: Language | undefined, direction: 'Previous' | 'Next'): string {
  return lang === 'zh-CN' ? caption(lang, direction + ' page') : direction
}

/** Only for fixed key + caption controls, never tool, agent, or session names. */
export function keyLabel(lang: Language | undefined, label: string): string {
  if (lang !== 'zh-CN') return label
  if (label[1] !== ' ') return caption(lang, label)
  return label.slice(0, 2) + caption(lang, label.slice(2))
}
