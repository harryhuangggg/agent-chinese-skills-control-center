import path from "node:path";
import { access, readdir } from "node:fs/promises";
import { constants } from "node:fs";
import { applyLocalization, sourceKey, sourceDisplayName, pathIdentity } from "./core.mjs";

function buckets(items, key) {
  const groups = new Map();
  for (const item of items) {
    const id = key(item);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(item);
  }
  return groups;
}

function available(command) {
  if (!/^[\w.-]+$/.test(command)) return false;
  const extensions = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat", ".com"] : [""];
  return Promise.any((process.env.PATH || "").split(path.delimiter).filter(path.isAbsolute)
    .flatMap(dir => extensions.map(ext => access(path.join(dir, command + ext), constants.X_OK))))
    .then(() => true, () => false);
}

export async function inspectCatalog(catalog, project, locked, store, directory = ".agents") {
  const health = [];
  const report = (kind, title, items = [], detail = "") =>
    health.push({ kind, title, ids: items.map(s => s.id), detail });
  const originals = catalog.skills.filter(s => !s.project_copy);
  const copies = catalog.skills.filter(s => s.project_copy);
  const translations = store.getLocalizations();
  const reviews = store.reviews();
  const hidden = new Set();
  const lockedPaths = new Set(locked.map(e => pathIdentity(path.resolve(project, e.installed_path))));
  // Project copies are not independent candidates for legacy library IDs.
  for (const [legacy, matches] of buckets(originals, s => s.legacy_id)) {
    if (matches.length !== 1 || !copies.some(c => c.legacy_id === legacy && lockedPaths.has(pathIdentity(c.source_path)))) continue;
    const skill = matches[0];
    if (skill.id.startsWith(legacy + "#")) skill.id = legacy;
    if (legacy !== skill.id) catalog.redirects[legacy] = skill.id;
    applyLocalization(skill, translations.get(skill.id) || translations.get(legacy));
    skill.ambiguous_translation = false;
  }
  for (const entry of locked) {
    const target = pathIdentity(path.resolve(project, entry.installed_path));
    const copy = copies.find(s => pathIdentity(s.source_path) === target);
    if (!copy) {
      report("broken", "项目缺少可读取的 SKILL.md", [], entry.installed_path);
      continue;
    }
    const legacy = originals.filter(s => s.legacy_id === entry.id);
    const exact = legacy.filter(s => s.content_hash === entry.source_hash);
    const source = originals.find(s => s.id === entry.id ||
      (s.legacy_id === s.id && s.id + "#" + s.path_key === entry.id)) ??
      (legacy.length === 1 ? legacy[0] : exact.length === 1 ? exact[0] : null);
    if (source) {
      hidden.add(copy);
      source.lock_id = entry.id;
      if (entry.id !== source.id) catalog.redirects[entry.id] = source.id;
      source.installed_in_project = true;
      source.availability = "project";
      if (source.content_hash !== entry.source_hash) report("update", "本地来源有更新", [source]);
    } else {
      const old = copy.id;
      copy.id = entry.id;
      delete catalog.redirects[entry.id];
      copy.source_missing = true;
      copy.source.repo_url = sourceKey(entry.source?.repo_url) ? entry.source.repo_url : null;
      copy.source.method = "安装记录";
      applyLocalization(copy, translations.get(entry.id) || translations.get(old));
      report("lost", "来源已失效，项目副本仍可用", [copy]);
    }
    if (copy.content_hash !== entry.installed_hash) report("modified", "项目副本已修改", [source || copy]);
  }
  catalog.skills = catalog.skills.filter(s => !hidden.has(s));
  const skills = catalog.skills;
  const hashes = buckets(skills, s => s.content_hash);
  const names = buckets(skills, s => s.invoke_name.toLowerCase());
  const tools = new Map();
  for (const s of skills) {
    const confirmed = reviews.get(s.id)?.confirmed_url;
    if (!s.source.repo_url && sourceKey(confirmed))
      Object.assign(s.source, { repo_url: confirmed, method: "人工确认", source_page_url: confirmed });
  }
  for (const s of skills) {
    s.installed_in_project = Boolean(s.installed_in_project || s.project_copy);
    s.name_occupied = copies.some(c => c.invoke_name.toLowerCase() === s.invoke_name.toLowerCase());
    s.candidates = [];
    if (!s.source.repo_url && !s.source_missing) {
      const known = hashes.get(s.content_hash).filter(item => item.source.repo_url && !item.source_missing);
      const urls = new Set();
      for (const url of [...known.map(item => item.source.repo_url), ...s.links]) {
        if (!sourceKey(url) || urls.has(url)) continue;
        urls.add(url);
        const matched = known.some(item => item.source.repo_url === url);
        s.candidates.push({ url, evidence: matched ? "内容指纹一致 · 高" : "正文引用 · 低" });
      }
      report("unknown", s.candidates.length ? "候选来源待确认" : "来源未知", [s]);
    }
    delete s.links;
    s.group_ids = [sourceKey(s.source.repo_url) || "source-unconfirmed"];
    if (s.invalid_metadata) report("broken", "检查 SKILL.md 的名称、描述或文件头", [s]);
    if (s.ambiguous_translation) report("legacy", "旧翻译对应多个副本，请核对", [s]);
    const translationIssue = { missing: "缺少中文", stale: "翻译已过期", needs_optimization: "中文待优化" }[s.translation_status];
    if (translationIssue) report("translation", translationIssue, [s]);
    for (const cmd of s.requirements) {
      if (!tools.has(cmd)) tools.set(cmd, available(cmd));
      if (!(await tools.get(cmd))) report("dependency", "未找到声明的命令", [s], cmd);
    }
    s.folded = false;
    s.can_fold = !s.installed_in_project && hashes.get(s.content_hash).some(other =>
      other !== s && other.invoke_name === s.invoke_name);
  }
  for (const group of hashes.values()) {
    if (group.length < 2) continue;
    for (const s of group) {
      if (s.can_fold && reviews.get(s.id)?.folded_hash === s.content_hash &&
          group.some(other => other !== s && !other.folded && other.invoke_name === s.invoke_name)) s.folded = true;
    }
    report("duplicate", "内容完全一致", group, "折叠仅影响目录显示，原文件和集合保持不变。");
  }
  for (const group of names.values()) {
    if (new Set(group.map(s => s.content_hash)).size > 1) {
      report("conflict", "同名但内容不同", group, "对比路径、摘要和版本，每次只安装一个。");
    }
  }
  const versions = skills.filter(s => s.source.repo_url && s.source.commit);
  for (const group of buckets(versions, s => [s.source.repo_url,s.source.repo_path,s.invoke_name].join("|")).values()) {
    if (new Set(group.map(s => s.source.commit)).size > 1)
      report("update", "同一来源有多个版本", group, "请比较提交版本与本地修改，确认后选择需要的版本。");
  }
  // Compare descriptions locally. Avoid treating short generic descriptions as duplicates.
  const tokens = skills.map(s => {
    const description = (s.zh_summary || s.original_description || "").toLowerCase();
    const words = description.match(/[a-z0-9-]{3,}/g) || [];
    for (const match of description.matchAll(/(?=([\u4e00-\u9fff]{2}))/g)) words.push(match[1]);
    return new Set(words.filter(w => !["the","and","for","this","skill","use","when","with","用于"].includes(w)));
  });
  const index = new Map();
  for (const [i, words] of tokens.entries()) {
    if (words.size < 4) continue;
    const overlaps = new Map();
    for (const word of words) {
      const ids = index.get(word) || [];
      for (const j of ids) overlaps.set(j, (overlaps.get(j) || 0) + 1);
      ids.push(i);
      index.set(word, ids);
    }
    for (const [j, common] of overlaps) {
      const score = common / (words.size + tokens[j].size - common);
      if (score >= 0.65 && skills[i].invoke_name !== skills[j].invoke_name)
        report("similar", "用途描述相似", [skills[j], skills[i]], "描述词重合度 " + Math.round(score * 100) + "%，仅供对比。");
    }
  }
  const projectRoot = path.join(project, directory, "skills");
  const dirs = await readdir(projectRoot, { withFileTypes: true }).catch(() => []);
  for (const dir of dirs) {
    if (dir.isDirectory() && !copies.some(s => pathIdentity(s.source_path) === pathIdentity(path.join(projectRoot, dir.name))))
      report("broken", "项目技能目录缺少可读的 SKILL.md", [], dir.name);
  }
  for (const error of catalog.errors) report("broken", "扫描失败", [], error.path + " · " + error.error);
  for (const collection of catalog.collections) {
    collection.skill_ids = collection.skill_ids.map(id => catalog.redirects[id] ?? id);
    const missing = collection.skill_ids.filter(id => !skills.some(s => s.id === id));
    if (missing.length) report("legacy", "集合包含失效或不明确的技能", [], collection.name + " · " + missing.join(", "));
  }
  catalog.groups = [...buckets(skills, s => s.group_ids[0])].map(([id, group]) => ({
    id, name: sourceDisplayName(group[0].source.repo_url), source_url: group[0].source.repo_url,
    skill_ids: group.map(s => s.id),
  }));
  catalog.health = health;
}
