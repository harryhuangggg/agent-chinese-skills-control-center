# Codex 中文技能中心

基于 [xingkongliang/skills-manager](https://github.com/xingkongliang/skills-manager) 扩展的 Windows 桌面技能管理器与 Codex 插件。

它解决的问题很直接：当本机安装了大量 Codex Skill 后，英文名称和零散目录很难浏览，来源仓库不清楚，多个技能也不方便组合调用。本项目把技能整理成中文目录，并把“浏览、分组、安装到项目、按顺序多选调用”连成一个流程。

## 项目目标与使用场景

- 用“中文名称 + 真实 `$skill` 调用名”展示技能，快速看懂每个 Skill 的实际作用。
- 保留来源仓库、仓库内路径和原网页，方便确认技能从哪里下载。
- 允许用户建立跨仓库的个性化分类，并选择整个分类、多个分类或单个 Skill。
- 将所选 Skill 安装到当前项目的 `.agents/skills/`，而不是影响其他项目。
- 在 Codex 中按用户排列的顺序展开并调用多个真实 Skill。

适合已经安装较多 Agent Skill、需要按项目管理技能，或经常组合多个 Skill 完成设计、开发、测试与文档任务的 Codex 用户。

## 主要功能

### 中文技能目录

- 扫描用户级、项目级、插件级和 Skills Manager 中的技能。
- 显示中文名称、真实调用名、具体用途、1–4 个调用场景、原始说明和安装状态。
- 中文信息保存在 SQLite 覆盖层，不修改原始 `SKILL.md`。
- 自动生成与人工编辑分开记录；源内容变化后会提示重新优化，不会覆盖人工内容。
- 搜索可匹配中文名、英文名、调用名、用途和场景。

### 中文技能中心 0.3.0 与技能体检

插件单独使用版本号。0.3.0 保留 0.2.0 的 13 个工具，并新增 `review_skill`。在面板中可以启动中文优化、查看批次进度、手动编辑翻译，以及接收桌面端的多技能调用草稿。已发送的草稿不会再次弹出。

升级后可用 `codex plugin list --marketplace personal` 检查版本。若已打开的会话仍显示旧面板，请重新启动 Codex 后打开中文技能中心。

用 `open_skill_center` 连接项目，点击「技能体检」。`list_skills` 也会返回 `health` 检查记录。刷新会重新扫描本地目录。

- **相同副本**按完整目录内容分组。只有同名、内容一致且未安装到项目的副本可以折叠。确认后隐藏目录卡片，保留原文件和集合。点击「恢复显示」即可撤销。内容发生变化或只剩一份时自动显示。
- **同名冲突**可对比路径、摘要、提交或内容指纹。同一批次只能安装一个同名版本。「相似用途」按描述词重合度提示，不能据此自动合并。
- **来源待查**提供已知副本的内容指纹匹配和正文 GitHub 链接。核对后再确认，可在「已确认来源」撤销。`review_skill` 只修改本地目录偏好。来源移走时保留项目副本，旧翻译和集合按可唯一识别的 ID 关联。
- 体检还检查项目安装记录、手动修改、中文翻译、文件头和缺失目录。更新指本地来源与安装记录的差异。依赖仅检查文件头单行 `required-tools: [node, python]` 声明的命令是否在 PATH 中，不执行这些命令。

重新安装时先选来源技能，选择「替换项目现有」并核对覆盖清单。替换会覆盖项目内的手动修改。如果安装失败，插件会尝试回滚。若恢复也失败，请保留报错所列的 `.skill-center/.staging/` 批次目录，其中的 `backup/` 存放原文件。

### 来源分组与个性化分类

- 按下载地址对应的来源仓库展示 Skill。
- 来源仓库只表示“从哪里来”，不会被误当作可调用分类。
- 用户可以建立单层个性化分类，同一个 Skill 可加入多个分类。
- 支持调整分类内顺序、跨来源批量加入，以及删除分类但保留技能。

### 多选与整类调用

- 可混合选择“分类 A → 单个 Skill → 分类 B”。
- 分类在发送前才展开成真实 `$skill` 列表。
- 重复 Skill 按第一次出现的位置去重。
- 空分类、失效 Skill 或缺失 Skill 会阻止调用并给出明确原因。
- Codex MCP 面板可以保留选择顺序，并将最终消息发送回当前任务。

### 当前项目安装

- 只向已连接项目的 `.agents/skills/` 写入完整副本，不使用 Windows 符号链接。
- 安装时检查路径、链接、体积和同名冲突。替换前请在体检中核对项目副本是否修改。
- 创建 `.skill-center/skills.lock.json`，记录来源、版本、哈希、安装路径和本地化版本。
- 合并 `agents/openai.yaml` 中的中文显示名与简介，并保留原有图标、颜色和调用配置。

### Codex 插件与 MCP 工具

插件位于 `.codex-plugin/`，MCP 配置位于 `.mcp.json`。当前提供：

- `open_skill_center(project_path)`
- `list_skills(project_path)`
- `save_localizations(request_id, items)`
- `install_skills(project_path, skill_ids, conflict_policy)`
- `prepare_invocation(project_path, ordered_items, task_text)`
- `get_update_status(project_path)`
- `review_skill(project_path, skill_id, action, repo_url?)`
- `get_invocation_draft(project_path, after_id?)`
- `ack_invocation_draft(project_path, draft_id)`
- `mark_invocation_sent(project_path, draft_id)`
- `get_localization_status(request_id)`
- `start_localization_job(project_path)`
- `get_localization_job(project_path, job_id?)`
- `save_localization_edits(items)`

自动中文优化使用服务端签发的一次性请求，只允许保存当前候选 Skill、对应内容哈希和新版质量格式，避免错误覆盖其他记录。

### 上游 Skills Manager 能力

本项目保留上游的中央技能库、全局/项目工作区、Preset、标签、批量操作、Git 来源更新、多 Agent 同步、备份与多设备同步等功能。

## 技术说明

| 层 | 技术 |
|---|---|
| 桌面界面 | React 19、TypeScript、Vite、Tailwind CSS |
| 桌面运行时 | Tauri 2 |
| 本地后端 | Rust |
| 数据存储 | SQLite（`rusqlite` / Node SQLite） |
| Codex 连接 | 本地 STDIO MCP Server + MCP Apps UI |
| 国际化 | react-i18next |

主要目录：

```text
.codex-plugin/       Codex 插件清单
mcp-server/          MCP 服务、调用协议和嵌入式面板
skills/              插件附带的 Codex Skill
src/                 React 桌面界面
src-tauri/           Rust 后端、SQLite、安装与扫描逻辑
scripts/             构建和发布辅助脚本
```

## 安装与开发

### 安装 Codex 插件

仅使用插件需要 Node.js 24 或更高版本及 Codex。Windows 用户在仓库根目录运行以下命令。

```powershell
.\scripts\install-skill-center.ps1
codex plugin list --marketplace personal
```

重启 Codex 后输入「打开中文技能中心」。可通过 `CODEX_SKILL_CENTER_ROOTS` 指定额外的技能目录。Windows 使用分号分隔绝对路径，macOS 和 Linux 使用冒号。macOS 的安装脚本及验证范围见 [开发说明](docs/macos-development.md)。

### 桌面端环境要求

- Windows 10/11（当前首要支持平台）
- Node.js 24 或更高版本
- Rust 工具链
- Visual Studio Build Tools 的 C++ 桌面开发组件
- Tauri 2 所需的 WebView2 与系统依赖

### 安装依赖

```bash
npm ci
```

### 启动桌面开发版

```bash
npm run tauri:dev
```

### 单独启动 MCP Server

```bash
npm run mcp:skill-center
```

### 运行检查

```bash
npm run lint
npm run test:skill-center
npm run build
```

### 构建 Windows 安装包

```bash
npm run tauri:build
```

Tauri 会在 `src-tauri/target/release/bundle/` 下生成对应安装包。`dist/`、`node_modules/` 和编译缓存不应提交到 Git。

当前派生版本尚未配置独立的发布签名密钥，因此应用只提供前往本项目 Releases 页下载新版本的入口，不会自动下载或安装更新。继承自上游的自动发布工作流暂存于 `.github/workflows-disabled/`，配置独立签名密钥后再启用。

## 使用方法

1. 启动桌面技能中心，确认本机技能已经扫描出来。
2. 在 Codex 中启用本仓库的个人插件，并连接当前项目的绝对路径。
3. 在“中文技能中心”查看技能来源、中文说明和安装状态。
4. 新建个性化分类，或直接搜索并选择一个或多个 Skill。
5. 调整“已选技能与调用顺序”。分类会在预览中展开并去重。
6. 如当前项目缺少技能，先选择冲突策略并确认要安装的技能。
7. 确认后调用所选，Codex 会收到真实 `$skill` 列表和任务描述。

### 输入输出示例

选择内容：

```text
分类：前端设计
单个 Skill：webapp-testing
任务：重新设计当前页面并验证主要交互
```

发送给 Codex 的结果示例：

```text
$frontend-design $impeccable $webapp-testing

重新设计当前页面并验证主要交互
```

分类名称不会发送给 Codex，只有展开后的真实 Skill 调用名会发送。

## 数据与安全边界

- MCP 服务通过标准输入输出通信，项目路径必须先连接并重新校验。
- 长期凭据不写入仓库；本机数据库、API Key、Token 和环境变量不得提交。
- 项目安装只写入已确认项目内部的 `.agents/skills/` 和 `.skill-center/`。
- 自动本地化不会覆盖状态为 `edited` 的人工中文内容。

## 上游与致谢

本项目是在 MIT 许可的 [Skills Manager](https://github.com/xingkongliang/skills-manager) 基础上开发，保留了上游的桌面技能管理能力，并新增 Codex 中文目录、个性化分类、项目安装和多选调用流程。

## License

本项目沿用上游的 [MIT License](LICENSE)。发布派生版本时须保留原许可证与版权声明。
