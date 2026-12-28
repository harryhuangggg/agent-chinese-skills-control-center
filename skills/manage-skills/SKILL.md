---
name: manage-skills
description: Use when the user wants 收藏技能、最近使用、场景组合、技能体检、重复技能整理、来源确认、中文翻译或优化、翻译进度、个性化分类、多技能调用, or to install, update, sync, find, and remove skills.
---

# 管理中文技能中心

## 核心原则

中文展示、翻译进度、个性化分类和多技能调用走中文技能中心 MCP 面板；安装、更新、同步和删除走 `skills-manager-cli`。工具返回成功后才能报告成功。

## 中文技能中心工作流

用户说“打开技能中心”“开始翻译/优化中文”“补全 skills 中文”“查看翻译进度”“选择大类/多个技能调用”时：

1. 先调用 `open_skill_center(project_path)` 连接当前项目并显示面板。
2. 翻译或优化中文时，立即调用 `start_localization_job(project_path)`；不要只解释步骤，也不能只复制提示到剪贴板。
3. 模型收到面板发出的批次提示后，严格按提示调用 `save_localizations(request_id, items)`。保存当前批次后，面板会自动继续下一批。
4. 查询或监控进度时调用 `get_localization_job(project_path, job_id?)`。只有状态为 `completed` 才能说“全部完成”；进行中要报告 `completed/total`。
5. 多技能调用用面板选择个性化大类或 Skill。最终调用前使用 `prepare_invocation`；缺失、空分类或不可用 Skill 必须阻止调用，不能静默跳过。
6. 技能体检用 `list_skills` 查看 `health`，经用户确认后用 `review_skill` 折叠或恢复重复项、确认或撤销候选来源。折叠不删除原文件。

调用草稿只有在面板写入接收回执后才算“已同步”；消息发送成功后才算“已调用”。

面板搜索支持空格组合关键词、分类名和 $调用名前缀。普通刷新会复用未变化的内容哈希。如需重新核对所有文件，调用 `list_skills` 时传入 `force_refresh: true`，查看 `scan_stats`。

用户需要收藏、最近使用或场景组合时，打开中文技能中心面板。收藏跨项目共用，场景和最近使用按项目区分。载入组合只填写队列，不代表已安装或发送。用户在面板中决定是否保存任务说明。

## 命令行技能库

执行命令前确认 `skills-manager-cli` 可用；需要解析输出时加 `--json`。

```bash
skills-manager-cli --json skills list
skills-manager-cli skills search "react performance" --limit 5
skills-manager-cli skills install <source> --sync
skills-manager-cli skills check --all
skills-manager-cli skills update --all
skills-manager-cli skills sync --dry-run
skills-manager-cli skills sync
```

- 安装后用 `skills list` 或 `skills show <name>` 验证。
- 批量删除先运行 `skills remove <skill> --dry-run`；用户确认后才加 `--yes`。
- 导入其他 Agent 已有技能，先运行 `skills adopt <directory> --dry-run`。
- 没有活动预设时，不要猜测；先查看 `presets list`。

## 常见错误

- 只把翻译提示复制到剪贴板：没有创建任务，不算开始。
- 只发送批次提示但未调用 `save_localizations`：翻译不会写入技能中心。
- 把“草稿已生成”说成“已同步”：必须等面板回执。
- 安装后没加 `--sync`：技能可能进入中央库但不会出现在 Codex。
