"""Build the redistributable plugin from an explicit allowlist, without local settings."""
from pathlib import Path
import json
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parent.parent
version = json.loads((root / ".codex-plugin/plugin.json").read_text("utf-8"))["version"]
assert version == json.loads((root / "claude-plugin/.claude-plugin/plugin.json").read_text("utf-8"))["version"]
files = [
    "LICENSE", ".codex-plugin/plugin.json", "claude-plugin/.claude-plugin/plugin.json",
    "claude-plugin/.mcp.json", "claude-plugin/skills/center/SKILL.md",
    "skills/chinese-skill-center/SKILL.md", "skills/chinese-skill-center/agents/openai.yaml",
    "skills/manage-skills/SKILL.md", "scripts/install-skill-center.mjs", "scripts/setup.mjs",
    "Install.cmd", "Check.cmd", "Panel.cmd", "Uninstall.cmd",
    "mcp-server/ui.html", "mcp-server/panel.js",
    *("mcp-server/"+name+".mjs" for name in [
        "browser", "client", "core", "health", "localization", "runtime", "scan-cache", "server", "start"
    ]),
]
out = root / "dist" / ("Chinese-Skill-Center-" + version + ".zip")
out.parent.mkdir(exist_ok=True)
with ZipFile(out, "w", ZIP_DEFLATED) as archive:
    for name in files:
        file = root / name
        if not file.resolve().is_relative_to(root) or file.is_symlink():
            raise ValueError(name)
        archive.write(file, name)
    archive.write(root / "docs/skill-center-0.6.md", "README.md")
with ZipFile(out) as archive:
    assert archive.testzip() is None
print(out.name, len(files)+1, "files")
