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
  const normalized = markdown.replaceAll("\r\n", "\n");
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

function sourceKey(repoUrl) {
  try {
    const url = new URL(repoUrl);
    if (url.protocol !== "https:") return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return null;
    const repository = parts[1].replace(/\.git$/i, "");
    return `${url.hostname.toLowerCase()}/${parts[0]}/${repository}`.toLowerCase();
  } catch {
    return null;
  }
}

function sourceDisplayName(repoUrl) {
  const key = sourceKey(repoUrl);
  if (!key) return "来源待确认";
  return key.split("/").slice(-2).join("/");
}

function stableLocalKey(root) {
  return `local/${createHash("sha256").update(path.resolve(root).toLowerCase()).digest("hex").slice(0, 12)}`;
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
    const origin = /\[remote\s+"origin"\][\s\S]*?\n\s*url\s*=\s*(.+)/.exec(content)?.[1]?.trim();
    if (origin?.startsWith("http")) {
      return { repo_url: origin.replace(/\.git$/, ""), repo_path: null, commit: null, demo_url: null };
    }
  }
  return { repo_url: null, repo_path: null, commit: null, demo_url: null };
}

async function resolveSkillSource(skillDirectory, root, fallback) {
  let current = path.resolve(skillDirectory);
  const boundary = path.resolve(root);
  while (current.startsWith(boundary)) {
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
            repo_url: repoUrl.replace(/\.git$/, ""),
            repo_path: null,
            commit: null,
            demo_url: homepage?.startsWith("http") ? homepage : null,
          };
        }
      } catch {
        // One malformed plugin manifest must not hide its remaining skills.
      }
    }
    if (current === boundary) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return fallback;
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

async function hashDirectory(directory) {
  const hash = createHash("sha256");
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
        const info = await stat(absolute);
        totalBytes += info.size;
        if (totalBytes > MAX_SKILL_BYTES) {
          throw new Error(`Skill exceeds ${MAX_SKILL_BYTES} bytes`);
        }
        hash.update(rel);
        hash.update(await readFile(absolute));
      }
    }
  }
  await visit(directory);
  return { hash: hash.digest("hex"), totalBytes };
}

export function defaultDataDirectory() {
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const configCandidates = [
    process.env.APPDATA && path.join(process.env.APPDATA, "skills-manager", "repo-config.json"),
    process.env.XDG_CONFIG_HOME &&
      path.join(process.env.XDG_CONFIG_HOME, "skills-manager", "repo-config.json"),
  ].filter(Boolean);
  for (const configPath of configCandidates) {
    try {
      const configured = JSON.parse(fs.readFileSync(configPath, "utf8"))?.repo_path;
      if (typeof configured === "string" && path.isAbsolute(configured)) return configured;
    } catch {
      // Fall back to the Skills Manager default when no custom repository is configured.
    }
  }
  if (home) return path.join(home, ".skills-manager");
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, "CodexSkillCenter");
  }
  return path.join(os.homedir(), ".codex", "skill-center");
}

export function defaultDatabasePath() {
  return path.join(defaultDataDirectory(), "skills-manager.db");
}

export class SkillCenterStore {
  constructor(databasePath = defaultDatabasePath()) {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    this.databasePath = databasePath;
    this.db = new DatabaseSync(databasePath);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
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
        created_at TEXT NOT NULL
      );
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
    ]) {
      if (!invocationDraftColumns.has(column)) {
        this.db.exec(`ALTER TABLE invocation_drafts ADD COLUMN ${column} ${definition}`);
      }
    }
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

  getManagedSkillSources() {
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
              return fs.realpathSync.native(row.central_path).toLowerCase();
            } catch {
              return path.resolve(row.central_path).toLowerCase();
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
           empty_collection_ids_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        draft.created_at,
      );
  }

  latestInvocationDraft(projectPath) {
    const row = this.db
      .prepare(`
        SELECT id, project_path, ordered_items_json, ordered_skill_ids_json, invoke_names_json,
               task_text, message, missing_collection_ids_json, missing_skill_ids_json,
               empty_collection_ids_json, created_at
        FROM invocation_drafts WHERE project_path=? ORDER BY created_at DESC LIMIT 1
      `)
      .get(projectPath);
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
      created_at: row.created_at,
    };
  }

  close() {
    this.db.close();
  }
}

export async function scanSkills({
  roots,
  store,
  readSkillDocument = readFile,
  collectLocalizationEvidence = false,
}) {
  const localizations = store.getLocalizations();
  const managedSources = store.getManagedSkillSources();
  const skills = [];
  const errors = [];
  const seenPaths = new Set();
  const evidenceBySkillId = new Map();
  for (const rootEntry of roots) {
    const requestedRoot = path.resolve(typeof rootEntry === "string" ? rootEntry : rootEntry.path);
    const scope = typeof rootEntry === "string" ? "global" : (rootEntry.scope ?? "global");
    if (!(await pathExists(requestedRoot))) continue;
    const root = await realpath(requestedRoot);
    const rootSource = await resolveRootSource(root);
    const discovery = await findSkillDirectories(root);
    errors.push(...discovery.errors);
    for (const item of discovery.found) {
      const canonical = await realpath(item.directory).catch(() => path.resolve(item.directory));
      const pathKey = canonical.toLowerCase();
      if (seenPaths.has(pathKey)) continue;
      seenPaths.add(pathKey);
      try {
        const source = await resolveSkillSource(item.directory, root, rootSource);
        const managed = managedSources.get(path.resolve(canonical).toLowerCase());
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
        const invokeName = managed?.name || metadata.name || path.basename(item.directory);
        const relativePath = normalizedSlashes(path.relative(root, item.directory));
        const repoUrl = managed?.repo_url?.startsWith("http") ? managed.repo_url.replace(/\.git$/, "") : source.repo_url;
        const key = sourceKey(repoUrl) ?? "source-unconfirmed";
        const id = managed?.id || `${key}::${relativePath || invokeName}`;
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
          : await hashDirectory(item.directory);
        const localization = localizations.get(id);
        const instructionsExcerpt = collectLocalizationEvidence ? extractSkillExcerpt(markdown) : "";
        const localizationLowQuality = isLowQualityLocalization(localization);
        const translationStatus = getLocalizationState({
          source_hash: content.hash,
          localization,
        });
        const repoPath = managed?.repo_path || relativePath;
        const commit = managed?.commit || source.commit;
        const sourcePage = repoUrl
          ? `${repoUrl}/tree/${commit || "main"}/${repoPath}`
          : null;
        skills.push({
          id,
          invoke_name: invokeName,
          original_name: invokeName,
          original_description: managed?.description || metadata.description || "",
          zh_name: localization?.zh_name ?? null,
          zh_summary: localization?.zh_summary ?? null,
          use_cases: localization?.use_cases ?? [],
          translation_status: translationStatus,
          quality_version: localization?.quality_version ?? null,
          localization_source_hash: localization?.source_hash ?? null,
          localization_low_quality: localizationLowQuality,
          source: {
            repo_url: repoUrl,
            repo_path: repoPath,
            commit,
            source_page_url: sourcePage,
            demo_url: source.demo_url || sourcePage || repoUrl,
          },
          source_path: canonical,
          content_hash: content.hash,
          total_bytes: content.totalBytes,
          availability: scope,
          group_ids: [key],
        });
        if (collectLocalizationEvidence) evidenceBySkillId.set(id, instructionsExcerpt);
      } catch (error) {
        errors.push({ path: item.directory, error: error.message });
      }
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
  const catalog = { skills, groups: [...grouped.values()], collections: store.listCollections(), errors };
  if (collectLocalizationEvidence) localizationEvidenceByCatalog.set(catalog, evidenceBySkillId);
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

async function canonicalProject(projectPath) {
  const resolved = path.resolve(projectPath);
  const info = await stat(resolved).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`Project directory does not exist: ${resolved}`);
  return realpath(resolved);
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
  projectPath,
  trustedProjectPath = projectPath,
  skills,
  skillIds,
  conflictPolicy = "cancel",
}) {
  if (!new Set(["cancel", "keep", "replace"]).has(conflictPolicy)) {
    throw new Error(`Unsupported conflict policy: ${conflictPolicy}`);
  }
  const project = await canonicalProject(projectPath);
  const trusted = await canonicalProject(trustedProjectPath);
  if (process.platform === "win32" ? project.toLowerCase() !== trusted.toLowerCase() : project !== trusted) {
    throw new Error("Project path does not match the connected project");
  }
  const byId = new Map(skills.map((skill) => [skill.id, skill]));
  const selected = skillIds.map((id) => {
    const skill = byId.get(id);
    if (!skill) throw new Error(`Unknown skill: ${id}`);
    return skill;
  });
  const skillsRoot = await ensureProjectDirectory(project, ".agents", "skills");
  const stateRoot = await ensureProjectDirectory(project, ".skill-center");
  const stagingRoot = path.join(stateRoot, ".staging", randomUUID());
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
      await safeCopySkill(skill.source_path, staged);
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
      if (exists) {
        const backup = path.join(stagingRoot, "backup", skill.invoke_name);
        await mkdir(path.dirname(backup), { recursive: true });
        await rename(destination, backup);
      }
      await rename(staged, destination);
      movedDestinations.push({ skill, destination });
      installed.push(skill.invoke_name);
    }

    const lockPath = path.join(stateRoot, "skills.lock.json");
    const previous = JSON.parse(await readFile(lockPath, "utf8").catch(() => '{"version":1,"skills":[]}'));
    const lockById = new Map((previous.skills || []).map((entry) => [entry.id, entry]));
    for (const { skill, destination } of movedDestinations) {
      const installedContent = await hashDirectory(destination);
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
    if (await pathExists(lockPath)) await rename(lockPath, backupLock);
    try {
      await rename(temporaryLock, lockPath);
    } catch (error) {
      if (await pathExists(backupLock)) await rename(backupLock, lockPath);
      throw error;
    }
    return { installed, kept, conflicts };
  } catch (error) {
    for (const { skill, destination } of movedDestinations.reverse()) {
      await rm(destination, { recursive: true, force: true });
      const backup = path.join(stagingRoot, "backup", skill.invoke_name);
      if (await pathExists(backup)) await rename(backup, destination);
    }
    throw error;
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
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

export function buildInvocationMessage({ skills, orderedSkillIds, taskText }) {
  const byId = new Map(skills.map((skill) => [skill.id, skill]));
  const missing = orderedSkillIds.filter((id) => {
    const skill = byId.get(id);
    return !skill || !new Set(["global", "plugin", "project"]).has(skill.availability);
  });
  if (missing.length) throw new Error(`Missing skills: ${missing.join(", ")}`);
  const mentions = orderedSkillIds.map((id) => `$${byId.get(id).invoke_name}`).join(" ");
  const task = String(taskText || "").trim();
  return task ? `${mentions}\n\n${task}` : mentions;
}

export async function getUpdateStatus(projectPath, skills) {
  const project = await canonicalProject(projectPath);
  const lockPath = path.join(project, ".skill-center", "skills.lock.json");
  const lock = JSON.parse(await readFile(lockPath, "utf8").catch(() => '{"version":1,"skills":[]}'));
  const sourceById = new Map(skills.map((skill) => [skill.id, skill]));
  const statuses = [];
  for (const entry of lock.skills || []) {
    const installed = path.join(project, entry.installed_path);
    const current = await hashDirectory(installed).catch(() => null);
    const source = sourceById.get(entry.id);
    statuses.push({
      skill_id: entry.id,
      invoke_name: entry.invoke_name,
      installed: Boolean(current),
      locally_modified: Boolean(current && current.hash !== entry.installed_hash),
      source_changed: Boolean(source && source.content_hash !== entry.source_hash),
    });
  }
  return statuses;
}
