import { useEffect, useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FolderInput,
  FolderPlus,
  Languages,
  Layers3,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ScanSearch,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { toast } from "sonner";

import { useApp } from "../context/AppContext";
import * as api from "../lib/tauri";
import {
  buildLocalizationPrompt,
  extractSkillExcerpt,
  getLocalizationState,
  selectLocalizationCandidates,
} from "../../mcp-server/localization.mjs";
import type {
  InvocationSelectionItem,
  ManagedSkill,
  SaveSkillLocalization,
  SkillCollection,
  SkillLocalization,
} from "../lib/tauri";
import { cn } from "../utils";

type ConflictPolicy = "cancel" | "keep" | "replace";
type GroupMode = "source" | "collection";

interface DisplayGroup {
  id: string;
  name: string;
  sourceUrl: string | null;
  skills: ManagedSkill[];
  collection: SkillCollection | null;
}

const DEFAULT_REPOSITORY_URLS = [
  "https://github.com/pbakaus/impeccable",
  "https://github.com/Leonxlnx/taste-skill",
  "https://github.com/antfu/skills",
  "https://github.com/nextlevelbuilder/ui-ux-pro-max-skill",
  "https://github.com/mattpocock/skills",
  "https://github.com/anthropics/skills",
  "https://github.com/LiamGvchi/gc-minimal-zine-poster",
  "https://github.com/affaan-m/ECC",
].join("\n");

function selectionKey(item: InvocationSelectionItem) {
  return `${item.kind}:${item.id}`;
}

function repoUrl(skill: ManagedSkill): string | null {
  if (skill.repository_url) return skill.repository_url;
  const value = skill.source_ref_resolved || skill.source_ref;
  if (!value?.startsWith("http://") && !value?.startsWith("https://")) return null;
  const match = /^(https?:\/\/github\.com\/[^/]+\/[^/#]+?)(?:\.git)?(?:[#/].*)?$/i.exec(value);
  return (match?.[1] || value).replace(/\.git$/, "");
}

function repoName(url: string | null, fallback: string) {
  if (!url) return fallback;
  try {
    return new URL(url).pathname.replace(/^\//, "").replace(/\.git$/, "");
  } catch {
    return fallback;
  }
}

function sourcePage(skill: ManagedSkill) {
  const repository = repoUrl(skill);
  if (!repository) return null;
  const repositoryPath = skill.repository_path || skill.source_subpath;
  if (!repositoryPath) return repository;
  return `${repository}/tree/${skill.source_revision || skill.source_branch || "main"}/${repositoryPath}`;
}

function translationLabel(
  localization: SkillLocalization | undefined,
  contentHash: string | null,
) {
  const state = getLocalizationState({
    source_hash: contentHash,
    localization: localization || null,
  });
  if (state === "missing") return "待翻译";
  if (state === "edited") return "已编辑";
  if (state === "stale") return "源已变化";
  if (state === "needs_optimization") return "待优化";
  return "自动生成";
}

export function SkillCenter() {
  const { managedSkills, projects, refreshManagedSkills, refreshProjects } = useApp();
  const [localizations, setLocalizations] = useState<SkillLocalization[]>([]);
  const [collections, setCollections] = useState<SkillCollection[]>([]);
  const [selectionItems, setSelectionItems] = useState<InvocationSelectionItem[]>([]);
  const [query, setQuery] = useState("");
  const [groupMode, setGroupMode] = useState<GroupMode>("source");
  const [projectId, setProjectId] = useState(() => localStorage.getItem("skill-center.project") || "");
  const [projectSkillNames, setProjectSkillNames] = useState<Set<string>>(new Set());
  const [taskText, setTaskText] = useState("");
  const [conflictPolicy, setConflictPolicy] = useState<ConflictPolicy>("cancel");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const [collectionEditorOpen, setCollectionEditorOpen] = useState(false);
  const [editingCollectionId, setEditingCollectionId] = useState<string | null>(null);
  const [collectionName, setCollectionName] = useState("");
  const [collectionDescription, setCollectionDescription] = useState("");
  const [assignCollectionIds, setAssignCollectionIds] = useState<string[]>([]);
  const [editing, setEditing] = useState<ManagedSkill | null>(null);
  const [editName, setEditName] = useState("");
  const [editSummary, setEditSummary] = useState("");
  const [editCases, setEditCases] = useState("");
  const [discoveredCount, setDiscoveredCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [sourcePanelOpen, setSourcePanelOpen] = useState(false);
  const [sourceUrls, setSourceUrls] = useState(
    () => localStorage.getItem("skill-center.source-repositories") || DEFAULT_REPOSITORY_URLS,
  );
  const [sourceResult, setSourceResult] = useState<api.IdentifySkillSourcesResult | null>(null);
  const [manualRepositoryUrl, setManualRepositoryUrl] = useState("");

  const localizationMap = useMemo(
    () => new Map(localizations.map((item) => [item.skill_id, item])),
    [localizations],
  );
  const skillById = useMemo(() => new Map(managedSkills.map((skill) => [skill.id, skill])), [managedSkills]);
  const collectionById = useMemo(() => new Map(collections.map((item) => [item.id, item])), [collections]);
  const activeProject = projects.find((project) => project.id === projectId) || projects[0] || null;

  const refreshLocalizations = async () => setLocalizations(await api.getSkillCenterLocalizations());
  const refreshCollections = async () => setCollections(await api.listSkillCollections());

  useEffect(() => {
    Promise.all([
      refreshLocalizations(),
      refreshCollections(),
      api.scanLocalSkills().then((result) => setDiscoveredCount(result.groups.filter((group) => !group.imported).length)),
    ]).catch((error) => console.error("Skill center initialization failed", error));
  }, []);

  useEffect(() => {
    if (!projectId && projects[0]) setProjectId(projects[0].id);
  }, [projectId, projects]);

  useEffect(() => {
    if (!activeProject) {
      setProjectSkillNames(new Set());
      return;
    }
    localStorage.setItem("skill-center.project", activeProject.id);
    api.getProjectSkills(activeProject.id)
      .then((skills) => setProjectSkillNames(new Set(skills.map((skill) => skill.name))))
      .catch(() => setProjectSkillNames(new Set()));
  }, [activeProject]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return managedSkills;
    return managedSkills.filter((skill) => {
      const localized = localizationMap.get(skill.id);
      return [
        skill.name,
        skill.description,
        localized?.zh_name,
        localized?.zh_summary,
        ...(localized?.use_cases || []),
        ...skill.tags,
      ].filter(Boolean).join(" ").toLocaleLowerCase().includes(needle);
    });
  }, [localizationMap, managedSkills, query]);

  const groups = useMemo<DisplayGroup[]>(() => {
    if (groupMode === "collection") {
      const needle = query.trim().toLocaleLowerCase();
      return collections.map((collection) => ({
        id: `collection:${collection.id}`,
        name: collection.name,
        sourceUrl: null,
        skills: collection.skill_ids
          .map((id) => skillById.get(id))
          .filter((skill): skill is ManagedSkill => Boolean(skill))
          .filter((skill) => !needle || filtered.some((item) => item.id === skill.id)),
        collection,
      })).filter((group) => !needle || group.name.toLocaleLowerCase().includes(needle) || group.skills.length > 0);
    }
    const bySource = new Map<string, DisplayGroup>();
    for (const skill of filtered) {
      const sourceUrl = repoUrl(skill);
      const key = skill.repository_key || "source-unconfirmed";
      const group = bySource.get(key) || {
        id: key,
        name: skill.repository_name || repoName(sourceUrl, "来源待确认"),
        sourceUrl,
        skills: [],
        collection: null,
      };
      group.skills.push(skill);
      bySource.set(key, group);
    }
    return [...bySource.values()].sort((a, b) => {
      if (a.id === "source-unconfirmed") return 1;
      if (b.id === "source-unconfirmed") return -1;
      return a.name.localeCompare(b.name);
    });
  }, [collections, filtered, groupMode, query, skillById]);

  const expansion = useMemo(() => {
    const orderedSkillIds: string[] = [];
    const missingCollectionIds: string[] = [];
    const missingSkillIds: string[] = [];
    const emptyCollectionIds: string[] = [];
    const seen = new Set<string>();
    const missingSeen = new Set<string>();
    const pushSkill = (id: string) => {
      if (!skillById.has(id)) {
        if (!missingSeen.has(id)) missingSkillIds.push(id);
        missingSeen.add(id);
      } else if (!seen.has(id)) {
        seen.add(id);
        orderedSkillIds.push(id);
      }
    };
    for (const item of selectionItems) {
      if (item.kind === "skill") {
        pushSkill(item.id);
        continue;
      }
      const collection = collectionById.get(item.id);
      if (!collection) missingCollectionIds.push(item.id);
      else if (!collection.skill_ids.length) emptyCollectionIds.push(item.id);
      else collection.skill_ids.forEach(pushSkill);
    }
    return { orderedSkillIds, missingCollectionIds, missingSkillIds, emptyCollectionIds };
  }, [collectionById, selectionItems, skillById]);

  const expandedSkills = expansion.orderedSkillIds
    .map((id) => skillById.get(id))
    .filter((skill): skill is ManagedSkill => Boolean(skill));
  const expandedSkillIds = new Set(expansion.orderedSkillIds);
  const explicitSkillIds = selectionItems
    .filter((item): item is { kind: "skill"; id: string } => item.kind === "skill")
    .map((item) => item.id);
  const explicitSkillIdSet = new Set(explicitSkillIds);
  const projectMissingSkills = expandedSkills.filter((skill) => !projectSkillNames.has(skill.name));
  const hasExpansionErrors = Boolean(
    expansion.missingCollectionIds.length || expansion.missingSkillIds.length || expansion.emptyCollectionIds.length,
  );

  const addSelectionItem = (item: InvocationSelectionItem) => {
    setSelectionItems((current) => current.some((value) => selectionKey(value) === selectionKey(item))
      ? current
      : [...current, item]);
  };

  const toggleSkill = (skillId: string) => {
    const key = `skill:${skillId}`;
    setSelectionItems((current) => current.some((item) => selectionKey(item) === key)
      ? current.filter((item) => selectionKey(item) !== key)
      : [...current, { kind: "skill", id: skillId }]);
  };

  const toggleCollection = (collectionId: string) => {
    const key = `collection:${collectionId}`;
    setSelectionItems((current) => current.some((item) => selectionKey(item) === key)
      ? current.filter((item) => selectionKey(item) !== key)
      : [...current, { kind: "collection", id: collectionId }]);
  };

  const moveSelection = (index: number, offset: number) => {
    setSelectionItems((current) => {
      const to = index + offset;
      if (to < 0 || to >= current.length) return current;
      const next = [...current];
      [next[index], next[to]] = [next[to], next[index]];
      return next;
    });
  };

  const selectSourceGroup = (skills: ManagedSkill[]) => {
    setSelectionItems((current) => {
      const keys = new Set(current.map(selectionKey));
      return [...current, ...skills
        .filter((skill) => !keys.has(`skill:${skill.id}`))
        .map((skill) => ({ kind: "skill" as const, id: skill.id }))];
    });
  };

  const beginCollectionEdit = (collection?: SkillCollection) => {
    setEditingCollectionId(collection?.id || null);
    setCollectionName(collection?.name || "");
    setCollectionDescription(collection?.description || "");
    setCollectionEditorOpen(true);
  };

  const saveCollection = async () => {
    if (!collectionName.trim()) return toast.error("分类名称不能为空");
    const existing = editingCollectionId ? collectionById.get(editingCollectionId) : null;
    setBusy(true);
    try {
      await api.saveSkillCollection({
        id: editingCollectionId || undefined,
        name: collectionName.trim(),
        description: collectionDescription.trim() || undefined,
        ordered_skill_ids: existing?.skill_ids || [],
      });
      await refreshCollections();
      setCollectionEditorOpen(false);
      setCollectionName("");
      setCollectionDescription("");
      toast.success(editingCollectionId ? "分类已更新" : "个性化分类已创建");
    } catch (error) {
      toast.error(`保存分类失败：${String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  const deleteCollection = async (collection: SkillCollection) => {
    if (!window.confirm(`删除分类“${collection.name}”？技能本身不会被删除。`)) return;
    setBusy(true);
    try {
      await api.deleteSkillCollection(collection.id);
      setSelectionItems((current) => current.filter((item) => !(item.kind === "collection" && item.id === collection.id)));
      await refreshCollections();
      toast.success("分类已删除，技能未受影响");
    } catch (error) {
      toast.error(`删除分类失败：${String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  const assignSelectedSkills = async () => {
    if (!explicitSkillIds.length || !assignCollectionIds.length) return;
    setBusy(true);
    try {
      await api.addSkillsToCollections(explicitSkillIds, assignCollectionIds);
      await refreshCollections();
      setAssignCollectionIds([]);
      toast.success(`已将 ${explicitSkillIds.length} 个技能加入 ${assignCollectionIds.length} 个分类`);
    } catch (error) {
      toast.error(`加入分类失败：${String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  const removeFromCollection = async (collection: SkillCollection, skillId: string) => {
    await api.saveSkillCollection({
      id: collection.id,
      name: collection.name,
      description: collection.description || undefined,
      ordered_skill_ids: collection.skill_ids.filter((id) => id !== skillId),
    });
    await refreshCollections();
  };

  const reorderCollectionMember = async (collection: SkillCollection, skillId: string, offset: number) => {
    const from = collection.skill_ids.indexOf(skillId);
    const to = from + offset;
    if (from < 0 || to < 0 || to >= collection.skill_ids.length) return;
    const next = [...collection.skill_ids];
    [next[from], next[to]] = [next[to], next[from]];
    await api.reorderCollectionSkills(collection.id, next);
    await refreshCollections();
  };

  const identifySources = async () => {
    const repositoryUrls = [...new Set(sourceUrls.split(/\r?\n/).map((item) => item.trim()).filter(Boolean))];
    if (!repositoryUrls.length) return toast.error("请至少填写一个 HTTPS 仓库地址");
    setBusy(true);
    try {
      localStorage.setItem("skill-center.source-repositories", repositoryUrls.join("\n"));
      const result = await api.identifySkillSources(repositoryUrls);
      setSourceResult(result);
      await refreshManagedSkills();
      toast.success(`已确认 ${result.matched} 个技能的来源仓库`);
    } catch (error) {
      toast.error(`来源识别失败：${String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  const assignSelectedSource = async () => {
    if (!explicitSkillIds.length) return toast.error("请先选择需要归类的单独技能");
    if (!manualRepositoryUrl.trim()) return toast.error("请填写技能的下载仓库地址");
    setBusy(true);
    try {
      const result = await api.setSkillSourceOrigin(explicitSkillIds, manualRepositoryUrl.trim());
      await refreshManagedSkills();
      setSelectionItems((current) => current.filter((item) => item.kind !== "skill"));
      setManualRepositoryUrl("");
      setGroupMode("source");
      toast.success(`已将 ${result.saved} 个技能归入同一来源仓库`);
    } catch (error) {
      toast.error(`手动归类失败：${String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  const beginEdit = (skill: ManagedSkill) => {
    const localized = localizationMap.get(skill.id);
    setEditing(skill);
    setEditName(localized?.zh_name || "");
    setEditSummary(localized?.zh_summary || skill.description || "");
    setEditCases((localized?.use_cases || []).join("\n"));
  };

  const saveEdit = async () => {
    if (!editing || !editName.trim() || !editSummary.trim()) return toast.error("中文名称和用途简介不能为空");
    const item: SaveSkillLocalization = {
      skill_id: editing.id,
      zh_name: editName.trim(),
      zh_summary: editSummary.trim(),
      use_cases: editCases.split("\n").map((value) => value.trim()).filter(Boolean),
      status: "edited",
      source_hash: null,
      quality_version: 2,
    };
    await api.saveSkillCenterLocalizations([item]);
    await refreshLocalizations();
    setEditing(null);
    toast.success("中文技能信息已保存");
  };

  const copyTranslationPrompt = async () => {
    const sourceItems = managedSkills.map((skill) => ({
      skill_id: skill.id,
      name: skill.name,
      description: skill.description,
      instructions_excerpt: "",
      source_hash: skill.content_hash,
      localization: localizationMap.get(skill.id) || null,
    }));
    const candidates = selectLocalizationCandidates(sourceItems);
    const total = sourceItems.reduce(
      (count, item) => count + selectLocalizationCandidates([item]).length,
      0,
    );
    if (!candidates.length) return toast.success("当前技能都已有符合要求的中文信息");

    setBusy(true);
    try {
      const items = await Promise.all(candidates.map(async (candidate) => {
        const document = await api.getSkillDocument(candidate.skill_id).catch(() => null);
        return {
          skill_id: candidate.skill_id,
          name: candidate.name,
          description: candidate.description || "",
          instructions_excerpt: extractSkillExcerpt(document?.content || ""),
          source_hash: candidate.source_hash,
        };
      }));
      await navigator.clipboard.writeText(buildLocalizationPrompt(items));
      toast.success(`已准备优化 ${items.length}/${total} 条自动翻译；人工编辑内容不会覆盖`);
    } catch (error) {
      toast.error(`复制翻译请求失败：${String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  const importDiscovered = async () => {
    setBusy(true);
    try {
      await api.importAllDiscovered();
      await refreshManagedSkills();
      setDiscoveredCount(0);
      toast.success("已把扫描到的现有技能导入技能中心");
    } finally {
      setBusy(false);
    }
  };

  const installSelected = async () => {
    if (!activeProject || !projectMissingSkills.length || hasExpansionErrors) return;
    setBusy(true);
    try {
      const result = await api.installSkillsToProject(
        activeProject.path,
        projectMissingSkills.map((skill) => skill.id),
        conflictPolicy,
      );
      const projectSkills = await api.getProjectSkills(activeProject.id);
      setProjectSkillNames(new Set(projectSkills.map((skill) => skill.name)));
      await refreshProjects();
      toast.success(`已添加 ${result.installed.length} 个技能到 ${activeProject.name}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const prepareInvocation = async () => {
    if (!activeProject || !selectionItems.length || hasExpansionErrors) return;
    setBusy(true);
    try {
      const draft = await api.prepareSkillCenterInvocation(activeProject.path, selectionItems, taskText);
      if (draft.missing_collection_ids.length || draft.missing_skill_ids.length || draft.empty_collection_ids.length) {
        throw new Error("选择中包含空分类或失效项，请先处理");
      }
      await navigator.clipboard.writeText(draft.message);
      toast.success("调用草稿已同步到嵌入面板，并复制到剪贴板");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const pickerNeedle = pickerQuery.trim().toLocaleLowerCase();
  const pickerCollections = collections.filter((collection) => !pickerNeedle
    || `${collection.name} ${collection.description || ""}`.toLocaleLowerCase().includes(pickerNeedle));
  const pickerSkills = managedSkills.filter((skill) => {
    if (!pickerNeedle) return true;
    const localized = localizationMap.get(skill.id);
    return `${localized?.zh_name || ""} ${skill.name} ${localized?.zh_summary || skill.description || ""}`
      .toLocaleLowerCase().includes(pickerNeedle);
  });

  return (
    <div className="flex flex-col gap-4 pb-8">
      <header className="rounded-xl border border-border bg-surface p-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <div className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.16em] text-accent">
              <Sparkles className="h-3.5 w-3.5" /> Codex Skill Library
            </div>
            <h1 className="text-2xl font-semibold text-primary">中文技能中心</h1>
            <p className="mt-1 text-sm text-muted">按来源浏览，用个性化分类组织，再组合多个大类或单独技能调用。</p>
          </div>
          <label className="min-w-[280px] text-xs text-muted">
            当前项目
            <select className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-primary" value={activeProject?.id || ""} onChange={(event) => setProjectId(event.target.value)}>
              {!projects.length && <option value="">请先在侧栏添加项目</option>}
              {projects.map((project) => <option key={project.id} value={project.id}>{project.name} · {project.path}</option>)}
            </select>
          </label>
        </div>
      </header>

      {discoveredCount > 0 && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-blue-500/30 bg-blue-500/10 px-4 py-3 text-sm">
          <span>自动扫描发现 {discoveredCount} 个尚未导入的现有技能组。</span>
          <button className="rounded-md bg-blue-500 px-3 py-1.5 font-medium text-white" disabled={busy} onClick={importDiscovered}>导入已有技能</button>
        </div>
      )}

      <div className="sticky top-0 z-20 flex flex-wrap items-center gap-2 rounded-xl border border-border bg-background/90 p-3 backdrop-blur">
        <div className="relative min-w-[240px] flex-1">
          <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted" />
          <input className="w-full rounded-lg border border-border bg-surface py-2 pl-9 pr-3 text-sm outline-none focus:border-accent" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索中文名、$调用名、用途、场景或标签…" />
        </div>
        <div className="flex rounded-lg border border-border bg-surface p-1 text-xs">
          <button className={cn("rounded-md px-3 py-1.5", groupMode === "source" && "bg-surface-active text-accent")} onClick={() => setGroupMode("source")}>来源仓库</button>
          <button className={cn("rounded-md px-3 py-1.5", groupMode === "collection" && "bg-surface-active text-accent")} onClick={() => setGroupMode("collection")}>个性化分类</button>
        </div>
        <button className="app-button-secondary h-9 px-3 py-2 text-xs" disabled={busy} onClick={copyTranslationPrompt}><Languages className="h-4 w-4" />补全/优化中文</button>
        <button className={cn("app-button-secondary h-9 px-3 py-2 text-xs", sourcePanelOpen && "border-accent text-accent")} onClick={() => setSourcePanelOpen((open) => !open)}><ScanSearch className="h-4 w-4" />识别来源</button>
        <button className="app-button-secondary h-9 px-3 py-2 text-xs" onClick={() => Promise.all([refreshManagedSkills(), refreshCollections()])}><RefreshCw className="h-4 w-4" />刷新</button>
        <span className="px-1 text-xs tabular-nums text-muted">{filtered.length} 个 · 已选 {selectionItems.length} 项</span>
      </div>

      {groupMode === "collection" && (
        <section className="rounded-xl border border-border bg-surface p-4" aria-label="管理个性化分类">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-semibold">个性化分类</h2>
              <p className="mt-1 text-xs text-muted">分类只用于整理和调用，不会改变预设场景或全局技能。</p>
            </div>
            <button className="app-button-primary" onClick={() => beginCollectionEdit()}><Plus className="h-4 w-4" />新建大类</button>
          </div>
          {collectionEditorOpen && (
            <div className="mt-4 grid gap-3 border-t border-border-subtle pt-4 md:grid-cols-[minmax(180px,0.6fr)_minmax(240px,1fr)_auto] md:items-end">
              <label className="text-xs text-muted">分类名称<input className="app-input mt-1 w-full" value={collectionName} onChange={(event) => setCollectionName(event.target.value)} autoFocus /></label>
              <label className="text-xs text-muted">简介<input className="app-input mt-1 w-full" value={collectionDescription} onChange={(event) => setCollectionDescription(event.target.value)} placeholder="这个大类适合什么任务" /></label>
              <div className="flex gap-2"><button className="app-button-secondary" onClick={() => setCollectionEditorOpen(false)}>取消</button><button className="app-button-primary" disabled={busy || !collectionName.trim()} onClick={saveCollection}>保存分类</button></div>
            </div>
          )}
          {explicitSkillIds.length > 0 && (
            <div className="mt-4 border-t border-border-subtle pt-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div><b className="text-sm">将已选 {explicitSkillIds.length} 个单独技能加入分类</b><p className="mt-1 text-xs text-muted">可以同时加入多个大类，已有成员不会重复。</p></div>
                <button className="app-button-secondary" disabled={busy || !assignCollectionIds.length} onClick={assignSelectedSkills}><FolderPlus className="h-4 w-4" />加入所选分类</button>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                {collections.map((collection) => (
                  <label key={collection.id} className={cn("flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-xs", assignCollectionIds.includes(collection.id) ? "border-accent bg-accent-bg text-accent" : "border-border bg-background text-secondary")}>
                    <input type="checkbox" className="accent-accent" checked={assignCollectionIds.includes(collection.id)} onChange={() => setAssignCollectionIds((current) => current.includes(collection.id) ? current.filter((id) => id !== collection.id) : [...current, collection.id])} />{collection.name}
                  </label>
                ))}
                {!collections.length && <span className="text-xs text-muted">请先创建一个大类</span>}
              </div>
            </div>
          )}
        </section>
      )}

      {sourcePanelOpen && (
        <section className="rounded-xl border border-border bg-surface p-4" aria-label="识别历史技能来源">
          <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(300px,0.65fr)]">
            <div className="min-w-0">
              <label className="block"><span className="text-sm font-semibold text-primary">自动识别</span><span className="ml-2 text-xs text-muted">每行一个 HTTPS 仓库地址</span><textarea className="mt-3 min-h-36 w-full resize-y rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs leading-5 text-secondary outline-none focus:border-accent" value={sourceUrls} onChange={(event) => setSourceUrls(event.target.value)} spellCheck={false} /></label>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3"><p className="text-xs leading-5 text-muted">优先匹配完整内容；仓库更新后，调用名唯一时也会确认来源。</p><button className="app-button-primary h-10" disabled={busy} onClick={identifySources}><ScanSearch className="h-4 w-4" />{busy ? "正在比对…" : "开始识别"}</button></div>
            </div>
            <div className="border-t border-border-subtle pt-5 lg:border-l lg:border-t-0 lg:pl-5 lg:pt-0">
              <div className="text-sm font-semibold text-primary">手动指定来源</div><p className="mt-1 text-xs leading-5 text-muted">先选择属于同一下载仓库的单独技能，再填写仓库地址。</p>
              <input className="app-input mt-4 w-full" value={manualRepositoryUrl} onChange={(event) => setManualRepositoryUrl(event.target.value)} placeholder="https://github.com/owner/repo" spellCheck={false} />
              <button className="app-button-secondary mt-3 h-10 w-full" disabled={busy || !explicitSkillIds.length || !manualRepositoryUrl.trim()} onClick={assignSelectedSource}><FolderInput className="h-4 w-4" />将已选 {explicitSkillIds.length} 个技能归入该仓库</button>
            </div>
          </div>
          {sourceResult && <div className="mt-4 flex flex-wrap gap-x-5 gap-y-2 border-t border-border-subtle pt-3 text-xs text-muted" role="status"><span><b className="text-emerald-500">{sourceResult.matched}</b> 已确认</span><span><b>{sourceResult.unmatched_skill_ids.length}</b> 待确认</span><span><b className="text-amber-500">{sourceResult.ambiguous_skill_ids.length}</b> 有歧义</span><span><b className="text-danger">{sourceResult.failed_repositories.length}</b> 仓库失败</span></div>}
        </section>
      )}

      {groups.length === 0 ? <div className="rounded-xl border border-dashed border-border p-12 text-center text-muted">没有匹配的技能或分类</div> : groups.map((group) => {
        const isCollapsed = collapsed.has(group.id);
        const collectionSelected = group.collection && selectionItems.some((item) => item.kind === "collection" && item.id === group.collection?.id);
        return (
          <section key={group.id} className="rounded-xl border border-border bg-surface">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle px-4 py-3">
              <button className="flex min-w-0 items-center gap-2 text-left" onClick={() => setCollapsed((current) => { const next = new Set(current); if (next.has(group.id)) next.delete(group.id); else next.add(group.id); return next; })}>
                {isCollapsed ? <ChevronRight className="h-4 w-4 text-muted" /> : <ChevronDown className="h-4 w-4 text-muted" />}<b className="truncate">{group.name}</b><span className="text-xs text-muted">{group.collection?.skill_ids.length ?? group.skills.length}</span>
              </button>
              <div className="flex flex-wrap items-center gap-2">
                {group.collection ? <>
                  <button className={cn("app-button-secondary h-8 px-3 py-1.5 text-xs", collectionSelected && "border-accent text-accent")} onClick={() => toggleCollection(group.collection!.id)}><Layers3 className="h-3.5 w-3.5" />{collectionSelected ? "已选择整个大类" : "选择整个大类"}</button>
                  <button className="rounded p-2 text-muted hover:bg-surface-hover hover:text-primary" onClick={() => beginCollectionEdit(group.collection!)} aria-label={`编辑分类 ${group.name}`}><Pencil className="h-4 w-4" /></button>
                  <button className="rounded p-2 text-danger hover:bg-danger-bg" onClick={() => deleteCollection(group.collection!)} aria-label={`删除分类 ${group.name}`}><Trash2 className="h-4 w-4" /></button>
                </> : <>
                  <button className="app-button-secondary h-8 px-3 py-1.5 text-xs" onClick={() => selectSourceGroup(group.skills)}>选择本组技能</button>
                  {group.sourceUrl && <button className="flex items-center gap-1 text-xs text-accent" onClick={() => openUrl(group.sourceUrl!)}>查看仓库 <ExternalLink className="h-3 w-3" /></button>}
                </>}
              </div>
            </div>
            {!isCollapsed && (group.skills.length ? (
              <div className="grid grid-cols-1 gap-3 p-3 md:grid-cols-2 xl:grid-cols-3">
                {group.skills.map((skill) => {
                  const localized = localizationMap.get(skill.id);
                  const explicit = explicitSkillIdSet.has(skill.id);
                  const included = expandedSkillIds.has(skill.id);
                  const page = sourcePage(skill);
                  return (
                    <article key={skill.id} role="button" tabIndex={0} aria-pressed={explicit} onClick={() => toggleSkill(skill.id)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggleSkill(skill.id); } }} className={cn("relative cursor-pointer rounded-xl border p-4 outline-none transition focus-visible:ring-2 focus-visible:ring-accent", included ? "border-accent bg-accent-bg/30" : "border-border bg-background hover:border-border-strong")}>
                      <span className={cn("absolute right-3 top-3 flex h-6 w-6 items-center justify-center rounded border", explicit ? "border-accent bg-accent text-white" : included ? "border-accent text-accent" : "border-border")} aria-hidden="true">{explicit ? <Check className="h-4 w-4" /> : included ? <Layers3 className="h-3.5 w-3.5" /> : null}</span>
                      <div className="pr-8"><h3 className="text-base font-semibold">{localized?.zh_name || skill.name}</h3><div className="font-mono text-[11px] text-muted">${skill.name}</div></div>
                      <p className="mt-3 min-h-[42px] text-sm text-secondary">{localized?.zh_summary || skill.description || "暂无用途简介"}</p>
                      <div className="mt-3 flex min-h-[24px] flex-wrap gap-1.5">{(localized?.use_cases || []).map((item) => <span key={item} className="rounded-full bg-surface-active px-2 py-1 text-[11px] text-tertiary">{item}</span>)}</div>
                      <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border-subtle pt-3 text-xs" onClick={(event) => event.stopPropagation()}>
                        <span className={cn("rounded-full px-2 py-0.5", localized ? "bg-emerald-500/10 text-emerald-500" : "bg-amber-500/10 text-amber-500")}>{translationLabel(localized, skill.content_hash)}</span>
                        {projectSkillNames.has(skill.name) && <span className="text-blue-500">项目已添加</span>}<span className="flex-1" />
                        {group.collection && <><button className="rounded p-1 hover:bg-surface-hover" onClick={() => reorderCollectionMember(group.collection!, skill.id, -1)} aria-label="在分类中上移"><ArrowUp className="h-3.5 w-3.5" /></button><button className="rounded p-1 hover:bg-surface-hover" onClick={() => reorderCollectionMember(group.collection!, skill.id, 1)} aria-label="在分类中下移"><ArrowDown className="h-3.5 w-3.5" /></button><button className="text-danger" onClick={() => removeFromCollection(group.collection!, skill.id)}>移出分类</button></>}
                        {page && <button className="text-accent" onClick={() => openUrl(page)}>原网页</button>}<button className="text-accent" onClick={() => beginEdit(skill)} aria-label={`编辑 ${skill.name} 中文信息`}><Pencil className="h-3.5 w-3.5" /></button>
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : <div className="p-8 text-center text-sm text-muted">这个分类还没有技能。先从来源仓库选择技能，再加入该分类。</div>)}
          </section>
        );
      })}

      <section className="rounded-xl border border-border bg-surface p-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div><h2 className="font-semibold">已选大类、技能与调用顺序</h2><p className="mt-1 text-xs text-muted">大类会按类内顺序展开；重复技能只保留第一次出现的位置。</p></div>
          <label className="min-w-[260px] text-xs text-muted">目标项目<select className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-primary" value={activeProject?.id || ""} onChange={(event) => setProjectId(event.target.value)}>{!projects.length && <option value="">请先添加项目</option>}{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
        </div>

        <div className="relative mt-4">
          <Search className="absolute left-3 top-3 h-4 w-4 text-muted" />
          <input className="app-input w-full pl-9" value={pickerQuery} onFocus={() => setPickerOpen(true)} onChange={(event) => { setPickerQuery(event.target.value); setPickerOpen(true); }} onKeyDown={(event) => event.key === "Escape" && setPickerOpen(false)} placeholder="添加个性化大类或单独 Skill…" aria-label="添加大类或技能" />
          {pickerOpen && (
            <div className="absolute z-30 mt-2 max-h-80 w-full overflow-y-auto rounded-xl border border-border bg-surface p-2 shadow-xl">
              <div className="flex items-center justify-between px-2 py-1"><span className="text-xs font-semibold text-muted">个性化大类</span><button className="rounded p-1 text-muted hover:bg-surface-hover" onClick={() => setPickerOpen(false)} aria-label="关闭选择器"><X className="h-4 w-4" /></button></div>
              {pickerCollections.slice(0, 12).map((collection) => <button key={collection.id} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-surface-hover disabled:opacity-40" disabled={selectionItems.some((item) => item.kind === "collection" && item.id === collection.id)} onClick={() => { addSelectionItem({ kind: "collection", id: collection.id }); setPickerQuery(""); }}><Layers3 className="h-4 w-4 text-accent" /><span className="flex-1"><b className="block text-sm">{collection.name}</b><span className="text-xs text-muted">{collection.skill_ids.length} 个技能 · {collection.description || "无简介"}</span></span><Plus className="h-4 w-4" /></button>)}
              {!pickerCollections.length && <div className="px-3 py-2 text-xs text-muted">没有匹配的大类</div>}
              <div className="mt-2 border-t border-border-subtle px-2 pb-1 pt-3 text-xs font-semibold text-muted">单独 Skill</div>
              {pickerSkills.slice(0, 30).map((skill) => <button key={skill.id} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-surface-hover disabled:opacity-40" disabled={explicitSkillIdSet.has(skill.id)} onClick={() => { addSelectionItem({ kind: "skill", id: skill.id }); setPickerQuery(""); }}><Sparkles className="h-4 w-4 text-muted" /><span className="flex-1"><b className="block text-sm">{localizationMap.get(skill.id)?.zh_name || skill.name}</b><span className="font-mono text-xs text-muted">${skill.name}</span></span><Plus className="h-4 w-4" /></button>)}
            </div>
          )}
        </div>

        {selectionItems.length === 0 ? <div className="mt-3 rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted">使用上方搜索框添加大类或 Skill，也可以点击技能卡选择。</div> : (
          <div className="mt-3 divide-y divide-border-subtle rounded-lg border border-border px-3">
            {selectionItems.map((item, index) => {
              const collection = item.kind === "collection" ? collectionById.get(item.id) : null;
              const skill = item.kind === "skill" ? skillById.get(item.id) : null;
              return <div key={selectionKey(item)} className="flex items-center gap-3 py-2.5"><span className="w-5 text-xs tabular-nums text-muted">{index + 1}</span>{item.kind === "collection" ? <Layers3 className="h-4 w-4 text-accent" /> : <Sparkles className="h-4 w-4 text-muted" />}<div className="min-w-0 flex-1"><b className="block truncate">{collection?.name || localizationMap.get(item.id)?.zh_name || skill?.name || item.id}</b><span className="text-xs text-muted">{item.kind === "collection" ? `${collection?.skill_ids.length ?? 0} 个技能 · 整个大类` : `$${skill?.name || "技能已失效"}`}</span></div><button className="rounded p-2 hover:bg-surface-hover" onClick={() => moveSelection(index, -1)} disabled={index === 0} aria-label="上移"><ArrowUp className="h-4 w-4" /></button><button className="rounded p-2 hover:bg-surface-hover" onClick={() => moveSelection(index, 1)} disabled={index === selectionItems.length - 1} aria-label="下移"><ArrowDown className="h-4 w-4" /></button><button className="rounded p-2 text-danger hover:bg-danger-bg" onClick={() => setSelectionItems((current) => current.filter((_, itemIndex) => itemIndex !== index))} aria-label="移除"><X className="h-4 w-4" /></button></div>;
            })}
          </div>
        )}

        <div className="mt-4 border-t border-border-subtle pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2"><b className="text-sm">最终调用预览</b><span className="text-xs text-muted">展开后 {expandedSkills.length} 个唯一技能 · 项目缺失 {projectMissingSkills.length} 个</span></div>
          {expandedSkills.length ? <div className="mt-2 flex flex-wrap gap-2">{expandedSkills.map((skill, index) => <span key={skill.id} className="rounded-full bg-surface-active px-2.5 py-1 text-xs text-secondary"><span className="mr-1 text-muted">{index + 1}</span>${skill.name}</span>)}</div> : <p className="mt-2 text-xs text-muted">选择后将在这里显示真正发送给 Codex 的 Skill 顺序。</p>}
          {hasExpansionErrors && <div className="mt-3 rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-xs text-danger">无法调用：{expansion.emptyCollectionIds.length ? `空分类 ${expansion.emptyCollectionIds.join("、")}；` : ""}{expansion.missingCollectionIds.length ? `已删除分类 ${expansion.missingCollectionIds.join("、")}；` : ""}{expansion.missingSkillIds.length ? `失效技能 ${expansion.missingSkillIds.join("、")}` : ""}</div>}
        </div>

        <textarea className="mt-4 min-h-[90px] w-full resize-y rounded-lg border border-border bg-background p-3 text-sm outline-none focus:border-accent" value={taskText} onChange={(event) => setTaskText(event.target.value)} placeholder="描述希望这些大类和技能共同完成的任务…" />
        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          <select className="rounded-lg border border-border bg-background px-3 py-2 text-xs" value={conflictPolicy} onChange={(event) => setConflictPolicy(event.target.value as ConflictPolicy)}><option value="cancel">冲突时取消</option><option value="keep">保留项目现有</option><option value="replace">替换项目现有</option></select>
          <button className="app-button-secondary" disabled={busy || !activeProject || !projectMissingSkills.length || hasExpansionErrors} onClick={installSelected}>{activeProject ? projectMissingSkills.length ? `添加缺失的 ${projectMissingSkills.length} 个技能到「${activeProject.name}」` : "所选技能均已添加到项目" : "请先选择项目"}</button>
          <button className="app-button-primary" disabled={busy || !activeProject || !selectionItems.length || !expandedSkills.length || hasExpansionErrors} onClick={prepareInvocation}>调用所选</button>
        </div>
      </section>

      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onMouseDown={(event) => event.target === event.currentTarget && setEditing(null)}>
          <div className="w-full max-w-lg rounded-xl border border-border bg-surface p-5 shadow-2xl"><h2 className="text-lg font-semibold">编辑中文技能信息</h2><div className="mt-1 font-mono text-xs text-muted">${editing.name}</div><label className="mt-4 block text-xs text-muted">中文名称</label><input className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2" value={editName} onChange={(event) => setEditName(event.target.value)} /><label className="mt-3 block text-xs text-muted">用途简介</label><textarea className="mt-1 min-h-[80px] w-full rounded-lg border border-border bg-background p-3" value={editSummary} onChange={(event) => setEditSummary(event.target.value)} /><label className="mt-3 block text-xs text-muted">调用场景（每行一项）</label><textarea className="mt-1 min-h-[90px] w-full rounded-lg border border-border bg-background p-3" value={editCases} onChange={(event) => setEditCases(event.target.value)} /><div className="mt-4 flex justify-end gap-2"><button className="app-button-secondary" onClick={() => setEditing(null)}>取消</button><button className="app-button-primary" onClick={saveEdit}>保存</button></div></div>
        </div>
      )}
    </div>
  );
}
