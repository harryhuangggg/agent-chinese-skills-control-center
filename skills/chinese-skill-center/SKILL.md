---
name: chinese-skill-center
description: 打开中文技能目录，按来源仓库或自定义集合选择技能，安装到当前项目，并按顺序调用多个 Codex 技能。
---

# 中文技能中心

当用户想浏览、翻译、分组、安装或组合调用 Codex 技能时使用本技能。

1. 使用 `open_skill_center`，把当前任务的绝对工作目录作为 `project_path`。不要猜测其他项目路径。
2. 让用户在可视化面板中查看中文名称、用途、调用场景、原网页和安装状态。
3. 安装前让用户确认所选技能和冲突策略，再调用 `install_skills`。
4. 多技能调用必须保留用户排列的顺序；调用 `prepare_invocation` 后，由面板确认并发送返回的 `message`。
5. 如果返回 `missing_skill_ids`，先提示安装，不得跳过缺失技能。
6. 中文优化用 `start_localization_job` 启动，按批次授权调用 `save_localizations`，用 `get_localization_job` 查看进度。面板手动编辑使用 `save_localization_edits`，不得自动覆盖人工内容。
7. 技能体检读取 `list_skills` 的 `health`。用户确认后才能通过 `review_skill` 折叠、恢复副本或确认、撤销候选来源。折叠保留文件。
8. 如果宿主无法打开交互面板，提示用户从 0.6.0 分发包运行 Panel.cmd，在相同项目下选择 Codex。独立面板只生成草稿，请用户复制到会话并确认发送。
