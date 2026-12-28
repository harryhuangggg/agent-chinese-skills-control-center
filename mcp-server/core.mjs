import { clientConfig } from "./client.mjs";
import { createScanCache, mapLimited } from "./scan-cache.mjs";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  extractSkillExcerpt,
  getLocalizationState,
  isLowQualityLocalization,
} from "./localization.mjs";

const MAX_SKILL_BYTES = 20 * 1024 * 1024;
const LOCALIZATION_STATUSES = new Set(["generated", "edited", "stale"]);
const localizationEvidenceByCatalog = new WeakMap();

export function consumeInternalLocalizationEvidence(catalog) {
  const evidence = localizationEvidenceByCatalog.get(catalog) ?? new Map();
  localizationEvidenceByCatalog.delete(catalog);
  return evidence;
}

function normalizedSlashes(value) {
  return value.replaceAll("\\", "/");
}

function unquote(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function quoteYaml(value) {
  return JSON.stringify(String(value).replaceAll("\r", " ").replaceAll("\n", " "));
}

function parseFrontmatter(markdown) {
  const normalized = markdown.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) return {};
  const end = normalized.indexOf("\n---", 4);
  if (end < 0) return {};
  const result = {};
  for (const line of normalized.slice(4, end).split("\n")) {
    const match = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (match) result[match[1]] = unquote(match[2]);
  }
  return result;
}

export function sourceKey(repoUrl) {
  try {
    const url = new URL(repoUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return null;
    const repository = parts[1].replace(/\.git$/i, "");
    return `${url.hostname.toLowerCase()}/${parts[0]}/${repository}`.toLowerCase();
  } catch {
    return null;
  }
}

export function sourceDisplayName(repoUrl) {
  const key = sourceKey(repoUrl);
  if (!key) return "来源待确认";
  return key.split("/").slice(-2).join("/");
}

export function pathIdentity(value, platform = process.platform) {
  const resolved = path.resolve(value);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function stableLocalKey(root, platform = process.platform) {
  return `local/${createHash("sha256").update(pathIdentity(root, platform)).digest("hex").slice(0, 12)}`;
}

async function pathExists(value) {
  try {
    await stat(value);
    return true;
  } catch {
    return false;
  }
}

async function resolveRootSource(root) {
  const metadataPath = path.join(root, ".skill-source.json");
  if (await pathExists(metadataPath)) {
    try {
      const parsed = JSON.parse(await readFile(metadataPath, "utf8"));
      if (parsed && typeof parsed.repo_url === "string") {
        return {
          repo_url: parsed.repo_url.replace(/\.git$/, ""),
          repo_path: parsed.repo_path ?? null,
          commit: parsed.commit ?? null,
          demo_url: parsed.demo_url ?? null,
        };
      }
    } catch {
      // Invalid source metadata must not prevent other skills from being scanned.
    }
  }

  const gitConfig = path.join(root, ".git", "config");
  if (await pathExists(gitConfig)) {
    const content = await readFile(gitConfig, "utf8").catch(() => "");
    const rawOrigin = /\[remote\s+"origin"\][\s\S]*?\n\s*url\s*=\s*(.+)/.exec(content)?.[1]?.trim();
    const origin = rawOrigin?.replace(/^git@github\.com:/i, "https://github.com/")
      .replace(/^ssh:\/\/git@github\.com\//i, "https://github.com/");
    if (origin?.startsWith("http")) {
      return { method: "Git", repo_url: origin.replace(/\.git$/, ""), repo_path: null, commit: null, demo_url: null };
    }
  }
  return { repo_url: null, repo_path: null, commit: null, demo_url: null };
}

async function directorySource(current) {
  const source = await resolveRootSource(current);
  if (source.repo_url) return source;
  const pluginManifest = path.join(current, ".codex-plugin", "plugin.json");
  if (await pathExists(pluginManifest)) {
    try {
      const parsed = JSON.parse(await readFile(pluginManifest, "utf8"));
      const repoUrl = typeof parsed.repository === "string" ? parsed.repository : null;
      const homepage = typeof parsed.homepage === "string" ? parsed.homepage : null;
      if (repoUrl?.startsWith("http")) {
        return {
          method: "插件清单", repo_url: repoUrl.replace(/\.git$/, ""),
          repo_path: null,
          commit: null,
          demo_url: homepage?.startsWith("http") ? homepage : null,
        };
      }
    } catch {
      // One malformed plugin manifest must not hide its remaining skills.
    }
  }
  return null;
}

function sourceResolver() {
  const pending = new Map();
  return async (directory, root) => {
    let current = directory;
    while (isWithin(root, current)) {
      if (!pending.has(current)) pending.set(current, directorySource(current));
      const source = await pending.get(current);
      if (source) return source;
      if (current === root) break;
      current = path.dirname(current);
    }
    return { repo_url: null, repo_path: null, commit: null, demo_url: null };
  };
}

async function findSkillDirectories(root) {
  const found = [];
  const errors = [];
  async function visit(directory) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      errors.push({ path: directory, error: error.message });
      return;
    }
    const marker = entries.find(
      (entry) => entry.isFile() && (entry.name === "SKILL.md" || entry.name === "skill.md"),
    );
    if (marker) {
      found.push({ directory, marker: marker.name });
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name === ".git") continue;
      await visit(path.join(directory, entry.name));
    }
  }
  await visit(root);
  return { found, errors };
}

async function hashDirectory(directory, cache, pathKey, markdown) {
  const files = [];
  // A marker edit must invalidate even if the file's size and timestamp are preserved.
  const signature = cache && createHash("sha256").update(markdown);

  let totalBytes = 0;
  async function visit(current, relative = "") {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) throw new Error(`Symbolic links are not allowed: ${entry.name}`);
      const absolute = path.join(current, entry.name);
      const rel = normalizedSlashes(path.join(relative, entry.name));
      if (entry.isDirectory()) {
        await visit(absolute, rel);
      } else if (entry.isFile()) {
        const info = await lstat(absolute, { bigint: true });
        if (!info.isFile()) throw new Error("文件类型已变化，请刷新");
        totalBytes += Number(info.size);
        if (totalBytes > MAX_SKILL_BYTES) {
          throw new Error(`Skill exceeds ${MAX_SKILL_BYTES} bytes`);
        }
        signature?.update(JSON.stringify([rel, String(info.size), String(info.ino),
          String(info.mtimeNs), String(info.ctimeNs)]));
        files.push({ rel, absolute });
      }
    }
  }
  await visit(directory);
  async function compute() {
    // Keep the 0.3.0 lock format: traversal order and raw file bytes are significant.
    const hash = createHash("sha256");
    for (const { rel, absolute } of files) {
      hash.update(rel);
      hash.update(await readFile(absolute));
    }
    return hash.digest("hex");
  }
  const hash = cache ? await cache.resolve(pathKey, signature.digest("hex"), compute) : await compute();
  return { hash, totalBytes };
}

export function skillsManagerConfigPaths({
  platform = process.platform,
  env = process.env,
  home = env.USERPROFILE || env.HOME || os.homedir(),
} = {}) {
  if (platform === "win32") {
    return env.APPDATA ? [path.join(env.APPDATA, "skills-manager", "repo-config.json")] : [];
  }
  if (platform === "darwin") {
    return home
      ? [path.join(home, "Library", "Application Support", "skills-manager", "repo-config.json")]
      : [];
  }
  const configHome = env.XDG_CONFIG_HOME || (home && path.join(home, ".config"));
  return configHome ? [path.join(configHome, "skills-manager", "repo-config.json")] : [];
}

export function defaultDataDirectory({
  platform = process.platform,
  env = process.env,
  home = env.USERPROFILE || env.HOME || os.homedir(),
  readFileSync = fs.readFileSync,
} = {}) {
  const configCandidates = skillsManagerConfigPaths({ platform, env, home });
  for (const configPath of configCandidates) {
    try {
      const configured = JSON.parse(readFileSync(configPath, "utf8"))?.repo_path;
      if (typeof configured === "string" && path.isAbsolute(configured)) return configured;
    } catch {
      // Fall back to the Skills Manager default when no custom repository is configured.
    }
  }
  if (home) return path.join(home, ".skills-manager");
  if (platform === "win32" && env.LOCALAPPDATA) {
    return path.join(env.LOCALAPPDATA, "CodexSkillCenter");
  }
  return path.join(os.homedir(), ".codex", "skill-center");
}

export function defaultDatabasePath() {
  return path.join(defaultDataDirectory(), "skills-manager.db");
}

function equivalentProjectPaths(projectPath) {
  const paths = [projectPath];
  if (/^\\\\\?\\[A-Za-z]:\\/.test(projectPath)) {
    paths.push(projectPath.slice(4));
  } else if (/^[A-Za-z]:\\/.test(projectPath)) {
    paths.push(`\\\\?\\${projectPath}`);
  }
  return [...new Set(paths)];
}

export class SkillCenterStore {
  constructor(
    databasePath = defaultDatabasePath(),
    { platform = process.platform, canonicalizePathSync = fs.realpathSync.native } = {},
  ) {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    this.databasePath = databasePath;
    this.platform = platform;
    this.canonicalizePathSync = canonicalizePathSync;
    this.db = new DatabaseSync(databasePath);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS skill_center_favorites (
        skill_id TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS skill_center_scenarios (
        id TEXT PRIMARY KEY,
        project_path TEXT NOT NULL,
        name TEXT NOT NULL COLLATE NOCASE,
        skill_ids TEXT NOT NULL,
        task_text TEXT NOT NULL,
        UNIQUE(project_path, name)
      );
      CREATE TABLE IF NOT EXISTS skill_scan_cache (
        path_hash TEXT PRIMARY KEY,
        signature TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        updated INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS catalog_reviews (
        skill_id TEXT PRIMARY KEY,
        confirmed_url TEXT,
        folded_hash TEXT
      );
      CREATE TABLE IF NOT EXISTS localizations (
        skill_id TEXT PRIMARY KEY,
        zh_name TEXT NOT NULL,
        zh_summary TEXT NOT NULL,
        use_cases_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'generated',
        source_hash TEXT,
        quality_version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        skill_ids_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS project_bindings (
        project_path TEXT PRIMARY KEY,
        session_token TEXT NOT NULL,
        connected_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS invocation_drafts (
        id TEXT PRIMARY KEY,
        project_path TEXT NOT NULL,
        ordered_items_json TEXT NOT NULL DEFAULT '[]',
        ordered_skill_ids_json TEXT NOT NULL,
        invoke_names_json TEXT NOT NULL,
        task_text TEXT NOT NULL,
        message TEXT NOT NULL,
        missing_collection_ids_json TEXT NOT NULL DEFAULT '[]',
        missing_skill_ids_json TEXT NOT NULL DEFAULT '[]',
        empty_collection_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending',
        acknowledged_at TEXT,
        sent_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS localization_jobs (
        id TEXT PRIMARY KEY,
        project_path TEXT NOT NULL,
        status TEXT NOT NULL,
        total INTEGER NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        next_index INTEGER NOT NULL DEFAULT 0,
        candidates_json TEXT NOT NULL DEFAULT '[]',
        current_batch_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_localization_jobs_project_updated
        ON localization_jobs(project_path, updated_at DESC);
      CREATE TABLE IF NOT EXISTS skill_source_origins (
        skill_id TEXT PRIMARY KEY,
        repo_url TEXT NOT NULL,
        repo_path TEXT,
        detection_method TEXT NOT NULL,
        confidence TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const localizationColumns = new Set(
      this.db.prepare("PRAGMA table_info(localizations)").all().map((column) => column.name),
    );
    if (!localizationColumns.has("quality_version")) {
      this.db.exec("ALTER TABLE localizations ADD COLUMN quality_version INTEGER NOT NULL DEFAULT 1");
    }
    const invocationDraftColumns = new Set(
      this.db.prepare("PRAGMA table_info(invocation_drafts)").all().map((column) => column.name),
    );
    for (const [column, definition] of [
      ["ordered_items_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["missing_collection_ids_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["empty_collection_ids_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["status", "TEXT NOT NULL DEFAULT 'pending'"],
      ["acknowledged_at", "TEXT"],
      ["sent_at", "TEXT"],
    ]) {
      if (!invocationDraftColumns.has(column)) {
        this.db.exec(`ALTER TABLE invocation_drafts ADD COLUMN ${column} ${definition}`);
      }
    }
  }

  reviews() {
    return new Map(this.db.prepare("SELECT * FROM catalog_reviews").all().map(row => [row.skill_id, row]));
  }

  review(skill, action, url, skills) {
    const previous = this.reviews().get(skill.id);
    let confirmed = previous?.confirmed_url ?? null;
    let folded = previous?.folded_hash ?? null;
    if (action === "confirm_source") {
      if (!skill.candidates.some(candidate => candidate.url === url)) throw Error("来源不在候选列表中");
      confirmed = url;
    } else if (action === "clear_source") {
      confirmed = null;
    } else if (action === "fold") {
      if (skill.installed_in_project || !skills.some(other => other.id !== skill.id &&
          !other.folded && other.content_hash === skill.content_hash && other.invoke_name === skill.invoke_name))
        throw Error("只能折叠具有相同名称与内容的非项目副本，且必须保留一份");
      folded = skill.content_hash;
    } else if (action === "restore") {
      folded = null;
    } else throw Error("未知操作");
    this.db.prepare("INSERT OR REPLACE INTO catalog_reviews VALUES (?, ?, ?)").run(skill.id, confirmed, folded);
  }

  saveLocalizations(items) {
    const statement = this.db.prepare(`
      INSERT INTO localizations
        (skill_id, zh_name, zh_summary, use_cases_json, status, source_hash, quality_version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(skill_id) DO UPDATE SET
        zh_name=CASE WHEN localizations.status='edited' AND excluded.status!='edited'
          THEN localizations.zh_name ELSE excluded.zh_name END,
        zh_summary=CASE WHEN localizations.status='edited' AND excluded.status!='edited'
          THEN localizations.zh_summary ELSE excluded.zh_summary END,
        use_cases_json=CASE WHEN localizations.status='edited' AND excluded.status!='edited'
          THEN localizations.use_cases_json ELSE excluded.use_cases_json END,
        status=CASE
          WHEN localizations.status='edited' AND excluded.status!='edited' THEN localizations.status
          ELSE excluded.status
        END,
        quality_version=CASE
          WHEN localizations.status='edited' AND excluded.status!='edited'
            THEN localizations.quality_version
          ELSE excluded.quality_version
        END,
        source_hash=excluded.source_hash,
        updated_at=excluded.updated_at
    `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const item of items) {
        if (!item?.skill_id || !item?.zh_name || !item?.zh_summary) {
          throw new Error("skill_id, zh_name and zh_summary are required");
        }
        const status = LOCALIZATION_STATUSES.has(item.status) ? item.status : "generated";
        const qualityVersion = Number.isInteger(item.quality_version) && item.quality_version >= 1
          ? item.quality_version
          : 1;
        statement.run(
          item.skill_id,
          item.zh_name,
          item.zh_summary,
          JSON.stringify(Array.isArray(item.use_cases) ? item.use_cases : []),
          status,
          item.source_hash ?? null,
          qualityVersion,
          new Date().toISOString(),
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { saved: items.length };
  }

  getLocalizations() {
    const rows = this.db.prepare("SELECT * FROM localizations").all();
    return new Map(
      rows.map((row) => [
        row.skill_id,
        {
          zh_name: row.zh_name,
          zh_summary: row.zh_summary,
          use_cases: JSON.parse(row.use_cases_json),
          status: row.status,
          source_hash: row.source_hash,
          quality_version: row.quality_version,
        },
      ]),
    );
  }

  getManagedSkillSources(platform = this.platform) {
    try {
      const rows = this.db
        .prepare(`
          SELECT s.id, s.name, s.description, s.source_ref, s.source_ref_resolved,
                 s.source_subpath, s.source_revision, s.central_path, s.content_hash,
                 o.repo_url AS origin_repo_url, o.repo_path AS origin_repo_path
          FROM skills s
          LEFT JOIN skill_source_origins o ON o.skill_id = s.id
        `)
        .all();
      return new Map(
        rows.map((row) => [
          (() => {
            try {
              return pathIdentity(this.canonicalizePathSync(row.central_path), platform);
            } catch {
              return pathIdentity(row.central_path, platform);
            }
          })(),
          {
            id: row.id,
            name: row.name,
            description: row.description,
            repo_url: row.origin_repo_url || row.source_ref_resolved || row.source_ref,
            repo_path: row.origin_repo_path || row.source_subpath,
            commit: row.source_revision,
            content_hash: row.content_hash,
          },
        ]),
      );
    } catch {
      return new Map();
    }
  }

  getManagedSkillRoots() {
    try {
      return this.db
        .prepare("SELECT DISTINCT central_path FROM skills WHERE central_path IS NOT NULL")
        .all()
        .map((row) => row.central_path)
        .filter((value) => typeof value === "string" && path.isAbsolute(value));
    } catch {
      return [];
    }
  }

  saveCollection({ id = randomUUID(), name, description = "", skill_ids = [] }) {
    if (!name?.trim()) throw new Error("Collection name is required");
    const duplicate = this.db
      .prepare("SELECT id FROM collections WHERE lower(trim(name))=lower(trim(?)) AND id<>?")
      .get(name, id);
    if (duplicate) throw new Error("Collection name already exists");
    this.db
      .prepare(`
        INSERT INTO collections (id, name, description, skill_ids_json, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description,
          skill_ids_json=excluded.skill_ids_json, updated_at=excluded.updated_at
      `)
      .run(id, name.trim(), description, JSON.stringify(skill_ids), new Date().toISOString());
    return id;
  }

  listCollections() {
    return this.db
      .prepare("SELECT id, name, description, skill_ids_json FROM collections ORDER BY name")
      .all()
      .map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description ?? "",
        skill_ids: JSON.parse(row.skill_ids_json),
      }));
  }

  connectProject(projectPath) {
    const token = randomUUID();
    this.db
      .prepare(`
        INSERT INTO project_bindings (project_path, session_token, connected_at)
        VALUES (?, ?, ?)
        ON CONFLICT(project_path) DO UPDATE SET session_token=excluded.session_token,
          connected_at=excluded.connected_at
      `)
      .run(projectPath, token, new Date().toISOString());
    return token;
  }

  saveInvocationDraft(draft) {
    this.db
      .prepare(`
        INSERT INTO invocation_drafts
          (id, project_path, ordered_items_json, ordered_skill_ids_json, invoke_names_json,
           task_text, message, missing_collection_ids_json, missing_skill_ids_json,
           empty_collection_ids_json, status, acknowledged_at, sent_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        draft.id,
        draft.project_path,
        JSON.stringify(draft.ordered_items ?? []),
        JSON.stringify(draft.ordered_skill_ids),
        JSON.stringify(draft.invoke_names),
        draft.task_text,
        draft.message,
        JSON.stringify(draft.missing_collection_ids ?? []),
        JSON.stringify(draft.missing_skill_ids ?? []),
        JSON.stringify(draft.empty_collection_ids ?? []),
        draft.status ?? "pending",
        draft.acknowledged_at ?? null,
        draft.sent_at ?? null,
        draft.created_at,
      );
  }

  latestInvocationDraft(projectPath) {
    const projectPaths = equivalentProjectPaths(projectPath);
    const placeholders = projectPaths.map(() => "?").join(", ");
    return this.#invocationDraftFromRow(
      this.db
        .prepare(`SELECT * FROM invocation_drafts WHERE project_path IN (${placeholders}) ORDER BY created_at DESC LIMIT 1`)
        .get(...projectPaths),
    );
  }

  #invocationDraftFromRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      project_path: row.project_path,
      ordered_items: JSON.parse(row.ordered_items_json || "[]"),
      ordered_skill_ids: JSON.parse(row.ordered_skill_ids_json),
      invoke_names: JSON.parse(row.invoke_names_json),
      task_text: row.task_text,
      message: row.message,
      missing_collection_ids: JSON.parse(row.missing_collection_ids_json || "[]"),
      missing_skill_ids: JSON.parse(row.missing_skill_ids_json),
      empty_collection_ids: JSON.parse(row.empty_collection_ids_json || "[]"),
      status: row.status ?? "pending",
      acknowledged_at: row.acknowledged_at ?? null,
      sent_at: row.sent_at ?? null,
      created_at: row.created_at,
    };
  }

  getInvocationDraft(id) {
    return this.#invocationDraftFromRow(
      this.db.prepare("SELECT * FROM invocation_drafts WHERE id=?").get(id),
    );
  }

  acknowledgeInvocationDraft(id) {
    const timestamp = new Date().toISOString();
    const result = this.db
      .prepare(`
        UPDATE invocation_drafts
        SET status=CASE WHEN status='sent' THEN status ELSE 'acknowledged' END,
            acknowledged_at=COALESCE(acknowledged_at, ?)
        WHERE id=?
      `)
      .run(timestamp, id);
    if (!result.changes) throw new Error("Invocation draft was not found");
    return this.getInvocationDraft(id);
  }

  markInvocationDraftSent(id) {
    const timestamp = new Date().toISOString();
    const result = this.db
      .prepare(`
        UPDATE invocation_drafts
        SET status='sent', acknowledged_at=COALESCE(acknowledged_at, ?), sent_at=COALESCE(sent_at, ?)
        WHERE id=?
      `)
      .run(timestamp, timestamp, id);
    if (!result.changes) throw new Error("Invocation draft was not found");
    return this.getInvocationDraft(id);
  }

  panelData(project, redirects) {
    const paths = equivalentProjectPaths(project);
    const recent = new Map();
    const sent = this.db.prepare(`
      SELECT ordered_skill_ids_json, sent_at FROM invocation_drafts
      WHERE project_path IN (${paths.map(() => "?").join(",")})
        AND status='sent' AND sent_at IS NOT NULL
      ORDER BY sent_at DESC, rowid DESC LIMIT 200
    `).all(...paths);
    for (const row of sent) {
      for (const key of JSON.parse(row.ordered_skill_ids_json)) {
        const id = redirects[key] ?? key;
        if (!recent.has(id)) recent.set(id, { id, sent_at: row.sent_at });
      }
      if (recent.size >= 24) break;
    }
    const favorites = this.db.prepare(
      "SELECT skill_id FROM skill_center_favorites ORDER BY rowid DESC"
    ).all().map(row => redirects[row.skill_id] ?? row.skill_id);
    const scenarios = this.db.prepare(
      "SELECT id, name, skill_ids, task_text FROM skill_center_scenarios WHERE project_path=? ORDER BY rowid DESC"
    ).all(project).map(row => ({
      ...row, skill_ids: JSON.parse(row.skill_ids).map(id => redirects[id] ?? id),
    }));
    return { favorites: [...new Set(favorites)], recent: [...recent.values()].slice(0, 24), scenarios };
  }

  updatePanel(project, args, known, redirects) {
    const { action, skill_id: id } = args;
    switch (action) {
      case "read": break;
      case "favorite":
        if (!known.has(id)) throw Error("技能已失效，请刷新目录");
        this.db.prepare("INSERT OR IGNORE INTO skill_center_favorites VALUES (?)").run(id);
        break;
      case "unfavorite": {
        if (!id) throw Error("请选择技能");
        const remove = this.db.prepare("DELETE FROM skill_center_favorites WHERE skill_id=?");
        remove.run(id);
        for (const [old, current] of Object.entries(redirects)) if (current === id) remove.run(old);
        break;
      }
      case "save": {
        const name = args.name?.trim();
        const task = args.task_text ?? "";
        const ids = args.skill_ids;
        if (!name || name.length > 60 || typeof task !== "string" || task.length > 10000)
          throw Error("组合名称为 1–60 字，任务说明最多 10000 字");
        if (!Array.isArray(ids) || !ids.length || ids.some(key=>!known.has(key)))
          throw Error("请选择有效的技能");
        const keys = [...new Set(ids)];
        if (new Set(keys.map(key=>known.get(key))).size !== keys.length)
          throw Error("同名技能只可选择一个版本");
        const values = [name, JSON.stringify(keys), task];
        try {
          if (args.scenario_id) {
            const updated = this.db.prepare(`UPDATE skill_center_scenarios SET name=?, skill_ids=?, task_text=?
              WHERE id=? AND project_path=?`).run(...values, args.scenario_id, project);
            if (!updated.changes) throw Error("未找到本项目的组合");
          } else {
            this.db.prepare(`INSERT INTO skill_center_scenarios (name,skill_ids,task_text,id,project_path)
              VALUES (?,?,?,?,?)`).run(...values, randomUUID(), project);
          }
        } catch (error) {
          if (error.errcode === 2067) throw Error("本项目已有同名组合，请换个名称或更新原组合");
          throw error;
        }
        break;
      }
      case "delete":
        if (!args.scenario_id || !this.db.prepare(
          "DELETE FROM skill_center_scenarios WHERE id=? AND project_path=?"
        ).run(args.scenario_id, project).changes) throw Error("未找到本项目的组合");
        break;
      default: throw Error("未知面板操作");
    }
    return this.panelData(project, redirects);
  }

  saveLocalizationJob(job) {
    this.db
      .prepare(`
        INSERT INTO localization_jobs
          (id, project_path, status, total, completed, failed, next_index,
           candidates_json, current_batch_json, error, created_at, updated_at, completed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          project_path=excluded.project_path,
          status=excluded.status,
          total=excluded.total,
          completed=excluded.completed,
          failed=excluded.failed,
          next_index=excluded.next_index,
          candidates_json=excluded.candidates_json,
          current_batch_json=excluded.current_batch_json,
          error=excluded.error,
          updated_at=excluded.updated_at,
          completed_at=excluded.completed_at
      `)
      .run(
        job.id,
        job.project_path,
        job.status,
        job.total,
        job.completed,
        job.failed,
        job.next_index,
        JSON.stringify(job.candidates ?? []),
        job.current_batch == null ? null : JSON.stringify(job.current_batch),
        job.error ?? null,
        job.created_at,
        job.updated_at,
        job.completed_at ?? null,
      );
    return job;
  }

  #localizationJobFromRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      project_path: row.project_path,
      status: row.status,
      total: Number(row.total),
      completed: Number(row.completed),
      failed: Number(row.failed),
      next_index: Number(row.next_index),
      candidates: JSON.parse(row.candidates_json || "[]"),
      current_batch: row.current_batch_json ? JSON.parse(row.current_batch_json) : null,
      error: row.error ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
      completed_at: row.completed_at ?? null,
    };
  }

  getLocalizationJob(id) {
    return this.#localizationJobFromRow(
      this.db.prepare("SELECT * FROM localization_jobs WHERE id=?").get(id),
    );
  }

  latestLocalizationJob(projectPath) {
    const projectPaths = equivalentProjectPaths(projectPath);
    const placeholders = projectPaths.map(() => "?").join(", ");
    return this.#localizationJobFromRow(
      this.db
        .prepare(`SELECT * FROM localization_jobs WHERE project_path IN (${placeholders}) ORDER BY updated_at DESC LIMIT 1`)
        .get(...projectPaths),
    );
  }

  findLocalizationJobByRequestId(requestId) {
    const rows = this.db
      .prepare("SELECT * FROM localization_jobs WHERE current_batch_json IS NOT NULL ORDER BY updated_at DESC")
      .all();
    for (const row of rows) {
      const job = this.#localizationJobFromRow(row);
      if (job.current_batch?.request_id === requestId) return job;
    }
    return null;
  }

  close() {
    this.db.close();
  }
}

export function applyLocalization(skill, translation) {
  skill.zh_name = translation?.zh_name || null;
  skill.zh_summary = translation?.zh_summary || null;
  skill.use_cases = translation?.use_cases || [];
  skill.translation_status = getLocalizationState({source_hash: skill.content_hash, localization: translation || null});
  skill.quality_version = translation?.quality_version ?? null;
  skill.localization_source_hash = translation?.source_hash ?? null;
  skill.localization_low_quality = isLowQualityLocalization(translation || null);
}

export async function scanSkills({
  roots,
  store,
  platform = store.platform ?? process.platform,
  readSkillDocument = readFile,
  collectLocalizationEvidence = false,
  forceRefresh = false,
  canonicalizePath = realpath,
}) {
  const localizations = store.getLocalizations();
  const managedSources = store.getManagedSkillSources(platform);
  const skills = [];
  const errors = [];
  const seenPaths = new Set();
  const excerpts = new Map();
  const cache = createScanCache(store.db, forceRefresh);
  const resolveSource = sourceResolver();
  const discoveries = await mapLimited(roots, async entry => {
    const requested = path.resolve(typeof entry === "string" ? entry : entry.path);
    const scope = typeof entry === "string" ? "global" : (entry.scope ?? "global");
    try {
      const root = await canonicalizePath(requested);
      const discovery = await findSkillDirectories(root);
      errors.push(...discovery.errors);
      return discovery.found.map(item => ({ item, root, scope, namespace:entry.namespace }));
    } catch (error) {
      if (error.code !== "ENOENT") errors.push({ path: requested, error: error.message });
      return [];
    }
  });
  const candidates = await mapLimited(discoveries.flat(), async entry => {
    const dir = entry.item.directory;
    const canonical = await canonicalizePath(dir).catch(() => path.resolve(dir));
    return { ...entry, canonical, pathKey: pathIdentity(canonical, platform) };
  });
  const unique = candidates.filter(({ pathKey }) => {
    if (seenPaths.has(pathKey)) return false;
    seenPaths.add(pathKey);
    return true;
  });
  const records = await mapLimited(unique, async ({ item, root, scope, canonical, pathKey, namespace }) => {
    try {
      const source = await resolveSource(item.directory, root);
      const managed = managedSources.get(pathIdentity(canonical, platform));
      const documentPath = path.join(item.directory, item.marker);
      let markdown = "";
      let documentReadError = null;
      try {
        markdown = await readSkillDocument(documentPath, "utf8");
      } catch (error) {
        documentReadError = error;
        errors.push({ path: documentPath, error: error.message });
      }
      const metadata = documentReadError ? {} : parseFrontmatter(markdown);
      const shortName = managed?.name || metadata.name || path.basename(item.directory);
      const invokeName = namespace ? namespace + ":" + shortName : shortName;
      const relativePath = normalizedSlashes(path.relative(root, item.directory));
      const rawRepo = sourceKey(managed?.repo_url) ? managed.repo_url.replace(/\.git$/, "") : source.repo_url;
      const repoUrl = sourceKey(rawRepo) ? rawRepo : null;
      const key = sourceKey(repoUrl) ?? "source-unconfirmed";
      const legacy_id = managed?.id || `${key}::${relativePath || invokeName}`;
      const id = managed?.id || (repoUrl ? legacy_id : stableLocalKey(canonical, platform));
      const content = documentReadError
        ? {
          hash: createHash("sha256")
            .update("unreadable-skill-document\0")
            .update(managed?.id || canonical.toLowerCase())
            .update("\0")
            .update(managed?.content_hash || "")
            .digest("hex"),
          totalBytes: 0,
        }
        : await hashDirectory(item.directory, cache, pathKey, markdown);
      if (collectLocalizationEvidence) excerpts.set(canonical, extractSkillExcerpt(markdown));
      const repoPath = managed?.repo_path || source.repo_path || relativePath;
      const commit = managed?.commit || source.commit;
      const sourcePage = repoUrl
        ? `${repoUrl}/tree/${commit || "main"}/${repoPath}`
        : null;
      return {
        id,
        invoke_name: invokeName,
        plugin_namespace: namespace || undefined,
        original_name: invokeName,
        original_description: managed?.description || metadata.description || "",
        legacy_id,
        path_key: stableLocalKey(canonical, platform),
        project_copy: scope === "project",
        invalid_metadata: !metadata.name || !metadata.description || !/^[A-Za-z0-9][\w.-]*$/.test(metadata.name),
        requirements: (metadata["required-tools"] || "").replace(/[\[\]"']/g, "").split(/[,\s]+/).filter(Boolean),
        links: repoUrl ? [] : [...new Set(Array.from(markdown.matchAll(/https:\/\/github\.com\/[\w-]+\/[\w.-]+/gi),
          match => match[0].replace(/\.+$/, "").replace(/\.git$/, "")))].slice(0, 5),
        source: {
          method: managed?.repo_url?.startsWith("http") ? "技能库" : source.method || (repoUrl ? "来源文件" : null),
          repo_url: repoUrl,
          repo_path: repoPath,
          commit,
          source_page_url: sourcePage,
          demo_url: /^https:\/\//i.test(source.demo_url) ? source.demo_url : sourcePage || repoUrl,
        },
        source_path: canonical,
        content_hash: content.hash,
        total_bytes: content.totalBytes,
        availability: scope,
        group_ids: [key],
      };
    } catch (error) {
      errors.push({ path: item.directory, error: error.message });
      return null;
    }
  });
  skills.push(...records.filter(Boolean));
  cache.flush();
  const aliases = new Map();
  for (const skill of skills) {
    const matches = aliases.get(skill.legacy_id) || [];
    matches.push(skill);
    aliases.set(skill.legacy_id, matches);
  }
  const redirects = Object.create(null);
  for (const [legacy, matches] of aliases) {
    const previous = localizations.get(legacy);
    const exact = matches.filter(item => item.content_hash === previous?.source_hash);
    for (const skill of matches) {
      if (matches.length > 1 && skill.id === legacy) skill.id += "#" + stableLocalKey(skill.source_path, platform);
      if (matches.length === 1 && legacy !== skill.id) redirects[legacy] = skill.id;
      const fallback = matches.length === 1 || (exact.length === 1 && exact[0] === skill);
      applyLocalization(skill, localizations.get(skill.id) || (fallback && previous));
      if (!fallback && previous && exact.length !== 1) skill.ambiguous_translation = true;
    }
  }
  skills.sort((a, b) => (a.zh_name || a.invoke_name).localeCompare(b.zh_name || b.invoke_name));
  const grouped = new Map();
  for (const skill of skills) {
    const groupId = skill.group_ids[0];
    const group = grouped.get(groupId) ?? {
      id: groupId,
      name: skill.source.repo_url ? sourceDisplayName(skill.source.repo_url) : "来源待确认",
      source_url: skill.source.repo_url,
      skill_ids: [],
    };
    group.skill_ids.push(skill.id);
    grouped.set(groupId, group);
  }
  const collections = store.listCollections();
  const catalog = { skills, groups: [...grouped.values()], collections, errors, redirects, scan_stats: cache.stats };
  if (collectLocalizationEvidence) {
    localizationEvidenceByCatalog.set(catalog, new Map(skills.map(s => [s.id, excerpts.get(s.source_path)])));
  }
  return catalog;
}

function mergeOpenAiYaml(existing, zhName, zhSummary) {
  const lines = existing ? existing.replaceAll("\r\n", "\n").split("\n") : [];
  const start = lines.findIndex((line) => /^interface:\s*(?:#.*)?$/.test(line));
  const interfaceLines = [];
  if (start >= 0) {
    let end = start + 1;
    while (end < lines.length && (lines[end].trim() === "" || /^\s+/.test(lines[end]))) end += 1;
    interfaceLines.push(...lines.slice(start + 1, end));
    lines.splice(start, end - start);
  }
  const kept = interfaceLines.filter(
    (line) => !/^\s+(display_name|short_description):/.test(line) && line.trim() !== "",
  );
  const block = [
    "interface:",
    `  display_name: ${quoteYaml(zhName)}`,
    `  short_description: ${quoteYaml(zhSummary)}`,
    ...kept,
  ];
  const prefix = lines.join("\n").trimEnd();
  return `${prefix ? `${prefix}\n\n` : ""}${block.join("\n")}\n`;
}

async function safeCopySkill(source, destination) {
  const sourceReal = await realpath(source);
  const details = await hashDirectory(sourceReal);
  await cp(sourceReal, destination, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: async (sourcePath) => {
      const info = await lstat(sourcePath);
      return !info.isSymbolicLink();
    },
  });
  return details;
}

async function canonicalProject(projectPath, canonicalizePath = realpath) {
  const resolved = path.resolve(projectPath);
  const info = await stat(resolved).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`Project directory does not exist: ${resolved}`);
  return canonicalizePath(resolved);
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function ensureProjectDirectory(project, ...segments) {
  let current = project;
  for (const segment of segments) {
    current = path.join(current, segment);
    const info = await lstat(current).catch(() => null);
    if (info?.isSymbolicLink()) throw new Error(`Project link is not allowed: ${current}`);
    if (info && !info.isDirectory()) throw new Error(`Expected a project directory: ${current}`);
    if (!info) await mkdir(current);
    const canonical = await realpath(current);
    if (!isWithin(project, canonical)) throw new Error(`Project path escapes its root: ${current}`);
  }
  return current;
}

export async function installSkills({
  client = "codex",
  projectPath,
  trustedProjectPath = projectPath,
  skills,
  skillIds,
  conflictPolicy = "cancel",
  platform = process.platform,
  canonicalizeProjectPath = realpath,
  move = rename,
}) {
  if (!new Set(["cancel", "keep", "replace"]).has(conflictPolicy)) {
    throw new Error(`Unsupported conflict policy: ${conflictPolicy}`);
  }
  const project = await canonicalProject(projectPath, canonicalizeProjectPath);
  const trusted = await canonicalProject(trustedProjectPath, canonicalizeProjectPath);
  if (pathIdentity(project, platform) !== pathIdentity(trusted, platform)) {
    throw new Error("Project path does not match the connected project");
  }
  const byId = new Map(skills.map((skill) => [skill.id, skill]));
  const selected = skillIds.map((id) => {
    const skill = byId.get(id);
    if (!skill) throw new Error(`Unknown skill: ${id}`);
    return skill;
  });
  const targets = new Set();
  for (const skill of selected) {
    const name = platform === "linux" ? skill.invoke_name : skill.invoke_name.toLowerCase();
    if (targets.has(name)) throw new Error("Skill conflict: " + name);
    if (skill.project_copy) throw new Error("不能用项目副本替换自身");
    targets.add(name);
  }
  const skillsRoot = await ensureProjectDirectory(project, clientConfig(client).directory, "skills");
  const stateRoot = await ensureProjectDirectory(project, ".skill-center");
  const stagingRoot = path.join(await ensureProjectDirectory(project, ".skill-center", ".staging"), randomUUID());
  let preserve = false;
  const undo = [];
  await mkdir(stagingRoot, { recursive: true });
  const installed = [];
  const kept = [];
  const conflicts = [];
  const movedDestinations = [];
  try {
    for (const skill of selected) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(skill.invoke_name)) {
        throw new Error(`Unsafe skill invocation name: ${skill.invoke_name}`);
      }
      const destination = path.join(skillsRoot, skill.invoke_name);
      const destinationInfo = await lstat(destination).catch(() => null);
      if (destinationInfo?.isSymbolicLink()) {
        throw new Error(`Project link is not allowed: ${destination}`);
      }
      if (destinationInfo && !destinationInfo.isDirectory()) throw new Error("目标不是技能目录");
      const exists = Boolean(destinationInfo);
      if (exists) {
        conflicts.push(skill.invoke_name);
        if (conflictPolicy === "cancel") throw new Error(`Skill conflict: ${skill.invoke_name}`);
        if (conflictPolicy === "keep") {
          kept.push(skill.invoke_name);
          continue;
        }
      }
      const staged = path.join(stagingRoot, "new", skill.invoke_name);
      await mkdir(path.dirname(staged), { recursive: true });
      const verified = await safeCopySkill(skill.source_path, staged);
      if (verified.hash !== skill.content_hash || (await hashDirectory(staged)).hash !== verified.hash)
        throw new Error("来源内容已变化，请完整重扫后重试：" + skill.invoke_name);
      if (client === "codex") {
        const metadataPath = path.join(staged, "agents", "openai.yaml");
        await mkdir(path.dirname(metadataPath), { recursive: true });
        const existingYaml = await readFile(metadataPath, "utf8").catch(() => "");
        await writeFile(
          metadataPath,
          mergeOpenAiYaml(
            existingYaml,
            skill.zh_name || skill.original_name || skill.invoke_name,
            skill.zh_summary || skill.original_description || `调用 ${skill.invoke_name}`,
          ),
        );
      }
      if (exists) {
        const backup = path.join(stagingRoot, "backup", skill.invoke_name);
        await mkdir(path.dirname(backup), { recursive: true });
        await move(destination, backup);
        undo.push(() => move(backup, destination));
      }
      await move(staged, destination);
      undo.push(() => move(destination, staged));
      movedDestinations.push({ skill, destination });
      installed.push(skill.invoke_name);
    }

    const lockPath = path.join(stateRoot, clientConfig(client).lock);
    const previous = JSON.parse(await readFile(lockPath, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return '{"version":1,"skills":[]}';
    }));
    const lockById = new Map((previous.skills || []).map((entry) => [entry.id, entry]));
    for (const { skill, destination } of movedDestinations) {
      const installedContent = await hashDirectory(destination);
      for (const [id, entry] of lockById) {
        if (id !== skill.id && (entry.invoke_name === skill.invoke_name ||
            (platform !== "linux" && entry.invoke_name.toLowerCase() === skill.invoke_name.toLowerCase())))
          lockById.delete(id);
      }
      lockById.set(skill.id, {
        id: skill.id,
        invoke_name: skill.invoke_name,
        source: {
          repo_url: skill.source.repo_url,
          repo_path: skill.source.repo_path,
          commit: skill.source.commit,
        },
        source_hash: skill.content_hash,
        installed_hash: installedContent.hash,
        installed_path: normalizedSlashes(path.relative(project, destination)),
        localization_revision: skill.translation_status,
        installed_at: new Date().toISOString(),
      });
    }
    const temporaryLock = path.join(stagingRoot, `skills.lock.${randomUUID()}.tmp`);
    await writeFile(
      temporaryLock,
      `${JSON.stringify({ version: 1, skills: [...lockById.values()] }, null, 2)}\n`,
    );
    const backupLock = path.join(stagingRoot, "skills.lock.backup.json");
    if (await pathExists(lockPath)) {
      await move(lockPath, backupLock);
      undo.push(() => move(backupLock, lockPath));
    }
    await move(temporaryLock, lockPath);
    return { installed, kept, conflicts };
  } catch (error) {
    const failures = [];
    for (const restore of undo.reverse()) {
      try { await restore(); } catch (failure) { failures.push(failure); }
    }
    if (failures.length) {
      preserve = true;
      throw new AggregateError([error, ...failures], error.message + "。恢复未完成，备份保留在 " + stagingRoot);
    }
    throw error;
  } finally {
    if (!preserve) await rm(stagingRoot, { recursive: true, force: true });
  }
}

export function expandInvocationSelection({ orderedItems, collections, skills }) {
  const collectionById = new Map(collections.map((collection) => [collection.id, collection]));
  const skillIds = new Set(skills.map((skill) => skill.id));
  const seen = new Set();
  const orderedSkillIds = [];
  const missingCollectionIds = [];
  const missingSkillIds = [];
  const emptyCollectionIds = [];

  const appendSkill = (skillId) => {
    if (!skillIds.has(skillId)) {
      if (!missingSkillIds.includes(skillId)) missingSkillIds.push(skillId);
      return;
    }
    if (seen.has(skillId)) return;
    seen.add(skillId);
    orderedSkillIds.push(skillId);
  };

  for (const item of orderedItems ?? []) {
    if (item?.kind === "skill") {
      appendSkill(item.id);
      continue;
    }
    if (item?.kind !== "collection") continue;
    const collection = collectionById.get(item.id);
    if (!collection) {
      if (!missingCollectionIds.includes(item.id)) missingCollectionIds.push(item.id);
      continue;
    }
    if (!collection.skill_ids?.length) {
      if (!emptyCollectionIds.includes(item.id)) emptyCollectionIds.push(item.id);
      continue;
    }
    for (const skillId of collection.skill_ids) appendSkill(skillId);
  }

  return {
    ordered_skill_ids: orderedSkillIds,
    missing_collection_ids: missingCollectionIds,
    missing_skill_ids: missingSkillIds,
    empty_collection_ids: emptyCollectionIds,
  };
}

export function buildInvocationMessage({ skills, orderedSkillIds, taskText, client = "codex" }) {
  const byId = new Map(skills.map((skill) => [skill.id, skill]));
  const missing = orderedSkillIds.filter((id) => {
    const skill = byId.get(id);
    return !skill || !new Set(["global", "plugin", "project"]).has(skill.availability);
  });
  if (missing.length) throw new Error(`Missing skills: ${missing.join(", ")}`);
  const task = String(taskText || "").trim();
  if (client === "claude") {
    const names = orderedSkillIds.map(id=>byId.get(id).invoke_name);
    if (names.some(name=>!/^[a-zA-Z0-9._:-]+$/.test(name))) throw Error("Claude 技能名称无效");
    if (names.length === 1) return ("/"+names[0]+" "+task).trim();
    return "请依次使用以下技能完成同一任务，每一步沿用上一步的结果。\n"+
      names.map((name,i)=>(i+1)+". /"+name).join("\n")+(task?"\n\n"+task:"");
  }
  const mentions = orderedSkillIds.map((id) => `$${byId.get(id).invoke_name}`).join(" ");
  return task ? `${mentions}\n\n${task}` : mentions;
}

export async function getUpdateStatus(projectPath, skills, client = "codex") {
  const project = await canonicalProject(projectPath);
  const lockPath = path.join(project, ".skill-center", clientConfig(client).lock);
  const lock = JSON.parse(await readFile(lockPath, "utf8").catch(() => '{"version":1,"skills":[]}'));
  const sourceById = new Map(skills.map((skill) => [skill.id, skill]));
  const statuses = [];
  for (const entry of lock.skills || []) {
    if (typeof entry?.installed_path !== "string") continue;
    const installed = path.resolve(project, entry.installed_path);
    if (!isWithin(project, installed) || !isWithin(project, await realpath(installed).catch(() => installed))) continue;
    const current = await hashDirectory(installed).catch(() => null);
    const source = sourceById.get(entry.id) ?? skills.find(s => s.lock_id === entry.id);
    statuses.push({
      skill_id: source?.id ?? entry.id,
      invoke_name: entry.invoke_name,
      installed: Boolean(current),
      locally_modified: Boolean(current && current.hash !== entry.installed_hash),
      source_missing: !source || Boolean(source.source_missing),
      source_changed: Boolean(source && !source.source_missing && source.content_hash !== entry.source_hash),
    });
  }
  return statuses;
}
