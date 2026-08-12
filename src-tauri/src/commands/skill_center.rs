use serde::{Deserialize, Serialize};
use serde_yaml::{Mapping, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::State;
use walkdir::WalkDir;

use crate::core::content_hash;
use crate::core::error::AppError;
use crate::core::skill_metadata;
use crate::core::skill_collection::{
    expand_invocation_selection, InvocationSelectionItem, SkillCollectionRecord,
};
use crate::core::skill_source_origin::{
    canonical_repository_url, match_unique_origins, LocalSkillFingerprint,
    RemoteSkillFingerprint,
};
use crate::core::skill_store::{
    InvocationDraftRecord, SaveSkillLocalization, SkillLocalizationRecord, SkillRecord,
    SkillSourceOriginRecord, SkillStore,
};

const MAX_SKILL_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Debug, Serialize)]
pub struct SaveLocalizationsResult {
    pub saved: usize,
}

#[derive(Debug, Deserialize)]
pub struct SaveSkillCollectionInput {
    pub id: Option<String>,
    pub name: String,
    pub description: Option<String>,
    #[serde(default)]
    pub ordered_skill_ids: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct SkillCenterInstallResult {
    pub installed: Vec<String>,
    pub kept: Vec<String>,
    pub conflicts: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct RepositoryScanFailure {
    pub repository_url: String,
    pub error: String,
}

#[derive(Debug, Serialize)]
pub struct IdentifySkillSourcesResult {
    pub matched: usize,
    pub unmatched_skill_ids: Vec<String>,
    pub ambiguous_skill_ids: Vec<String>,
    pub failed_repositories: Vec<RepositoryScanFailure>,
}

fn scan_repository_fingerprints(repo_url: &str) -> Result<Vec<RemoteSkillFingerprint>, AppError> {
    scan_repository_fingerprints_in(repo_url, None, true)
}

fn scan_repository_fingerprints_in(
    repo_url: &str,
    temp_parent: Option<&Path>,
    shallow: bool,
) -> Result<Vec<RemoteSkillFingerprint>, AppError> {
    let temporary = match temp_parent {
        Some(parent) => tempfile::tempdir_in(parent).map_err(AppError::io)?,
        None => tempfile::tempdir().map_err(AppError::io)?,
    };
    let mut fetch = git2::FetchOptions::new();
    if shallow {
        fetch.depth(1);
    }
    let mut builder = git2::build::RepoBuilder::new();
    builder.fetch_options(fetch);
    builder
        .clone(repo_url, temporary.path())
        .map_err(|error| AppError::internal(error.message()))?;

    let mut fingerprints = Vec::new();
    for entry in WalkDir::new(temporary.path())
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| entry.file_name() != ".git")
    {
        let entry = entry.map_err(AppError::io)?;
        if !entry.file_type().is_file()
            || !entry
                .file_name()
                .to_string_lossy()
                .eq_ignore_ascii_case("SKILL.md")
        {
            continue;
        }
        let Some(skill_dir) = entry.path().parent() else {
            continue;
        };
        let repo_path = skill_dir
            .strip_prefix(temporary.path())
            .map_err(AppError::internal)?
            .to_string_lossy()
            .replace('\\', "/");
        fingerprints.push(RemoteSkillFingerprint {
            repo_url: repo_url.to_string(),
            repo_path,
            skill_name: skill_metadata::parse_skill_md(skill_dir)
                .name
                .or_else(|| {
                    skill_dir
                        .file_name()
                        .map(|name| name.to_string_lossy().to_string())
                })
                .unwrap_or_default(),
            content_hash: content_hash::hash_directory(skill_dir).map_err(AppError::io)?,
        });
    }
    Ok(fingerprints)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SkillLockEntry {
    id: String,
    invoke_name: String,
    source: SkillLockSource,
    source_hash: Option<String>,
    installed_hash: String,
    installed_path: String,
    localization_revision: String,
    installed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SkillLockSource {
    repo_url: Option<String>,
    repo_path: Option<String>,
    commit: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct SkillLockFile {
    #[serde(default = "lock_version")]
    version: u32,
    #[serde(default)]
    skills: Vec<SkillLockEntry>,
}

fn lock_version() -> u32 {
    1
}

fn canonical_project(raw: &str) -> Result<PathBuf, AppError> {
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err(AppError::invalid_input("Project path must be absolute"));
    }
    let canonical = path.canonicalize().map_err(AppError::io)?;
    if !canonical.is_dir() {
        return Err(AppError::invalid_input("Project path must be a directory"));
    }
    Ok(canonical)
}

fn ensure_registered_project(store: &SkillStore, project: &Path) -> Result<(), AppError> {
    let registered = store.get_all_projects().map_err(AppError::db)?;
    let matches = registered.iter().any(|item| {
        PathBuf::from(&item.path)
            .canonicalize()
            .map(|path| path == project)
            .unwrap_or(false)
    });
    if !matches {
        return Err(AppError::invalid_input(
            "Project path is not registered in Skills Manager",
        ));
    }
    Ok(())
}

fn ensure_project_directory(project: &Path, segments: &[&str]) -> Result<PathBuf, AppError> {
    let mut current = project.to_path_buf();
    for segment in segments {
        current.push(segment);
        if current.exists() {
            let metadata = fs::symlink_metadata(&current).map_err(AppError::io)?;
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(AppError::invalid_input(format!(
                    "Unsafe project directory: {}",
                    current.display()
                )));
            }
        } else {
            fs::create_dir(&current).map_err(AppError::io)?;
        }
        let canonical = current.canonicalize().map_err(AppError::io)?;
        if !canonical.starts_with(project) {
            return Err(AppError::invalid_input(format!(
                "Project path escapes its root: {}",
                current.display()
            )));
        }
    }
    Ok(current)
}

fn validate_invoke_name(name: &str) -> Result<(), AppError> {
    let mut chars = name.chars();
    let first_ok = chars
        .next()
        .map(|c| c.is_ascii_alphanumeric())
        .unwrap_or(false);
    if !first_ok || !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')) {
        return Err(AppError::invalid_input(format!(
            "Unsafe skill invocation name: {name}"
        )));
    }
    Ok(())
}

fn copy_skill_checked(source: &Path, destination: &Path) -> Result<(), AppError> {
    let source = source.canonicalize().map_err(AppError::io)?;
    let mut total = 0_u64;
    for entry in WalkDir::new(&source).follow_links(false) {
        let entry = entry.map_err(AppError::io)?;
        let metadata = fs::symlink_metadata(entry.path()).map_err(AppError::io)?;
        if metadata.file_type().is_symlink() {
            return Err(AppError::invalid_input(format!(
                "Symbolic links are not allowed in skills: {}",
                entry.path().display()
            )));
        }
        let relative = entry
            .path()
            .strip_prefix(&source)
            .map_err(AppError::internal)?;
        let target = destination.join(relative);
        if metadata.is_dir() {
            fs::create_dir_all(&target).map_err(AppError::io)?;
        } else if metadata.is_file() {
            total = total.saturating_add(metadata.len());
            if total > MAX_SKILL_BYTES {
                return Err(AppError::invalid_input(format!(
                    "Skill exceeds {MAX_SKILL_BYTES} bytes"
                )));
            }
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(AppError::io)?;
            }
            fs::copy(entry.path(), target).map_err(AppError::io)?;
        }
    }
    Ok(())
}

fn merge_openai_yaml(path: &Path, display_name: &str, description: &str) -> Result<(), AppError> {
    let mut root = if path.exists() {
        let raw = fs::read_to_string(path).map_err(AppError::io)?;
        serde_yaml::from_str::<Value>(&raw)
            .map_err(|error| AppError::invalid_input(error.to_string()))?
    } else {
        Value::Mapping(Mapping::new())
    };
    let root_mapping = root
        .as_mapping_mut()
        .ok_or_else(|| AppError::invalid_input("agents/openai.yaml must contain a mapping"))?;
    let interface_key = Value::String("interface".to_string());
    if !root_mapping.contains_key(&interface_key) {
        root_mapping.insert(interface_key.clone(), Value::Mapping(Mapping::new()));
    }
    let interface = root_mapping
        .get_mut(&interface_key)
        .and_then(Value::as_mapping_mut)
        .ok_or_else(|| AppError::invalid_input("openai.yaml interface must be a mapping"))?;
    interface.insert(
        Value::String("display_name".to_string()),
        Value::String(display_name.to_string()),
    );
    interface.insert(
        Value::String("short_description".to_string()),
        Value::String(description.to_string()),
    );
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(AppError::io)?;
    }
    fs::write(path, serde_yaml::to_string(&root).map_err(AppError::internal)?)
        .map_err(AppError::io)
}

fn localization_map(
    store: &SkillStore,
) -> Result<HashMap<String, SkillLocalizationRecord>, AppError> {
    Ok(store
        .get_skill_localizations()
        .map_err(AppError::db)?
        .into_iter()
        .map(|item| (item.skill_id.clone(), item))
        .collect())
}

fn read_lock(path: &Path) -> Result<SkillLockFile, AppError> {
    if !path.exists() {
        return Ok(SkillLockFile {
            version: 1,
            skills: Vec::new(),
        });
    }
    serde_json::from_slice(&fs::read(path).map_err(AppError::io)?)
        .map_err(|error| AppError::invalid_input(error.to_string()))
}

fn write_lock(path: &Path, lock: &SkillLockFile) -> Result<(), AppError> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::internal("Lock path has no parent"))?;
    fs::create_dir_all(parent).map_err(AppError::io)?;
    let temporary = parent.join(format!("skills.lock.{}.tmp", uuid::Uuid::new_v4()));
    fs::write(
        &temporary,
        serde_json::to_vec_pretty(lock).map_err(AppError::internal)?,
    )
    .map_err(AppError::io)?;
    let backup = parent.join(format!("skills.lock.{}.backup", uuid::Uuid::new_v4()));
    if path.exists() {
        fs::rename(path, &backup).map_err(AppError::io)?;
    }
    if let Err(error) = fs::rename(&temporary, path) {
        if backup.exists() {
            let _ = fs::rename(&backup, path);
        }
        return Err(AppError::io(error));
    }
    if backup.exists() {
        let _ = fs::remove_file(backup);
    }
    Ok(())
}

#[tauri::command]
pub async fn get_skill_center_localizations(
    store: State<'_, Arc<SkillStore>>,
) -> Result<Vec<SkillLocalizationRecord>, AppError> {
    store.get_skill_localizations().map_err(AppError::db)
}

#[tauri::command]
pub async fn save_skill_center_localizations(
    items: Vec<SaveSkillLocalization>,
    store: State<'_, Arc<SkillStore>>,
) -> Result<SaveLocalizationsResult, AppError> {
    let saved = store
        .save_skill_localizations(&items)
        .map_err(AppError::db)?;
    Ok(SaveLocalizationsResult { saved })
}

#[tauri::command]
pub async fn list_skill_collections(
    store: State<'_, Arc<SkillStore>>,
) -> Result<Vec<SkillCollectionRecord>, AppError> {
    store.list_skill_collections().map_err(AppError::db)
}

#[tauri::command]
pub async fn save_skill_collection(
    input: SaveSkillCollectionInput,
    store: State<'_, Arc<SkillStore>>,
) -> Result<SkillCollectionRecord, AppError> {
    let collection = SkillCollectionRecord {
        id: input.id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        name: input.name.trim().to_string(),
        description: input
            .description
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()),
        skill_ids: input.ordered_skill_ids,
        updated_at: chrono::Utc::now().to_rfc3339(),
    };
    store
        .save_skill_collection(&collection)
        .map_err(AppError::db)?;
    Ok(collection)
}

#[tauri::command]
pub async fn delete_skill_collection(
    collection_id: String,
    store: State<'_, Arc<SkillStore>>,
) -> Result<(), AppError> {
    store
        .delete_skill_collection(&collection_id)
        .map_err(AppError::db)
}

#[tauri::command]
pub async fn add_skills_to_collections(
    skill_ids: Vec<String>,
    collection_ids: Vec<String>,
    store: State<'_, Arc<SkillStore>>,
) -> Result<(), AppError> {
    if skill_ids.is_empty() || collection_ids.is_empty() {
        return Err(AppError::invalid_input(
            "At least one skill and one collection are required",
        ));
    }
    store
        .add_skills_to_collections(&skill_ids, &collection_ids)
        .map_err(AppError::db)
}

#[tauri::command]
pub async fn reorder_collection_skills(
    collection_id: String,
    ordered_skill_ids: Vec<String>,
    store: State<'_, Arc<SkillStore>>,
) -> Result<(), AppError> {
    store
        .reorder_collection_skills(&collection_id, &ordered_skill_ids)
        .map_err(AppError::db)
}

#[tauri::command]
pub async fn identify_skill_sources(
    repository_urls: Vec<String>,
    store: State<'_, Arc<SkillStore>>,
) -> Result<IdentifySkillSourcesResult, AppError> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut canonical_urls = Vec::new();
        let mut seen = HashSet::new();
        for raw in repository_urls {
            let canonical = canonical_repository_url(&raw)
                .map_err(|error| AppError::invalid_input(error.to_string()))?;
            if seen.insert(canonical.to_ascii_lowercase()) {
                canonical_urls.push(canonical);
            }
        }
        if canonical_urls.is_empty() {
            return Err(AppError::invalid_input(
                "At least one HTTPS repository URL is required",
            ));
        }

        let skills = store.get_all_skills().map_err(AppError::db)?;
        let local: Vec<LocalSkillFingerprint> = skills
            .into_iter()
            .filter_map(|skill| {
                skill.content_hash.map(|content_hash| LocalSkillFingerprint {
                    skill_id: skill.id,
                    skill_name: skill.name,
                    content_hash,
                })
            })
            .collect();
        let mut remote = Vec::new();
        let mut failed_repositories = Vec::new();
        for repo_url in canonical_urls {
            match scan_repository_fingerprints(&repo_url) {
                Ok(mut fingerprints) => remote.append(&mut fingerprints),
                Err(error) => failed_repositories.push(RepositoryScanFailure {
                    repository_url: repo_url,
                    error: error.to_string(),
                }),
            }
        }

        let report = match_unique_origins(&local, &remote);
        let now = chrono::Utc::now().to_rfc3339();
        let origins: Vec<SkillSourceOriginRecord> = report
            .matches
            .iter()
            .map(|item| SkillSourceOriginRecord {
                skill_id: item.skill_id.clone(),
                repo_url: item.repo_url.clone(),
                repo_path: Some(item.repo_path.clone()),
                detection_method: item.detection_method.clone(),
                confidence: "verified".to_string(),
                updated_at: now.clone(),
            })
            .collect();
        store
            .replace_verified_skill_source_origins(&origins)
            .map_err(AppError::db)?;

        Ok(IdentifySkillSourcesResult {
            matched: origins.len(),
            unmatched_skill_ids: report.unmatched_skill_ids,
            ambiguous_skill_ids: report.ambiguous_skill_ids,
            failed_repositories,
        })
    })
    .await?
}

fn set_skill_source_origins_internal(
    store: &SkillStore,
    skill_ids: &[String],
    repository_url: &str,
) -> Result<usize, AppError> {
    if skill_ids.is_empty() {
        return Err(AppError::invalid_input("At least one skill must be selected"));
    }
    let repository_url = canonical_repository_url(repository_url)
        .map_err(|error| AppError::invalid_input(error.to_string()))?;
    let available_ids: HashSet<String> = store
        .get_all_skills()
        .map_err(AppError::db)?
        .into_iter()
        .map(|skill| skill.id)
        .collect();
    let missing_ids: Vec<&String> = skill_ids
        .iter()
        .filter(|skill_id| !available_ids.contains(*skill_id))
        .collect();
    if !missing_ids.is_empty() {
        return Err(AppError::invalid_input(format!(
            "Unknown skill IDs: {}",
            missing_ids
                .into_iter()
                .map(String::as_str)
                .collect::<Vec<_>>()
                .join(", ")
        )));
    }

    let now = chrono::Utc::now().to_rfc3339();
    let mut seen = HashSet::new();
    let origins: Vec<SkillSourceOriginRecord> = skill_ids
        .iter()
        .filter(|skill_id| seen.insert((*skill_id).clone()))
        .map(|skill_id| SkillSourceOriginRecord {
            skill_id: skill_id.clone(),
            repo_url: repository_url.clone(),
            repo_path: None,
            detection_method: "manual".to_string(),
            confidence: "verified".to_string(),
            updated_at: now.clone(),
        })
        .collect();
    store
        .replace_verified_skill_source_origins(&origins)
        .map_err(AppError::db)
}

#[tauri::command]
pub async fn set_skill_source_origin(
    skill_ids: Vec<String>,
    repository_url: String,
    store: State<'_, Arc<SkillStore>>,
) -> Result<SaveLocalizationsResult, AppError> {
    let store = store.inner().clone();
    let saved = tauri::async_runtime::spawn_blocking(move || {
        set_skill_source_origins_internal(&store, &skill_ids, &repository_url)
    })
    .await??;
    Ok(SaveLocalizationsResult { saved })
}

#[tauri::command]
pub async fn install_skills_to_project(
    project_path: String,
    skill_ids: Vec<String>,
    conflict_policy: String,
    store: State<'_, Arc<SkillStore>>,
) -> Result<SkillCenterInstallResult, AppError> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let project = canonical_project(&project_path)?;
        ensure_registered_project(&store, &project)?;
        if !matches!(conflict_policy.as_str(), "cancel" | "keep" | "replace") {
            return Err(AppError::invalid_input("Unsupported conflict policy"));
        }
        let all_skills = store.get_all_skills().map_err(AppError::db)?;
        let by_id: HashMap<_, _> = all_skills
            .into_iter()
            .map(|skill| (skill.id.clone(), skill))
            .collect();
        let selected: Vec<SkillRecord> = skill_ids
            .iter()
            .map(|id| {
                by_id
                    .get(id)
                    .cloned()
                    .ok_or_else(|| AppError::not_found(format!("Unknown skill: {id}")))
            })
            .collect::<Result<_, _>>()?;
        let localizations = localization_map(&store)?;
        let state_root = ensure_project_directory(&project, &[".skill-center"])?;
        let skills_root = ensure_project_directory(&project, &[".agents", "skills"])?;
        let staging_root = ensure_project_directory(&project, &[".skill-center", ".staging"])?;
        let staging = staging_root.join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&staging).map_err(AppError::io)?;
        let lock_path = state_root.join("skills.lock.json");
        let mut lock = read_lock(&lock_path)?;
        let mut installed = Vec::new();
        let mut kept = Vec::new();
        let mut conflicts = Vec::new();
        let mut moved: Vec<(String, PathBuf)> = Vec::new();

        let operation = (|| {
            for skill in &selected {
                validate_invoke_name(&skill.name)?;
                let destination = skills_root.join(&skill.name);
                if destination.exists() {
                    if fs::symlink_metadata(&destination)
                        .map_err(AppError::io)?
                        .file_type()
                        .is_symlink()
                    {
                        return Err(AppError::invalid_input(format!(
                            "Project link is not allowed: {}",
                            destination.display()
                        )));
                    }
                    conflicts.push(skill.name.clone());
                    match conflict_policy.as_str() {
                        "cancel" => {
                            return Err(AppError::invalid_input(format!(
                                "Skill conflict: {}",
                                skill.name
                            )))
                        }
                        "keep" => {
                            kept.push(skill.name.clone());
                            continue;
                        }
                        "replace" => {}
                        _ => unreachable!(),
                    }
                }
                let staged = staging.join("new").join(&skill.name);
                copy_skill_checked(Path::new(&skill.central_path), &staged)?;
                let localization = localizations.get(&skill.id);
                merge_openai_yaml(
                    &staged.join("agents").join("openai.yaml"),
                    localization
                        .map(|item| item.zh_name.as_str())
                        .unwrap_or(&skill.name),
                    localization
                        .map(|item| item.zh_summary.as_str())
                        .or(skill.description.as_deref())
                        .unwrap_or("Codex skill"),
                )?;
                if destination.exists() {
                    let backup = staging.join("backup").join(&skill.name);
                    if let Some(parent) = backup.parent() {
                        fs::create_dir_all(parent).map_err(AppError::io)?;
                    }
                    fs::rename(&destination, backup).map_err(AppError::io)?;
                }
                fs::rename(&staged, &destination).map_err(AppError::io)?;
                moved.push((skill.name.clone(), destination.clone()));
                installed.push(skill.name.clone());

                let installed_hash =
                    content_hash::hash_directory(&destination).map_err(AppError::io)?;
                lock.skills.retain(|entry| entry.id != skill.id);
                lock.skills.push(SkillLockEntry {
                    id: skill.id.clone(),
                    invoke_name: skill.name.clone(),
                    source: SkillLockSource {
                        repo_url: skill
                            .source_ref_resolved
                            .clone()
                            .or_else(|| skill.source_ref.clone()),
                        repo_path: skill.source_subpath.clone(),
                        commit: skill.source_revision.clone(),
                    },
                    source_hash: skill.content_hash.clone(),
                    installed_hash,
                    installed_path: format!(".agents/skills/{}", skill.name),
                    localization_revision: localization
                        .map(|item| item.status.clone())
                        .unwrap_or_else(|| "missing".to_string()),
                    installed_at: chrono::Utc::now().to_rfc3339(),
                });
            }
            lock.version = 1;
            write_lock(&lock_path, &lock)?;
            Ok(())
        })();

        if let Err(error) = operation {
            for (name, destination) in moved.into_iter().rev() {
                let _ = fs::remove_dir_all(&destination);
                let backup = staging.join("backup").join(name);
                if backup.exists() {
                    let _ = fs::rename(backup, destination);
                }
            }
            let _ = fs::remove_dir_all(&staging);
            return Err(error);
        }
        fs::remove_dir_all(&staging).map_err(AppError::io)?;
        Ok(SkillCenterInstallResult {
            installed,
            kept,
            conflicts,
        })
    })
    .await?
}

#[tauri::command]
pub async fn prepare_skill_center_invocation(
    project_path: String,
    ordered_items: Option<Vec<InvocationSelectionItem>>,
    ordered_skill_ids: Option<Vec<String>>,
    task_text: String,
    store: State<'_, Arc<SkillStore>>,
) -> Result<InvocationDraftRecord, AppError> {
    let project = canonical_project(&project_path)?;
    ensure_registered_project(&store, &project)?;
    let skills = store.get_all_skills().map_err(AppError::db)?;
    let by_id: HashMap<_, _> = skills
        .into_iter()
        .map(|skill| (skill.id.clone(), skill))
        .collect();
    let legacy_skill_ids = ordered_skill_ids.unwrap_or_default();
    let ordered_items = ordered_items.unwrap_or_else(|| {
        legacy_skill_ids
            .iter()
            .map(|id| InvocationSelectionItem::Skill { id: id.clone() })
            .collect()
    });
    if ordered_items.is_empty() {
        return Err(AppError::invalid_input(
            "At least one collection or skill must be selected",
        ));
    }
    let collections = store.list_skill_collections().map_err(AppError::db)?;
    let valid_skill_ids: HashSet<String> = by_id.keys().cloned().collect();
    let expansion = expand_invocation_selection(&ordered_items, &collections, &valid_skill_ids);
    let invoke_names: Vec<String> = expansion
        .ordered_skill_ids
        .iter()
        .filter_map(|id| by_id.get(id).map(|skill| skill.name.clone()))
        .collect();
    let mentions = invoke_names
        .iter()
        .map(|name| format!("${name}"))
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed_task = task_text.trim();
    let message = if expansion.missing_skill_ids.is_empty()
        && expansion.missing_collection_ids.is_empty()
        && expansion.empty_collection_ids.is_empty()
    {
        if trimmed_task.is_empty() {
            mentions
        } else {
            format!("{mentions}\n\n{trimmed_task}")
        }
    } else {
        String::new()
    };
    let draft = InvocationDraftRecord {
        id: uuid::Uuid::new_v4().to_string(),
        project_path: project.to_string_lossy().to_string(),
        ordered_items,
        ordered_skill_ids: expansion.ordered_skill_ids,
        invoke_names,
        task_text,
        message,
        missing_collection_ids: expansion.missing_collection_ids,
        missing_skill_ids: expansion.missing_skill_ids,
        empty_collection_ids: expansion.empty_collection_ids,
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    store.save_invocation_draft(&draft).map_err(AppError::db)?;
    Ok(draft)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::skill_collection::{
        expand_invocation_selection, InvocationSelectionItem, SkillCollectionRecord,
    };

    fn sample_skill(id: &str, name: &str, central_path: &Path) -> SkillRecord {
        SkillRecord {
            id: id.to_string(),
            name: name.to_string(),
            description: None,
            source_type: "import".to_string(),
            source_ref: Some(central_path.to_string_lossy().to_string()),
            source_ref_resolved: None,
            source_subpath: None,
            source_branch: None,
            source_revision: None,
            remote_revision: None,
            central_path: central_path.to_string_lossy().to_string(),
            content_hash: Some(format!("hash-{id}")),
            enabled: true,
            created_at: 0,
            updated_at: 0,
            status: "ok".to_string(),
            update_status: "local_only".to_string(),
            last_checked_at: None,
            last_check_error: None,
        }
    }

    #[test]
    fn merge_openai_yaml_preserves_existing_interface_fields() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("agents/openai.yaml");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            &path,
            "interface:\n  icon_small: ./assets/icon.svg\npolicy:\n  allow_implicit_invocation: false\n",
        )
        .unwrap();
        merge_openai_yaml(&path, "中文名", "中文简介").unwrap();
        let value: Value = serde_yaml::from_str(&fs::read_to_string(path).unwrap()).unwrap();
        assert_eq!(value["interface"]["display_name"], "中文名");
        assert_eq!(value["interface"]["icon_small"], "./assets/icon.svg");
        assert_eq!(value["policy"]["allow_implicit_invocation"], false);
    }

    #[test]
    fn scans_skill_fingerprints_from_a_cloned_repository() {
        let current = std::env::current_dir().unwrap();
        let source = tempfile::tempdir_in(&current).unwrap();
        let skill_dir = source.path().join("skills").join("demo");
        fs::create_dir_all(&skill_dir).unwrap();
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: demo\ndescription: Demo skill.\n---\n",
        )
        .unwrap();
        let repository = git2::Repository::init(source.path()).unwrap();
        let mut index = repository.index().unwrap();
        index
            .add_all(["*"].iter(), git2::IndexAddOption::DEFAULT, None)
            .unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repository.find_tree(tree_id).unwrap();
        let signature = git2::Signature::now("Skill Center", "skill-center@example.test").unwrap();
        repository
            .commit(Some("HEAD"), &signature, &signature, "fixture", &tree, &[])
            .unwrap();

        let fingerprints = scan_repository_fingerprints_in(
            source.path().to_string_lossy().as_ref(),
            Some(&current),
            false,
        )
        .unwrap();

        assert_eq!(fingerprints.len(), 1);
        assert_eq!(fingerprints[0].repo_path, "skills/demo");
        assert!(!fingerprints[0].content_hash.is_empty());
    }

    #[test]
    fn manually_assigns_one_repository_to_multiple_selected_skills_atomically() {
        let temp = tempfile::tempdir().unwrap();
        let store = SkillStore::new(&temp.path().join("test.db")).unwrap();
        let skill_one_path = temp.path().join("skill-one");
        let skill_two_path = temp.path().join("skill-two");
        store
            .insert_skill(&sample_skill("skill-one", "one", &skill_one_path))
            .unwrap();
        store
            .insert_skill(&sample_skill("skill-two", "two", &skill_two_path))
            .unwrap();

        let saved = set_skill_source_origins_internal(
            &store,
            &["skill-one".to_string(), "skill-two".to_string()],
            "https://GitHub.com/Anthropics/Skills.git",
        )
        .unwrap();

        assert_eq!(saved, 2);
        let origins = store.get_skill_source_origins().unwrap();
        assert_eq!(origins.len(), 2);
        assert!(origins.iter().all(|origin| {
            origin.repo_url == "https://github.com/Anthropics/Skills"
                && origin.repo_path.is_none()
                && origin.detection_method == "manual"
                && origin.confidence == "verified"
        }));

        let second_temp = tempfile::tempdir().unwrap();
        let second_store = SkillStore::new(&second_temp.path().join("test.db")).unwrap();
        second_store
            .insert_skill(&sample_skill(
                "skill-one",
                "one",
                &second_temp.path().join("skill-one"),
            ))
            .unwrap();

        assert!(set_skill_source_origins_internal(
            &second_store,
            &["skill-one".to_string(), "missing".to_string()],
            "https://github.com/anthropics/skills",
        )
        .is_err());
        assert!(second_store.get_skill_source_origins().unwrap().is_empty());
    }

    #[test]
    fn expands_mixed_collections_and_skills_in_order_with_first_occurrence_deduplication() {
        let collections = vec![
            SkillCollectionRecord {
                id: "design".into(),
                name: "设计".into(),
                description: None,
                skill_ids: vec!["a".into(), "b".into()],
                updated_at: "2026-08-09T00:00:00Z".into(),
            },
            SkillCollectionRecord {
                id: "review".into(),
                name: "审查".into(),
                description: None,
                skill_ids: vec!["b".into(), "c".into()],
                updated_at: "2026-08-09T00:00:00Z".into(),
            },
        ];
        let items = vec![
            InvocationSelectionItem::Collection { id: "design".into() },
            InvocationSelectionItem::Skill { id: "c".into() },
            InvocationSelectionItem::Collection { id: "review".into() },
        ];
        let valid = HashSet::from(["a".to_string(), "b".to_string(), "c".to_string()]);

        let expanded = expand_invocation_selection(&items, &collections, &valid);

        assert_eq!(expanded.ordered_skill_ids, vec!["a", "b", "c"]);
        assert!(expanded.missing_collection_ids.is_empty());
        assert!(expanded.missing_skill_ids.is_empty());
        assert!(expanded.empty_collection_ids.is_empty());
    }

    #[test]
    fn reports_empty_deleted_and_stale_collection_members_without_silently_skipping() {
        let collections = vec![
            SkillCollectionRecord {
                id: "empty".into(),
                name: "空分类".into(),
                description: None,
                skill_ids: vec![],
                updated_at: "2026-08-09T00:00:00Z".into(),
            },
            SkillCollectionRecord {
                id: "stale".into(),
                name: "失效分类".into(),
                description: None,
                skill_ids: vec!["missing-skill".into()],
                updated_at: "2026-08-09T00:00:00Z".into(),
            },
        ];
        let items = vec![
            InvocationSelectionItem::Collection { id: "empty".into() },
            InvocationSelectionItem::Collection { id: "deleted".into() },
            InvocationSelectionItem::Collection { id: "stale".into() },
        ];

        let expanded = expand_invocation_selection(&items, &collections, &HashSet::new());

        assert_eq!(expanded.empty_collection_ids, vec!["empty"]);
        assert_eq!(expanded.missing_collection_ids, vec!["deleted"]);
        assert_eq!(expanded.missing_skill_ids, vec!["missing-skill"]);
        assert!(expanded.ordered_skill_ids.is_empty());
    }
}
