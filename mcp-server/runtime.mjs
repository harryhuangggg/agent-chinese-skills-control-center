import { clientConfig } from "./client.mjs";
import { inspectCatalog } from "./health.mjs";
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
  prioritizeLocalizationCandidates,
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
    description: "扫描全局、插件与项目技能。health 包含重复、冲突、来源候选、翻译、依赖及项目安装体检结果。",
    inputSchema: objectSchema({
      project_path: PROJECT_SCHEMA,
      force_refresh: { type: "boolean", description: "忽略缓存并重新计算全部技能内容哈希" },
    }, ["project_path"]),
    _meta: UI_META,
  },
  {
    name: "get_invocation_draft",
    title: "同步调用草稿",
    description: "供嵌入面板读取桌面技能中心写入的最新调用草稿。",
    inputSchema: objectSchema(
      {
        project_path: PROJECT_SCHEMA,
        after_id: { type: ["string", "null"] },
      },
      ["project_path"],
    ),
    _meta: APP_ONLY_META,
  },
  {
    name: "ack_invocation_draft",
    title: "确认调用草稿已同步",
    description: "嵌入面板应用桌面端调用草稿后写入可靠回执。",
    inputSchema: objectSchema(
      { project_path: PROJECT_SCHEMA, draft_id: { type: "string" } },
      ["project_path", "draft_id"],
    ),
    _meta: APP_ONLY_META,
  },
  {
    name: "mark_invocation_sent",
    title: "确认多技能调用已发送",
    description: "嵌入面板成功发送多技能消息后记录最终状态。",
    inputSchema: objectSchema(
      { project_path: PROJECT_SCHEMA, draft_id: { type: "string" } },
      ["project_path", "draft_id"],
    ),
    _meta: APP_ONLY_META,
  },
  {
    name: "get_localization_status",
    title: "查询中文优化状态",
    description: "供嵌入面板确认已发送的中文优化请求是否真正保存完成。",
    inputSchema: objectSchema(
      { request_id: { type: "string" } },
      ["request_id"],
    ),
    _meta: APP_ONLY_META,
  },
  {
    name: "start_localization_job",
    title: "开始中文优化任务",
    description: "创建可恢复的批量中文优化任务，并返回总进度与当前待处理批次。",
    inputSchema: objectSchema({ project_path: PROJECT_SCHEMA }, ["project_path"]),
    _meta: UI_META,
  },
  {
    name: "get_localization_job",
    title: "查询中文优化进度",
    description: "读取当前项目最近或指定的中文优化任务、完成比例和当前批次。",
    inputSchema: objectSchema(
      {
        project_path: PROJECT_SCHEMA,
        job_id: { type: ["string", "null"] },
      },
      ["project_path"],
    ),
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
    name: "skill_workspace",
    title: "收藏、最近使用和场景组合",
    description: "在已连接项目的技能中心面板管理收藏及场景，读取本项目最近已发送的技能。",
    inputSchema: objectSchema({
      project_path: PROJECT_SCHEMA,
      action: { type:"string", enum:["read","favorite","unfavorite","save","delete"] },
      skill_id: { type:"string" }, scenario_id: { type:"string" },
      name: { type:"string", maxLength:60 }, task_text:{ type:"string", maxLength:10000 },
      skill_ids: { type:"array", items:{type:"string"} },
    }, ["project_path","action"]),
    _meta: APP_ONLY_META,
  },
  {
    name: "review_skill",
    title: "处理技能体检结果",
    description: "经用户确认后，折叠或恢复相同副本，确认或撤销候选来源。不会删除技能文件。",
    inputSchema: objectSchema({
      project_path: PROJECT_SCHEMA, skill_id: { type: "string" }, repo_url: { type: "string" },
      action: { type: "string", enum: ["confirm_source", "clear_source", "fold", "restore"] },
    }, ["project_path", "skill_id", "action"]),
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

async function readValidProjectLock(project, errors, config) {
  const lockPath = path.join(project, ".skill-center", config.lock);
  try {
    const lock = JSON.parse(await readFile(lockPath, "utf8"));
    const valid = [];
    for (const entry of lock.skills ?? []) {
      if (![entry?.id, entry?.invoke_name, entry?.installed_path].every(v => typeof v === "string" && v)) {
        errors.push({ path: lockPath, error: "安装记录字段缺失" });
        continue;
      }
      const installed = path.resolve(project, entry.installed_path);
      const root = path.join(project, config.directory, "skills");
      if (!isWithinProject(root, installed) || path.dirname(installed) !== root) {
        errors.push({ path: lockPath, error: "安装路径异常" });
        continue;
      }
      if ((await stat(installed).catch(() => null))?.isDirectory()) valid.push(entry);
      else errors.push({ path: installed, error: "安装记录对应的项目目录缺失" });
    }
    return valid;
  } catch (error) {
    if (error.code !== "ENOENT") errors.push({ path: lockPath, error: error.message });
    return [];
  }
}

export function createSkillCenterRuntime({
  store,
  roots,
  client = "codex",
  now = () => Date.now(),
  localizationRequestTtlMs = 10 * 60 * 1000,
  maxLocalizationRequests = 100,
}) {
  const config = clientConfig(client);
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
      status: "pending",
      saved: 0,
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
    if (request.status !== "pending") {
      throw new Error("Localization request authorization is already used");
    }
    return validateLocalizationItems(request, args);
  }

  function validateLocalizationItems(request, args) {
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

  function publicLocalizationJob(job) {
    if (!job) return null;
    const percent = job.total > 0
      ? Math.round((job.completed / job.total) * 100)
      : job.status === "completed" ? 100 : 0;
    const currentBatch = job.current_batch
      ? {
          request_id: job.current_batch.request_id,
          skill_ids: job.current_batch.skill_ids,
          prompt: job.current_batch.prompt,
          expires_at: job.current_batch.expires_at,
        }
      : null;
    return {
      id: job.id,
      project_path: job.project_path,
      status: job.status,
      total: job.total,
      completed: job.completed,
      failed: job.failed,
      percent,
      current_batch: currentBatch,
      error: job.error,
      created_at: job.created_at,
      updated_at: job.updated_at,
      completed_at: job.completed_at,
    };
  }

  function createLocalizationBatch(candidates, startIndex) {
    const batchCandidates = candidates.slice(startIndex, startIndex + 5);
    if (!batchCandidates.length) return null;
    const requestId = randomUUID();
    return {
      request_id: requestId,
      skill_ids: batchCandidates.map((item) => item.skill_id),
      prompt: buildLocalizationPrompt(batchCandidates, requestId),
      expires_at: now() + requestTtlMs,
      candidates: batchCandidates.map((item) => ({
        skill_id: item.skill_id,
        source_hash: item.source_hash,
      })),
    };
  }

  function refreshExpiredJobBatch(job) {
    if (
      !job?.current_batch
      || job.status !== "running"
      || job.current_batch.expires_at > now()
    ) return job;
    const startIndex = Math.max(0, job.next_index - job.current_batch.skill_ids.length);
    const currentBatch = createLocalizationBatch(job.candidates, startIndex);
    const updated = {
      ...job,
      current_batch: currentBatch,
      updated_at: new Date(now()).toISOString(),
      error: null,
    };
    store.saveLocalizationJob(updated);
    return updated;
  }

  function initializeQueuedJob(job, candidates) {
    if (!job || job.status !== "queued") return job;
    const timestamp = new Date(now()).toISOString();
    const firstBatch = createLocalizationBatch(candidates, 0);
    const updated = {
      ...job,
      status: firstBatch ? "running" : "completed",
      total: candidates.length,
      completed: 0,
      failed: 0,
      next_index: firstBatch?.skill_ids.length ?? 0,
      candidates,
      current_batch: firstBatch,
      error: null,
      updated_at: timestamp,
      completed_at: firstBatch ? null : timestamp,
    };
    store.saveLocalizationJob(updated);
    return updated;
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

  const projectRedirects = new Map();
  const panelSkills = new Map();
  function latestDraft(project) {
    const draft = store.latestInvocationDraft(project);
    if (!draft || draft.status === "sent") return null;
    const redirects = projectRedirects.get(project) ?? {};
    draft.ordered_skill_ids = draft.ordered_skill_ids.map(id => redirects[id] ?? id);
    for (const item of draft.ordered_items || [])
      if (item.kind === "skill") item.id = redirects[item.id] ?? item.id;
    return draft;
  }

  async function catalogFor(projectPath, forceRefresh = false) {
    const started = performance.now();
    const project = await normalizeProject(projectPath);
    const projectSkills = path.join(project, config.directory, "skills");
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
      forceRefresh,
    });
    const evidence = consumeInternalLocalizationEvidence(catalog);
    const byPath = new Map(catalog.skills.map(skill => [skill.source_path, evidence.get(skill.id)]));
    const locked = await readValidProjectLock(project, catalog.errors, config);
    await inspectCatalog(catalog, project, locked, store, config.directory);
    catalog.client = client;
    projectRedirects.set(project, catalog.redirects);
    panelSkills.set(project, new Map(catalog.skills.map(s=>[s.id, s.invoke_name.toLowerCase()])));
    const evidenceBySkillId = new Map(catalog.skills.map(skill => [skill.id, byPath.get(skill.source_path)]));
    const localizationCandidates = catalog.skills
      .map((skill) => localizationSourceItem(skill, evidenceBySkillId))
      .filter(needsLocalization);
    const prioritizedLocalizationCandidates = prioritizeLocalizationCandidates(localizationCandidates);
    const activeLocalizationRequest = selectLocalizationCandidates(prioritizedLocalizationCandidates);
    const requestId = authorizeLocalizationRequest(activeLocalizationRequest);
    catalog.localization_request = {
      request_id: requestId,
      count: activeLocalizationRequest.length,
      total: localizationCandidates.length,
      skill_ids: activeLocalizationRequest.map((item) => item.skill_id),
      prompt: buildLocalizationPrompt(activeLocalizationRequest, requestId),
    };
    evidenceBySkillId.clear();
    catalog.scan_stats.duration_ms = Math.round(performance.now() - started);
    return { project, catalog, localizationCandidates: prioritizedLocalizationCandidates };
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
            pending_invocation: latestDraft(project),
          },
          `已连接 ${project}，发现 ${catalog.skills.length} 个技能。`,
        );
      }
      case "list_skills": {
        const { project, catalog } = await catalogFor(args.project_path, args.force_refresh === true);
        return toolResult({ project: { path: project }, ...catalog }, `发现 ${catalog.skills.length} 个技能。`);
      }
      case "get_invocation_draft": {
        const project = await normalizeProject(args.project_path);
        requireConnectedProject(project);
        const latest = latestDraft(project);
        const pendingInvocation = latest?.status !== "sent" && latest?.id !== args.after_id ? latest : null;
        return toolResult(
          { project: { path: project }, pending_invocation: pendingInvocation },
          pendingInvocation ? "发现新的调用草稿。" : "调用草稿没有变化。",
        );
      }
      case "ack_invocation_draft": {
        const project = await normalizeProject(args.project_path);
        requireConnectedProject(project);
        const existing = store.getInvocationDraft(args.draft_id);
        if (!existing || !new Set([project, `\\\\?\\${project}`]).has(existing.project_path)) {
          throw new Error("Invocation draft does not belong to the connected project");
        }
        const draft = store.acknowledgeInvocationDraft(args.draft_id);
        return toolResult({ invocation_draft: draft }, "调用草稿已由嵌入面板接收。");
      }
      case "mark_invocation_sent": {
        const project = await normalizeProject(args.project_path);
        requireConnectedProject(project);
        const existing = store.getInvocationDraft(args.draft_id);
        if (!existing || !new Set([project, `\\\\?\\${project}`]).has(existing.project_path)) {
          throw new Error("Invocation draft does not belong to the connected project");
        }
        const draft = store.markInvocationDraftSent(args.draft_id);
        return toolResult({ invocation_draft: draft }, "多技能调用已发送。");
      }
      case "get_localization_status": {
        const requestId = typeof args.request_id === "string" ? args.request_id : "";
        const durableJob = store.findLocalizationJobByRequestId(requestId);
        if (durableJob) {
          const isExpired = durableJob.current_batch?.expires_at <= now();
          return toolResult(
            {
              request_id: requestId,
              status: isExpired ? "expired" : durableJob.status === "completed" ? "completed" : "pending",
              saved: durableJob.completed,
              localization_job: publicLocalizationJob(durableJob),
            },
            durableJob.status === "completed" ? "中文优化已全部保存。" : "中文优化任务仍在进行。",
          );
        }
        const request = localizationRequests.get(requestId);
        if (!request) {
          return toolResult(
            { request_id: requestId, status: "unknown", saved: 0 },
            "未找到该中文优化请求；它可能已过期或服务器已重启。",
          );
        }
        if (request.expires_at <= now()) {
          localizationRequests.delete(requestId);
          return toolResult(
            { request_id: requestId, status: "expired", saved: 0 },
            "中文优化请求已过期，请重新发送。",
          );
        }
        return toolResult(
          { request_id: requestId, status: request.status, saved: request.saved },
          request.status === "completed" ? "中文优化已保存。" : "中文优化仍在等待模型保存。",
        );
      }
      case "start_localization_job": {
        const { project, localizationCandidates } = await catalogFor(args.project_path);
        requireConnectedProject(project);
        const current = store.latestLocalizationJob(project);
        if (current && new Set(["queued", "running"]).has(current.status)) {
          const refreshed = refreshExpiredJobBatch(
            initializeQueuedJob(current, localizationCandidates),
          );
          return toolResult(
            { localization_job: publicLocalizationJob(refreshed) },
            `中文优化任务正在进行：${refreshed.completed}/${refreshed.total}。`,
          );
        }
        const timestamp = new Date(now()).toISOString();
        const firstBatch = createLocalizationBatch(localizationCandidates, 0);
        const job = {
          id: randomUUID(),
          project_path: project,
          status: firstBatch ? "running" : "completed",
          total: localizationCandidates.length,
          completed: 0,
          failed: 0,
          next_index: firstBatch?.skill_ids.length ?? 0,
          candidates: localizationCandidates,
          current_batch: firstBatch,
          error: null,
          created_at: timestamp,
          updated_at: timestamp,
          completed_at: firstBatch ? null : timestamp,
        };
        store.saveLocalizationJob(job);
        return toolResult(
          { project: { path: project }, localization_job: publicLocalizationJob(job) },
          firstBatch ? `已创建 ${job.total} 个技能的中文优化任务。` : "所有技能已有可用中文信息。",
        );
      }
      case "get_localization_job": {
        const project = await normalizeProject(args.project_path);
        let job = args.job_id ? store.getLocalizationJob(args.job_id) : store.latestLocalizationJob(project);
        if (job && !new Set([project, `\\\\?\\${project}`]).has(job.project_path)) {
          throw new Error("Localization job does not belong to the connected project");
        }
        if (job?.status === "queued") {
          const catalogResult = await catalogFor(project);
          job = initializeQueuedJob(job, catalogResult.localizationCandidates);
        }
        job = refreshExpiredJobBatch(job);
        return toolResult(
          { project: { path: project }, localization_job: publicLocalizationJob(job) },
          job ? `中文优化进度：${job.completed}/${job.total}。` : "当前项目没有中文优化任务。",
        );
      }
      case "save_localizations": {
        const durableJob = store.findLocalizationJobByRequestId(args.request_id);
        if (durableJob) {
          if (durableJob.status !== "running") {
            throw new Error("Localization request authorization is already used");
          }
          if (durableJob.current_batch.expires_at <= now()) {
            throw new Error("Localization request authorization is expired");
          }
          const items = validateLocalizationItems(
            { status: "pending", candidates: durableJob.current_batch.candidates },
            args,
          );
          const saved = store.saveLocalizations(items);
          const completedCount = durableJob.completed + saved.saved;
          const timestamp = new Date(now()).toISOString();
          const nextBatch = completedCount < durableJob.total
            ? createLocalizationBatch(durableJob.candidates, durableJob.next_index)
            : null;
          const updatedJob = {
            ...durableJob,
            status: nextBatch ? "running" : "completed",
            completed: completedCount,
            next_index: nextBatch
              ? durableJob.next_index + nextBatch.skill_ids.length
              : durableJob.next_index,
            current_batch: nextBatch,
            error: null,
            updated_at: timestamp,
            completed_at: nextBatch ? null : timestamp,
          };
          store.saveLocalizationJob(updatedJob);
          return toolResult(
            { ...saved, localization_job: publicLocalizationJob(updatedJob) },
            nextBatch
              ? `已保存 ${saved.saved} 条，整体进度 ${completedCount}/${durableJob.total}。`
              : `已完成 ${durableJob.total} 个技能的中文优化。`,
          );
        }
        const items = validateGeneratedLocalizationSave(args);
        const saved = store.saveLocalizations(items);
        const request = localizationRequests.get(args.request_id);
        request.status = "completed";
        request.saved = saved.saved;
        request.candidates = [];
        request.expires_at = now() + requestTtlMs;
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
          client,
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
        const selectedNames = selected.map(id => catalog.skills.find(s => s.id === id)?.invoke_name.toLowerCase());
        if (new Set(selectedNames).size !== selectedNames.length) throw Error("同名技能无法区分，请只选择一个版本");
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
              client,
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
          task_text: args.task_text ?? "",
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
      case "skill_workspace": {
        const project = await normalizeProject(args.project_path);
        requireConnectedProject(project);
        const data = store.updatePanel(project, args, panelSkills.get(project), projectRedirects.get(project));
        return toolResult(data, "已读取技能中心面板设置。");
      }
      case "review_skill": {
        const { project, catalog } = await catalogFor(args.project_path);
        requireConnectedProject(project);
        const skill = catalog.skills.find(item => item.id === args.skill_id);
        if (!skill) throw Error("技能已失效，请刷新");
        store.review(skill, args.action, args.repo_url, catalog.skills);
        return toolResult({ saved: true }, "已保存目录设置。");
      }
      case "get_update_status": {
        const { project, catalog } = await catalogFor(args.project_path);
        const statuses = await getUpdateStatus(project, catalog.skills, client);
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
          serverInfo: { name: client==="claude" ? "chinese-skill-center" : "codex-chinese-skill-center", version: "0.6.0" },
        };
      case "ping":
        return {};
      case "tools/list":
        if (client === "claude") {
          const tools = TOOLS.map(({_meta, ...tool})=>({
            ...tool, description:tool.description.replaceAll("Codex","Claude Code")
              .replaceAll(".agents/skills",".claude/skills").replace("并写入中文元数据和锁文件","并写入独立锁文件"),
          }));
          return { tools };
        }
        return { tools: TOOLS };
      case "tools/call": {
        const result = await callTool(request.params?.name, request.params?.arguments ?? {});
        if(client==="claude" && result.structuredContent && !result.structuredContent.skills){
          // Text-only clients may not expose structuredContent to the model.
          const data=result.structuredContent;
          if (data.localization_job || data.scenarios || data.statuses || data.invocation_draft)
            result.content.push({type:"text",text:JSON.stringify(data)});
        }
        if (client==="claude" && result.structuredContent?.skills) {
          const rows = result.structuredContent.skills.map(s=>[s.id, "/"+s.invoke_name, s.zh_name || "", s.availability]);
          result.content.push({type:"text",text:JSON.stringify({columns:["id","command","name","scope"],rows})});
        }
        return result;
      }
      case "resources/list":
        return {
          resources: [
            { uri: MCP_UI_URI, name: config.label + " 中文技能中心", mimeType: "text/html;profile=mcp-app" },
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
