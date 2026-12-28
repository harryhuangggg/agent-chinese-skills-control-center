# 中文技能中心 0.6.0

适用于 Codex 和 Claude Code。分发包只包含插件、浏览器面板和安装工具，不附带桌面程序、模型账号、个人数据库或第三方技能库。需要 Node.js 24 或更高版本，以及要使用的客户端 CLI。无需执行 npm install。

## Windows 快速开始

1. 将 ZIP **完整解压**至固定目录，请勿直接在压缩包中运行。保留解压目录供日后启动面板、检查与卸载。
2. 双击 **Install.cmd**。检测到一个客户端时自动为它安装。检测到两个时输入 1 选择 Codex、2 选择 Claude Code、3 两者都装。选择 0 退出。运行前请确认脚本来自可信来源。
3. 看到对应客户端的「已安装并启用」及 0.6.0 后重启客户端，打开你自己的项目。若有信任或权限提示，先核对本地路径和插件来源。
4. Codex 用户在新对话输入「打开中文技能中心」。Claude Code 用户输入 `/chinese-skill-center:center`。可在 Claude Code 中通过 `/mcp` 检查连接，或在终端运行 `claude mcp list`。
5. 需要独立图形界面时，双击 **Panel.cmd**，选择客户端并输入项目目录。页面仅监听本机回环地址，链接包含本次访问凭据，请勿分享。按 Ctrl+C 关闭本地服务。关闭浏览器标签页不会自动结束服务。

| 文件 | 用途 |
|---|---|
| Install.cmd | 安装或升级，保留现有数据 |
| Panel.cmd | 启动本地浏览器，选择要管理的项目 |
| Check.cmd | 检查 Node、客户端命令、插件版本与启用状态 |
| Uninstall.cmd | 输入 YES 确认后取消注册，保留数据库、项目副本和备份 |

## 日常使用

- 首页提供我的收藏、最近使用和五套预设组合。按空格组合关键词，或直接搜索技能调用名。收藏属于当前客户端，自定义场景按项目区分。选择技能并排序后可以保存组合，任务文字默认不随组合保存。
- 刷新使用增量扫描。遇到时间戳保留导致的显示问题，使用「完整重扫」。技能体检可比较重复技能、检查本地修改和来源状态。折叠不删除文件。
- Codex 读取用户技能、插件缓存和项目 `.agents/skills`，使用 `$技能名`。Claude Code 读取用户 `~/.claude/skills`、已启用的用户级插件标准 skills 目录和项目 `.claude/skills`。可用 `CODEX_SKILL_CENTER_ROOTS` 补充目录，Windows 路径用分号分隔，其他系统用冒号。Claude 端的额外目录按候选库处理。项目和组织策略可能限制实际可用技能。
- Claude 单技能使用 `/技能名`，插件技能使用 `/插件名:技能名`。多技能生成分步自然语言请求，不能保证模型逐项执行。若出现多个同名版本，先核对技能来源。
- Codex 嵌入式面板在宿主提供发送接口时支持直接发送。独立浏览器不接管聊天窗口，点击「生成调用草稿」后复制并粘贴到同一项目的会话中。实际发送后点「我已发送」才记录到最近使用。浏览器中文优化同样需要将每批请求复制至启用插件的客户端中。请先审阅内容，翻译请求含技能说明节选。
- 两端安装只写入各自的项目技能目录。锁文件分别为 `.skill-center/skills.lock.json` 与 `.skill-center/claude-skills.lock.json`，不互相覆盖。安装前预览清单，选择「替换」会覆盖同名目录内的本地修改。请勿将锁文件和个人数据提交到公开仓库。

## 命令行与故障排查

在解压目录运行。Windows、macOS 和 Linux 共用 Node 入口，后两者尚未在真实机器上验收。

```sh
node --version
node scripts/setup.mjs install codex
node scripts/setup.mjs install claude
node scripts/setup.mjs doctor both
node scripts/setup.mjs panel claude "项目的绝对路径"
node scripts/setup.mjs uninstall claude --yes
```

安装、检查和卸载支持 codex、claude 或 both。仅查一个客户端时用对应名字代替 both。卸载只针对本安装器管理的本地条目。不要将分享包目录作为希望管理的项目。

- 找不到 Node 时从 https://nodejs.org/ 安装 24 或更新版本，然后重新打开终端。找不到客户端时确认 `codex --version` 或 `claude --version` 成功。仅安装了图形应用不一定会提供 CLI。
- 企业策略可能禁止本地插件或 MCP。请联系管理员，不要绕过信任配置。Claude Code 在未信任的项目中可能不启动 stdio 服务。
- 浏览器没有自动弹出时，手动打开启动器打印的完整链接。只显示命令行工具时可改用 Panel.cmd。
- Codex 个人市场位于 `~/.agents/plugins/marketplace.json`，插件位于 `~/plugins/codex-chinese-skill-center`。Claude Code 使用 `~/.skill-center-local/claude-market` 的独立本地市场。安装器备份目录位于 `~/.skill-center-local/`。插件目录被占用时请先关闭相关会话并重试。
- 0.4、0.5 版 Codex 数据沿用已有 Skills Manager SQLite 文件并自动补齐新表。Claude Code 使用同目录的 `claude-skill-center.db`，避免草稿、翻译任务和最近使用互相混用。默认目录为 `~/.skills-manager`，已指定技能库位置时以配置为准。升级前建议在应用关闭后另行备份自己的数据库及项目文件，安装器只备份插件和市场文件。

## 许可

沿用 MIT License，详见 LICENSE。
