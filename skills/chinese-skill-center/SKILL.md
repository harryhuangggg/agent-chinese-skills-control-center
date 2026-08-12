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
6. 自动翻译调用 `save_localizations` 时使用 `generated`；用户亲自修改的内容使用 `edited`，不得用自动结果覆盖。
