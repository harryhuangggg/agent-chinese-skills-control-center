import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildInvocationMessage,
  expandInvocationSelection,
  getUpdateStatus,
  consumeInternalLocalizationEvidence,
  installSkills,
  scanSkills,
} from "./core.mjs";
import {
  buildLocalizationPrompt,
  getLocalizationState,
  selectLocalizationCandidates,
} from "./localization.mjs";

export const MCP_UI_URI = "ui://skill-center/catalog-v1.html";
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML = readFileSync(path.join(MODULE_DIR, "ui.html"), "utf8");

const objectSchema = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const PROJECT_SCHEMA = { type: "string", description: "当前 Codex 任务的绝对项目路径" };
const UI_META = {
  ui: { resourceUri: MCP_UI_URI, visibility: ["model", "app"] },
  "openai/outputTemplate": MCP_UI_URI,
  "openai/widgetAccessible": true,
};
const MODEL_ONLY_META = { ui: { visibility: ["model"] } };
const APP_ONLY_META = {
  ui: { visibility: ["app"] },
  "openai/widgetAccessible": true,
};

const TOOLS = [
  {
    name: "open_skill_center",
    title: "连接并打开技能中心",
    description: "连接当前 Codex 项目，展示中文技能目录、来源分组和多选面板。",
    inputSchema: objectSchema({ project_path: PROJECT_SCHEMA }, ["project_path"]),
    _meta: {
      ...UI_META,
      "openai/toolInvocation/invoking": "正在连接技能中心…",
      "openai/toolInvocation/invoked": "技能中心已连接",
    },
  },
  {
    name: "list_skills",
    title: "读取技能目录",
    description: "扫描全局、插件与当前项目技能并返回中文本地化、来源和安装状态。",
    inputSchema: objectSchema({ project_path: PROJECT_SCHEMA }, ["project_path"]),
    _meta: UI_META,
  },
  {
    name: "save_localizations",
    title: "保存中文技能信息",
    description: "使用服务器签发的一次性请求，保存当前模型生成的中文名称、用途和调用场景。",
    inputSchema: objectSchema(
      {
        request_id: { type: "string" },
        items: {
          type: "array",
          minItems: 1,
          items: objectSchema(
            {
              skill_id: { type: "string" },
              zh_name: { type: "string" },
              zh_summary: { type: "string" },
              use_cases: { type: "array", items: { type: "string" } },
              status: { type: "string", const: "generated" },
              source_hash: { type: ["string", "null"] },
              quality_version: { type: "integer", const: 2 },
            },
            ["skill_id", "zh_name", "zh_summary", "use_cases", "source_hash"],
          ),
        },
      },
      ["request_id", "items"],
    ),
    _meta: MODEL_ONLY_META,
  },
  {
    name: "save_localization_edits",
    title: "保存人工编辑的中文技能信息",
    description: "仅供技能中心界面保存用户手工编辑的中文名称、用途和调用场景。",
    inputSchema: objectSchema(
      {
        items: {
          type: "array",
          minItems: 1,
          items: objectSchema(
            {
              skill_id: { type: "string" },
              zh_name: { type: "string" },
              zh_summary: { type: "string" },
              use_cases: { type: "array", items: { type: "string" } },
              status: { type: "string", enum: ["generated", "edited", "stale"] },
              source_hash: { type: ["string", "null"] },
              quality_version: { type: "integer", minimum: 1 },
            },
            ["skill_id", "zh_name", "zh_summary"],
          ),
        },
      },
      ["items"],
    ),
    _meta: APP_ONLY_META,
  },
  {
    name: "install_skills",
    title: "添加技能到当前项目",
    description: "事务式复制所选技能到当前项目的 .agents/skills 并写入中文元数据和锁文件。",
    inputSchema: objectSchema(
      {
        project_path: PROJECT_SCHEMA,
        skill_ids: { type: "array", minItems: 1, items: { type: "string" } },
        conflict_policy: { type: "string", enum: ["cancel", "keep", "replace"], default: "cancel" },
      },
      ["project_path", "skill_ids"],
    ),
    _meta: UI_META,
  },
  {
    name: "prepare_invocation",
    title: "准备多技能调用",
    description: "按用户确认的顺序生成多个 $skill 提及；任何技能缺失时拒绝调用。",
    inputSchema: objectSchema(
      {
        project_path: PROJECT_SCHEMA,
        ordered_skill_ids: { type: "array", minItems: 1, items: { type: "string" } },
        ordered_items: {
          type: "array",
          minItems: 1,
          items: objectSchema(
            {
              kind: { type: "string", enum: ["collection", "skill"] },
              id: { type: "string" },
            },
            ["kind", "id"],
          ),
        },
        task_text: { type: "string" },
      },
      ["project_path", "task_text"],
    ),
    _meta: UI_META,
  },
  {
    name: "get_update_status",
    title: "检查技能更新",
    description: "比较来源、安装锁和项目副本，报告源更新与本地修改。",
    inputSchema: objectSchema({ project_path: PROJECT_SCHEMA }, ["project_path"]),
    _meta: UI_META,
  },
];

function toolResult(structuredContent, summary) {
  return {
    content: [{ type: "text", text: summary }],
    structuredContent,
  };
}

async function normalizeProject(projectPath) {
  if (!path.isAbsolute(projectPath)) throw new Error("project_path must be an absolute path");
  const resolved = await realpath(projectPath);
  const info = await stat(resolved);
  if (!info.isDirectory()) throw new Error("project_path must be a directory");
  return resolved;
}

function isWithinProject(project, candidate) {
  const relative = path.relative(project, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function localizationSourceItem(skill, evidenceBySkillId) {
  const localization = skill.translation_status === "missing"
    ? null
    : {
      status: skill.translation_status,
      source_hash: skill.localization_source_hash,
      quality_version: skill.quality_version,
      zh_name: skill.zh_name,
      zh_summary: skill.zh_summary,
      use_cases: skill.use_cases,
    };
  return {
    skill_id: skill.id,
    name: skill.invoke_name,
    description: skill.original_description,
    instructions_excerpt: evidenceBySkillId.get(skill.id) ?? "",
    source_hash: skill.content_hash,
    localization,
  };
}

function needsLocalization(item) {
  return !new Set(["edited", "generated"]).has(getLocalizationState(item));
}

async function readValidProjectLock(project) {
  try {
    const lock = JSON.parse(await readFile(path.join(project, ".skill-center", "skills.lock.json"), "utf8"));
    const valid = [];
    for (const entry of lock.skills ?? []) {
      if (!entry?.id || !entry?.invoke_name || !entry?.installed_path) continue;
      const installed = path.resolve(project, entry.installed_path);
      if (!isWithinProject(project, installed)) continue;
      if ((await stat(installed).catch(() => null))?.isDirectory()) valid.push(entry);
    }
    return valid;
  } catch {
    return [];
  }
}

export function createSkillCenterRuntime({
  store,
  roots,
  now = () => Date.now(),
  localizationRequestTtlMs = 10 * 60 * 1000,
  maxLocalizationRequests = 100,
}) {
  const bindings = new Map();
  const localizationRequests = new Map();
  const requestTtlMs = Math.max(1, localizationRequestTtlMs);
  const requestLimit = Math.max(1, maxLocalizationRequests);

  function pruneLocalizationRequests() {
    const currentTime = now();
    for (const [requestId, request] of localizationRequests) {
      if (request.expires_at <= currentTime) localizationRequests.delete(requestId);
    }
  }

  function authorizeLocalizationRequest(items) {
    if (!items.length) return null;
    pruneLocalizationRequests();
    while (localizationRequests.size >= requestLimit) {
      localizationRequests.delete(localizationRequests.keys().next().value);
    }
    const requestId = randomUUID();
    localizationRequests.set(requestId, {
      expires_at: now() + requestTtlMs,
      candidates: items.map((item) => ({
        skill_id: item.skill_id,
        source_hash: item.source_hash,
      })),
    });
    return requestId;
  }

  function validateGeneratedLocalizationSave(args) {
    pruneLocalizationRequests();
    const request = typeof args.request_id === "string"
      ? localizationRequests.get(args.request_id)
      : null;
    if (!request) {
      throw new Error("Localization request authorization is unknown, expired, or already used");
    }
    const items = Array.isArray(args.items) ? args.items : [];
    const ids = items.map((item) => item?.skill_id);
    if (new Set(ids).size !== ids.length) {
      throw new Error("Localization request contains duplicate candidate IDs");
    }
    if (items.length !== request.candidates.length) {
      throw new Error("Localization candidate set does not match the authorized request");
    }
    return items.map((item, index) => {
      const expected = request.candidates[index];
      if (!item?.skill_id || !item?.zh_name || !item?.zh_summary) {
        throw new Error("Localization candidate fields are incomplete");
      }
      if (item.skill_id !== expected.skill_id) {
        throw new Error("Localization candidate order does not match the authorized request");
      }
      if (item.source_hash !== expected.source_hash) {
        throw new Error(`Localization source hash does not match authorization for ${item.skill_id}`);
      }
      if (Object.hasOwn(item, "status") && item.status !== "generated") {
        throw new Error("Generated localization status override is not allowed");
      }
      if (Object.hasOwn(item, "quality_version") && item.quality_version !== 2) {
        throw new Error("Generated localization quality override is not allowed");
      }
      return {
        skill_id: item.skill_id,
        zh_name: item.zh_name,
        zh_summary: item.zh_summary,
        use_cases: Array.isArray(item.use_cases) ? item.use_cases : [],
        status: "generated",
        source_hash: expected.source_hash,
        quality_version: 2,
      };
    });
  }

  function forceManualLocalizationEdits(items) {
    return (Array.isArray(items) ? items : []).map((item) => ({
      skill_id: item?.skill_id,
      zh_name: item?.zh_name,
      zh_summary: item?.zh_summary,
      use_cases: Array.isArray(item?.use_cases) ? item.use_cases : [],
      status: "edited",
      source_hash: item?.source_hash ?? null,
      quality_version: 2,
    }));
  }

  function requireConnectedProject(project) {
    if (!bindings.has(project)) {
      throw new Error("Project is not connected to the current task; call open_skill_center first");
    }
  }

  async function catalogFor(projectPath) {
    const project = await normalizeProject(projectPath);
    const projectSkills = path.join(project, ".agents", "skills");
    const dynamicRoots = [
      ...roots,
      ...store.getManagedSkillRoots().map((managedPath) => ({ path: managedPath, scope: "catalog" })),
    ];
    if ((await stat(projectSkills).catch(() => null))?.isDirectory()) {
      dynamicRoots.push({ path: projectSkills, scope: "project" });
    }
    const catalog = await scanSkills({
      roots: dynamicRoots,
      store,
      collectLocalizationEvidence: true,
    });
    const projectNames = new Set(
      catalog.skills.filter((skill) => skill.availability === "project").map((skill) => skill.invoke_name),
    );
    const locked = await readValidProjectLock(project);
    const lockedById = new Map(locked.map((entry) => [entry.id, entry]));
    const lockedNames = new Set(locked.map((entry) => entry.invoke_name));
    catalog.skills = catalog.skills
      .filter(
        (skill) =>
          skill.availability !== "project" ||
          !lockedNames.has(skill.invoke_name) ||
          lockedById.has(skill.id),
      )
      .map((skill) => {
        const lockEntry = lockedById.get(skill.id);
        return {
          ...skill,
          availability: lockEntry ? "project" : skill.availability,
          installed_in_project: Boolean(lockEntry) || projectNames.has(skill.invoke_name),
        };
      });
    const evidenceBySkillId = consumeInternalLocalizationEvidence(catalog);
    const localizationCandidates = catalog.skills
      .map((skill) => localizationSourceItem(skill, evidenceBySkillId))
      .filter(needsLocalization);
    const activeLocalizationRequest = selectLocalizationCandidates(localizationCandidates);
    const requestId = authorizeLocalizationRequest(activeLocalizationRequest);
    catalog.localization_request = {
      request_id: requestId,
      count: activeLocalizationRequest.length,
      total: localizationCandidates.length,
      skill_ids: activeLocalizationRequest.map((item) => item.skill_id),
      prompt: buildLocalizationPrompt(activeLocalizationRequest, requestId),
    };
    evidenceBySkillId.clear();
    return { project, catalog };
  }

  async function callTool(name, args = {}) {
    switch (name) {
      case "open_skill_center": {
        const { project, catalog } = await catalogFor(args.project_path);
        const sessionToken = store.connectProject(project);
        bindings.set(project, sessionToken);
        return toolResult(
          {
            project: { path: project, writable: true, session_token: sessionToken },
            ...catalog,
            pending_invocation: store.latestInvocationDraft(project),
          },
          `已连接 ${project}，发现 ${catalog.skills.length} 个技能。`,
        );
      }
      case "list_skills": {
        const { project, catalog } = await catalogFor(args.project_path);
        return toolResult({ project: { path: project }, ...catalog }, `发现 ${catalog.skills.length} 个技能。`);
      }
      case "save_localizations": {
        const items = validateGeneratedLocalizationSave(args);
        const saved = store.saveLocalizations(items);
        localizationRequests.delete(args.request_id);
        return toolResult(saved, `已保存 ${saved.saved} 条中文技能信息。`);
      }
      case "save_localization_edits": {
        const saved = store.saveLocalizations(forceManualLocalizationEdits(args.items));
        return toolResult(saved, `已保存 ${saved.saved} 条人工编辑的中文技能信息。`);
      }
      case "install_skills": {
        const { project, catalog } = await catalogFor(args.project_path);
        requireConnectedProject(project);
        const result = await installSkills({
          projectPath: project,
          trustedProjectPath: project,
          skills: catalog.skills,
          skillIds: args.skill_ids ?? [],
          conflictPolicy: args.conflict_policy ?? "cancel",
        });
        return toolResult(result, `已添加 ${result.installed.length} 个技能到当前项目。`);
      }
      case "prepare_invocation": {
        const { project, catalog } = await catalogFor(args.project_path);
        requireConnectedProject(project);
        const orderedItems = args.ordered_items ?? (args.ordered_skill_ids ?? []).map((id) => ({
          kind: "skill",
          id,
        }));
        if (!orderedItems.length) {
          throw new Error("ordered_items or ordered_skill_ids must contain at least one item");
        }
        const expansion = expandInvocationSelection({
          orderedItems,
          collections: catalog.collections,
          skills: catalog.skills,
        });
        const selected = expansion.ordered_skill_ids;
        const unavailable = selected.filter((id) => {
          const skill = catalog.skills.find((item) => item.id === id);
          return !skill || !new Set(["global", "plugin", "project"]).has(skill.availability);
        });
        const missing = [...new Set([...expansion.missing_skill_ids, ...unavailable])];
        const blocked = Boolean(
          expansion.missing_collection_ids.length ||
            expansion.empty_collection_ids.length ||
            missing.length,
        );
        const message = blocked
          ? ""
          : buildInvocationMessage({
              skills: catalog.skills,
              orderedSkillIds: selected,
              taskText: args.task_text,
            });
        const invokeNames = selected
          .map((id) => catalog.skills.find((skill) => skill.id === id)?.invoke_name)
          .filter(Boolean);
        const draft = {
          id: randomUUID(),
          project_path: project,
          ordered_items: orderedItems,
          ordered_skill_ids: selected,
          invoke_names: invokeNames,
          task_text: args.task_text,
          message,
          missing_collection_ids: expansion.missing_collection_ids,
          missing_skill_ids: missing,
          empty_collection_ids: expansion.empty_collection_ids,
          created_at: new Date().toISOString(),
        };
        store.saveInvocationDraft(draft);
        if (blocked) {
          const issueCount =
            missing.length +
            expansion.missing_collection_ids.length +
            expansion.empty_collection_ids.length;
          return {
            ...toolResult(draft, `有 ${issueCount} 个分类或技能不可用，请先修复。`),
            isError: true,
          };
        }
        return toolResult(draft, "调用草稿已准备，等待用户确认发送。\n\n" + message);
      }
      case "get_update_status": {
        const { project, catalog } = await catalogFor(args.project_path);
        const statuses = await getUpdateStatus(project, catalog.skills);
        return toolResult({ project_path: project, statuses }, `已检查 ${statuses.length} 个项目技能。`);
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  async function handleRequest(request) {
    switch (request.method) {
      case "initialize":
        return {
          protocolVersion: request.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
          serverInfo: { name: "codex-chinese-skill-center", version: "0.1.0" },
        };
      case "ping":
        return {};
      case "tools/list":
        return { tools: TOOLS };
      case "tools/call":
        return callTool(request.params?.name, request.params?.arguments ?? {});
      case "resources/list":
        return {
          resources: [
            { uri: MCP_UI_URI, name: "Codex 中文技能中心", mimeType: "text/html;profile=mcp-app" },
          ],
        };
      case "resources/read":
        if (request.params?.uri !== MCP_UI_URI) throw new Error(`Unknown resource: ${request.params?.uri}`);
        return {
          contents: [
            {
              uri: MCP_UI_URI,
              mimeType: "text/html;profile=mcp-app",
              text: UI_HTML,
              _meta: { ui: { prefersBorder: true } },
            },
          ],
        };
      default:
        throw new Error(`Method not found: ${request.method}`);
    }
  }

  return { handleRequest, callTool };
}

export { TOOLS };
