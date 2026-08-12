use anyhow::Result;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Mutex;

use crate::core::skill_collection::{InvocationSelectionItem, SkillCollectionRecord};

use super::audit_log::{AuditDraft, AuditEntry, MAX_ENTRIES as AUDIT_MAX_ENTRIES};
use super::crypto;

/// Settings keys whose values are encrypted at rest with AES-256-GCM.
const SENSITIVE_KEYS: &[&str] = &["proxy_url", "git_backup_remote_url"];

pub struct SkillStore {
    conn: Mutex<Connection>,
    secret_key: [u8; 32],
}

#[derive(Debug, Clone, Serialize)]
pub struct SkillLocalizationRecord {
    pub skill_id: String,
    pub zh_name: String,
    pub zh_summary: String,
    pub use_cases: Vec<String>,
    pub status: String,
    pub source_hash: Option<String>,
    pub quality_version: i64,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SkillSourceOriginRecord {
    pub skill_id: String,
    pub repo_url: String,
    pub repo_path: Option<String>,
    pub detection_method: String,
    pub confidence: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SaveSkillLocalization {
    pub skill_id: String,
    pub zh_name: String,
    pub zh_summary: String,
    #[serde(default)]
    pub use_cases: Vec<String>,
    #[serde(default = "default_localization_status")]
    pub status: String,
    pub source_hash: Option<String>,
    #[serde(default = "default_localization_quality_version")]
    pub quality_version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InvocationDraftRecord {
    pub id: String,
    pub project_path: String,
    #[serde(default)]
    pub ordered_items: Vec<InvocationSelectionItem>,
    pub ordered_skill_ids: Vec<String>,
    pub invoke_names: Vec<String>,
    pub task_text: String,
    pub message: String,
    #[serde(default)]
    pub missing_collection_ids: Vec<String>,
    #[serde(default)]
    pub missing_skill_ids: Vec<String>,
    #[serde(default)]
    pub empty_collection_ids: Vec<String>,
    pub created_at: String,
}

fn default_localization_status() -> String {
    "generated".to_string()
}

fn default_localization_quality_version() -> i64 {
    1
}

#[derive(Debug, Clone, Serialize)]
pub struct SkillRecord {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub source_type: String,
    pub source_ref: Option<String>,
    pub source_ref_resolved: Option<String>,
    pub source_subpath: Option<String>,
    pub source_branch: Option<String>,
    pub source_revision: Option<String>,
    pub remote_revision: Option<String>,
    pub central_path: String,
    pub content_hash: Option<String>,
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub status: String,
    pub update_status: String,
    pub last_checked_at: Option<i64>,
    pub last_check_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SkillTargetRecord {
    pub id: String,
    pub skill_id: String,
    pub tool: String,
    pub target_path: String,
    pub mode: String,
    pub status: String,
    pub synced_at: Option<i64>,
    pub last_error: Option<String>,
    /// SHA-256 of the central skill source at the time of the last
    /// successful sync. Compared against the current `skills.content_hash`
    /// to skip redundant Copy-mode resyncs (issue #153). `None` for rows
    /// written before this column existed, or when the source had no hash.
    pub source_hash: Option<String>,
}

/// One row of the pending-conflict projection (merge-engine design §4).
#[derive(Debug, Clone, Serialize)]
pub struct PendingConflictRow {
    pub skill_id: String,
    pub theirs_commit: String,
    pub theirs_path: Option<String>,
    pub detected_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiscoveredSkillRecord {
    pub id: String,
    pub tool: String,
    pub found_path: String,
    pub name_guess: Option<String>,
    pub fingerprint: Option<String>,
    pub found_at: i64,
    pub imported_skill_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ScenarioRecord {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub icon: Option<String>,
    pub sort_order: i32,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProjectRecord {
    pub id: String,
    pub name: String,
    pub path: String,
    pub workspace_type: String,
    pub linked_agent_key: Option<String>,
    pub linked_agent_name: Option<String>,
    pub disabled_path: Option<String>,
    pub sort_order: i32,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ScenarioSkillToolToggleRecord {
    pub scenario_id: String,
    pub skill_id: String,
    pub tool: String,
    pub enabled: bool,
    pub updated_at: i64,
}

impl SkillStore {
    pub fn new(db_path: &PathBuf) -> Result<Self> {
        let conn = Connection::open(db_path)?;
        // busy_timeout makes concurrent CLI + GUI writers wait briefly instead
        // of failing immediately with SQLITE_BUSY. 5s is generous for any
        // realistic write contention here.
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")?;

        super::migrations::run_migrations(&conn)?;

        // Derive key file path from the database directory.
        let key_path = db_path
            .parent()
            .map(|p| p.join(".secret.key"))
            .unwrap_or_else(|| PathBuf::from(".secret.key"));
        let secret_key = crypto::load_or_create_key(&key_path)?;

        Ok(Self {
            conn: Mutex::new(conn),
            secret_key,
        })
    }

    // ── Skills CRUD ──

    pub fn insert_skill(&self, skill: &SkillRecord) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO skills (
                id, name, description, source_type, source_ref, source_ref_resolved, source_subpath,
                source_branch, source_revision, remote_revision, central_path, content_hash, enabled,
                created_at, updated_at, status, update_status, last_checked_at, last_check_error
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)",
            params![
                skill.id,
                skill.name,
                skill.description,
                skill.source_type,
                skill.source_ref,
                skill.source_ref_resolved,
                skill.source_subpath,
                skill.source_branch,
                skill.source_revision,
                skill.remote_revision,
                skill.central_path,
                skill.content_hash,
                skill.enabled,
                skill.created_at,
                skill.updated_at,
                skill.status,
                skill.update_status,
                skill.last_checked_at,
                skill.last_check_error,
            ],
        )?;
        Ok(())
    }

    pub fn upsert_skill(&self, skill: &SkillRecord) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO skills (
                id, name, description, source_type, source_ref, source_ref_resolved, source_subpath,
                source_branch, source_revision, remote_revision, central_path, content_hash, enabled,
                created_at, updated_at, status, update_status, last_checked_at, last_check_error
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                description = excluded.description,
                source_type = excluded.source_type,
                source_ref = excluded.source_ref,
                source_ref_resolved = excluded.source_ref_resolved,
                source_subpath = excluded.source_subpath,
                source_branch = excluded.source_branch,
                source_revision = excluded.source_revision,
                remote_revision = excluded.remote_revision,
                central_path = excluded.central_path,
                content_hash = excluded.content_hash,
                enabled = excluded.enabled,
                updated_at = excluded.updated_at,
                status = excluded.status,
                update_status = excluded.update_status,
                last_checked_at = excluded.last_checked_at,
                last_check_error = excluded.last_check_error",
            params![
                skill.id,
                skill.name,
                skill.description,
                skill.source_type,
                skill.source_ref,
                skill.source_ref_resolved,
                skill.source_subpath,
                skill.source_branch,
                skill.source_revision,
                skill.remote_revision,
                skill.central_path,
                skill.content_hash,
                skill.enabled,
                skill.created_at,
                skill.updated_at,
                skill.status,
                skill.update_status,
                skill.last_checked_at,
                skill.last_check_error,
            ],
        )?;
        Ok(())
    }

    pub fn get_all_skills(&self) -> Result<Vec<SkillRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, description, source_type, source_ref, source_ref_resolved, source_subpath,
                    source_branch, source_revision, remote_revision, central_path, content_hash, enabled,
                    created_at, updated_at, status, update_status, last_checked_at, last_check_error
             FROM skills ORDER BY name",
        )?;
        let rows = stmt.query_map([], map_skill_row)?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn get_skill_by_id(&self, id: &str) -> Result<Option<SkillRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, description, source_type, source_ref, source_ref_resolved, source_subpath,
                    source_branch, source_revision, remote_revision, central_path, content_hash, enabled,
                    created_at, updated_at, status, update_status, last_checked_at, last_check_error
             FROM skills WHERE id = ?1",
        )?;
        let mut rows = stmt.query_map(params![id], map_skill_row)?;
        Ok(rows.next().and_then(|r| r.ok()))
    }

    pub fn get_skill_by_central_path(&self, central_path: &str) -> Result<Option<SkillRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, description, source_type, source_ref, source_ref_resolved, source_subpath,
                    source_branch, source_revision, remote_revision, central_path, content_hash, enabled,
                    created_at, updated_at, status, update_status, last_checked_at, last_check_error
             FROM skills WHERE central_path = ?1",
        )?;
        let mut rows = stmt.query_map(params![central_path], map_skill_row)?;
        Ok(rows.next().and_then(|r| r.ok()))
    }

    pub fn get_skill_by_source_ref(
        &self,
        source_type: &str,
        source_ref: &str,
    ) -> Result<Option<SkillRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, description, source_type, source_ref, source_ref_resolved, source_subpath,
                    source_branch, source_revision, remote_revision, central_path, content_hash, enabled,
                    created_at, updated_at, status, update_status, last_checked_at, last_check_error
             FROM skills
             WHERE source_type = ?1 AND source_ref = ?2",
        )?;
        let mut rows = stmt.query_map(params![source_type, source_ref], map_skill_row)?;
        Ok(rows.next().and_then(|r| r.ok()))
    }

    pub fn update_skill_source_metadata(
        &self,
        id: &str,
        source_ref_resolved: Option<&str>,
        source_subpath: Option<&str>,
        source_branch: Option<&str>,
        source_revision: Option<&str>,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "UPDATE skills
             SET source_ref_resolved = ?1, source_subpath = ?2, source_branch = ?3, source_revision = ?4, updated_at = ?5
             WHERE id = ?6",
            params![
                source_ref_resolved,
                source_subpath,
                source_branch,
                source_revision,
                now,
                id
            ],
        )?;
        Ok(())
    }

    pub fn update_skill_check_state(
        &self,
        id: &str,
        remote_revision: Option<&str>,
        update_status: &str,
        last_check_error: Option<&str>,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "UPDATE skills
             SET remote_revision = ?1, update_status = ?2, last_checked_at = ?3, last_check_error = ?4
             WHERE id = ?5",
            params![remote_revision, update_status, now, last_check_error, id],
        )?;
        Ok(())
    }

    pub fn update_skill_update_status(&self, id: &str, update_status: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE skills SET update_status = ?1 WHERE id = ?2",
            params![update_status, id],
        )?;
        Ok(())
    }

    pub fn update_skill_enabled(&self, id: &str, enabled: bool) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "UPDATE skills SET enabled = ?1, updated_at = ?2 WHERE id = ?3",
            params![enabled, now, id],
        )?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_skill_after_install(
        &self,
        id: &str,
        name: &str,
        description: Option<&str>,
        source_revision: Option<&str>,
        remote_revision: Option<&str>,
        content_hash: Option<&str>,
        update_status: &str,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "UPDATE skills
             SET name = ?1, description = ?2, source_revision = ?3, remote_revision = ?4, content_hash = ?5,
                 updated_at = ?6, update_status = ?7, last_checked_at = ?6, last_check_error = NULL
             WHERE id = ?8",
            params![
                name,
                description,
                source_revision,
                remote_revision,
                content_hash,
                now,
                update_status,
                id
            ],
        )?;
        Ok(())
    }

    pub fn update_skill_source_ref(&self, id: &str, source_ref: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE skills SET source_ref = ?1 WHERE id = ?2",
            params![source_ref, id],
        )?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_skill_after_reinstall(
        &self,
        id: &str,
        name: &str,
        description: Option<&str>,
        source_type: &str,
        source_ref: Option<&str>,
        source_ref_resolved: Option<&str>,
        source_subpath: Option<&str>,
        source_branch: Option<&str>,
        source_revision: Option<&str>,
        remote_revision: Option<&str>,
        content_hash: Option<&str>,
        update_status: &str,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "UPDATE skills
             SET name = ?1, description = ?2, source_type = ?3, source_ref = ?4, source_ref_resolved = ?5,
                 source_subpath = ?6, source_branch = ?7, source_revision = ?8, remote_revision = ?9,
                 content_hash = ?10, updated_at = ?11, status = 'ok', update_status = ?12, last_checked_at = ?11,
                 last_check_error = NULL
             WHERE id = ?13",
            params![
                name,
                description,
                source_type,
                source_ref,
                source_ref_resolved,
                source_subpath,
                source_branch,
                source_revision,
                remote_revision,
                content_hash,
                now,
                update_status,
                id
            ],
        )?;
        Ok(())
    }

    /// Park every skill's `central_path` on a unique placeholder before a
    /// reindex rewrites them. Path reassignments between existing skills
    /// (renames, collision reshuffles after a merge) would otherwise collide
    /// with the UNIQUE constraint mid-loop — e.g. skill A moving onto the
    /// path skill B is about to vacate.
    pub fn park_central_paths_for_reindex(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE skills SET central_path = 'sm-reindex-parked://' || id",
            [],
        )?;
        Ok(())
    }

    pub fn delete_skill(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM skills WHERE id = ?1", params![id])?;
        Ok(())
    }

    // ── Targets ──

    pub fn insert_target(&self, target: &SkillTargetRecord) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO skill_targets (id, skill_id, tool, target_path, mode, status, synced_at, last_error, source_hash)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                target.id,
                target.skill_id,
                target.tool,
                target.target_path,
                target.mode,
                target.status,
                target.synced_at,
                target.last_error,
                target.source_hash,
            ],
        )?;
        Ok(())
    }

    pub fn get_targets_for_skill(&self, skill_id: &str) -> Result<Vec<SkillTargetRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, skill_id, tool, target_path, mode, status, synced_at, last_error, source_hash FROM skill_targets WHERE skill_id = ?1",
        )?;
        let rows = stmt.query_map(params![skill_id], |row| {
            Ok(SkillTargetRecord {
                id: row.get(0)?,
                skill_id: row.get(1)?,
                tool: row.get(2)?,
                target_path: row.get(3)?,
                mode: row.get(4)?,
                status: row.get(5)?,
                synced_at: row.get(6)?,
                last_error: row.get(7)?,
                source_hash: row.get(8)?,
            })
        })?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn get_all_targets(&self) -> Result<Vec<SkillTargetRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, skill_id, tool, target_path, mode, status, synced_at, last_error, source_hash FROM skill_targets",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(SkillTargetRecord {
                id: row.get(0)?,
                skill_id: row.get(1)?,
                tool: row.get(2)?,
                target_path: row.get(3)?,
                mode: row.get(4)?,
                status: row.get(5)?,
                synced_at: row.get(6)?,
                last_error: row.get(7)?,
                source_hash: row.get(8)?,
            })
        })?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn delete_target(&self, skill_id: &str, tool: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM skill_targets WHERE skill_id = ?1 AND tool = ?2",
            params![skill_id, tool],
        )?;
        Ok(())
    }

    // ── Discovered Skills ──

    pub fn clear_discovered(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM discovered_skills", [])?;
        Ok(())
    }

    pub fn insert_discovered(&self, rec: &DiscoveredSkillRecord) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO discovered_skills (id, tool, found_path, name_guess, fingerprint, found_at, imported_skill_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                rec.id,
                rec.tool,
                rec.found_path,
                rec.name_guess,
                rec.fingerprint,
                rec.found_at,
                rec.imported_skill_id,
            ],
        )?;
        Ok(())
    }

    pub fn get_all_discovered(&self) -> Result<Vec<DiscoveredSkillRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, tool, found_path, name_guess, fingerprint, found_at, imported_skill_id FROM discovered_skills",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(DiscoveredSkillRecord {
                id: row.get(0)?,
                tool: row.get(1)?,
                found_path: row.get(2)?,
                name_guess: row.get(3)?,
                fingerprint: row.get(4)?,
                found_at: row.get(5)?,
                imported_skill_id: row.get(6)?,
            })
        })?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    // ── Cache ──

    pub fn get_cache(&self, key: &str, ttl_secs: i64) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        let mut stmt = conn
            .prepare("SELECT data FROM skillssh_cache WHERE cache_key = ?1 AND fetched_at > ?2")?;
        let cutoff = now - ttl_secs;
        let mut rows = stmt.query_map(params![key, cutoff], |row| row.get::<_, String>(0))?;
        Ok(rows.next().and_then(|r| r.ok()))
    }

    pub fn set_cache(&self, key: &str, data: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        conn.execute(
            "INSERT OR REPLACE INTO skillssh_cache (cache_key, data, fetched_at) VALUES (?1, ?2, ?3)",
            params![key, data, now],
        )?;
        Ok(())
    }

    // ── Pending conflicts (merge-engine design §4) ──
    // A rebuildable UI projection of the trailer-derived pending set; never
    // an input to merge decisions.

    pub fn replace_pending_conflicts(&self, rows: &[PendingConflictRow]) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM pending_conflicts", [])?;
        for row in rows {
            tx.execute(
                "INSERT OR REPLACE INTO pending_conflicts
                 (skill_id, theirs_commit, theirs_path, detected_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![row.skill_id, row.theirs_commit, row.theirs_path, row.detected_at],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn list_pending_conflicts(&self) -> Result<Vec<PendingConflictRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT skill_id, theirs_commit, theirs_path, detected_at
             FROM pending_conflicts ORDER BY detected_at DESC, skill_id",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(PendingConflictRow {
                    skill_id: row.get(0)?,
                    theirs_commit: row.get(1)?,
                    theirs_path: row.get(2)?,
                    detected_at: row.get(3)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    // ── Settings ──

    pub fn proxy_url(&self) -> Option<String> {
        self.get_setting("proxy_url")
            .ok()
            .flatten()
            .filter(|s| !s.is_empty())
    }

    pub fn get_setting(&self, key: &str) -> Result<Option<String>> {
        // Read the raw stored value while holding the lock, then release it
        // before any write-back so we don't re-enter the mutex.
        let raw = {
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn.prepare("SELECT value FROM settings WHERE key = ?1")?;
            let mut rows = stmt.query_map(params![key], |row| row.get::<_, String>(0))?;
            rows.next().and_then(|r| r.ok())
        };

        let value = match raw {
            None => return Ok(None),
            Some(v) => v,
        };

        if SENSITIVE_KEYS.contains(&key) {
            if crypto::is_encrypted(&value) {
                // Happy path: already encrypted, just decrypt.
                Ok(Some(crypto::decrypt(&self.secret_key, &value)?))
            } else {
                // Backward compat: old plaintext value — upgrade it silently.
                let encrypted = crypto::encrypt(&self.secret_key, &value)?;
                let conn = self.conn.lock().unwrap();
                conn.execute(
                    "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                    params![key, encrypted],
                )?;
                Ok(Some(value))
            }
        } else {
            Ok(Some(value))
        }
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        let stored = if SENSITIVE_KEYS.contains(&key) {
            crypto::encrypt(&self.secret_key, value)?
        } else {
            value.to_string()
        };
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
            params![key, stored],
        )?;
        Ok(())
    }

    pub fn remap_tool_key_references(&self, old_key: &str, new_key: &str) -> Result<()> {
        if old_key == new_key {
            return Ok(());
        }
        let conn = self.conn.lock().unwrap();

        // scenario_skill_tools has a composite PK (scenario_id, skill_id, tool). If both old/new
        // rows exist for the same skill in the same scenario, keep the new-key row.
        conn.execute(
            "DELETE FROM scenario_skill_tools AS old_rows
             WHERE old_rows.tool = ?1
               AND EXISTS (
                 SELECT 1
                 FROM scenario_skill_tools AS new_rows
                 WHERE new_rows.tool = ?2
                   AND new_rows.scenario_id = old_rows.scenario_id
                   AND new_rows.skill_id = old_rows.skill_id
               )",
            params![old_key, new_key],
        )?;
        conn.execute(
            "UPDATE scenario_skill_tools SET tool = ?2 WHERE tool = ?1",
            params![old_key, new_key],
        )?;

        // skill_targets has UNIQUE(skill_id, tool). Same strategy: keep existing new-key rows.
        conn.execute(
            "DELETE FROM skill_targets AS old_rows
             WHERE old_rows.tool = ?1
               AND EXISTS (
                 SELECT 1
                 FROM skill_targets AS new_rows
                 WHERE new_rows.tool = ?2
                   AND new_rows.skill_id = old_rows.skill_id
               )",
            params![old_key, new_key],
        )?;
        conn.execute(
            "UPDATE skill_targets SET tool = ?2 WHERE tool = ?1",
            params![old_key, new_key],
        )?;

        conn.execute(
            "UPDATE discovered_skills SET tool = ?2 WHERE tool = ?1",
            params![old_key, new_key],
        )?;
        Ok(())
    }

    pub fn has_tool_key_references(&self, key: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT EXISTS(SELECT 1 FROM skill_targets WHERE tool = ?1)
             OR EXISTS(SELECT 1 FROM discovered_skills WHERE tool = ?1)
             OR EXISTS(SELECT 1 FROM scenario_skill_tools WHERE tool = ?1)",
        )?;
        let exists: i64 = stmt.query_row(params![key], |row| row.get(0))?;
        Ok(exists != 0)
    }

    // ── Scenarios ──

    pub fn insert_scenario(&self, scenario: &ScenarioRecord) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO scenarios (id, name, description, icon, sort_order, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                scenario.id,
                scenario.name,
                scenario.description,
                scenario.icon,
                scenario.sort_order,
                scenario.created_at,
                scenario.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn get_all_scenarios(&self) -> Result<Vec<ScenarioRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, description, icon, sort_order, created_at, updated_at FROM scenarios ORDER BY sort_order, created_at",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(ScenarioRecord {
                id: row.get(0)?,
                name: row.get(1)?,
                description: row.get(2)?,
                icon: row.get(3)?,
                sort_order: row.get(4)?,
                created_at: row.get(5)?,
                updated_at: row.get(6)?,
            })
        })?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn update_scenario(
        &self,
        id: &str,
        name: &str,
        description: Option<&str>,
        icon: Option<&str>,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "UPDATE scenarios SET name = ?1, description = ?2, icon = ?3, updated_at = ?4 WHERE id = ?5",
            params![name, description, icon, now, id],
        )?;
        Ok(())
    }

    pub fn delete_scenario(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM scenarios WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn reorder_scenarios(&self, ids: &[String]) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        for (i, id) in ids.iter().enumerate() {
            tx.execute(
                "UPDATE scenarios SET sort_order = ?1 WHERE id = ?2",
                params![i as i32, id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn reorder_projects(&self, ids: &[String]) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        for (i, id) in ids.iter().enumerate() {
            tx.execute(
                "UPDATE projects SET sort_order = ?1 WHERE id = ?2",
                params![i as i32, id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    // ── Scenario-Skill mapping ──

    pub fn add_skill_to_scenario(&self, scenario_id: &str, skill_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "INSERT OR IGNORE INTO scenario_skills (scenario_id, skill_id, added_at) VALUES (?1, ?2, ?3)",
            params![scenario_id, skill_id, now],
        )?;
        Ok(())
    }

    pub fn remove_skill_from_scenario(&self, scenario_id: &str, skill_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM scenario_skills WHERE scenario_id = ?1 AND skill_id = ?2",
            params![scenario_id, skill_id],
        )?;
        Ok(())
    }

    pub fn reorder_scenario_skills(&self, scenario_id: &str, skill_ids: &[String]) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        for (i, skill_id) in skill_ids.iter().enumerate() {
            tx.execute(
                "UPDATE scenario_skills SET sort_order = ?1 WHERE scenario_id = ?2 AND skill_id = ?3",
                params![i as i32, scenario_id, skill_id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn get_skill_ids_for_scenario(&self, scenario_id: &str) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT skill_id FROM scenario_skills WHERE scenario_id = ?1 ORDER BY sort_order, added_at",
        )?;
        let rows = stmt.query_map(params![scenario_id], |row| row.get::<_, String>(0))?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn get_skills_for_scenario(&self, scenario_id: &str) -> Result<Vec<SkillRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT s.id, s.name, s.description, s.source_type, s.source_ref, s.source_ref_resolved, s.source_subpath,
                    s.source_branch, s.source_revision, s.remote_revision, s.central_path, s.content_hash, s.enabled,
                    s.created_at, s.updated_at, s.status, s.update_status, s.last_checked_at, s.last_check_error
             FROM skills s
             INNER JOIN scenario_skills ss ON s.id = ss.skill_id
             WHERE ss.scenario_id = ?1
             ORDER BY ss.sort_order, s.name",
        )?;
        let rows = stmt.query_map(params![scenario_id], map_skill_row)?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn count_skills_for_scenario(&self, scenario_id: &str) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM scenario_skills WHERE scenario_id = ?1",
            params![scenario_id],
            |row| row.get(0),
        )?;
        Ok(count)
    }

    pub fn get_scenarios_for_skill(&self, skill_id: &str) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt =
            conn.prepare("SELECT scenario_id FROM scenario_skills WHERE skill_id = ?1")?;
        let rows = stmt.query_map(params![skill_id], |row| row.get::<_, String>(0))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn ensure_scenario_skill_tool_defaults(
        &self,
        scenario_id: &str,
        skill_id: &str,
        tools: &[String],
    ) -> Result<()> {
        if tools.is_empty() {
            return Ok(());
        }

        let conn = self.conn.lock().unwrap();
        let mut existing_stmt = conn.prepare(
            "SELECT tool
             FROM scenario_skill_tools
             WHERE scenario_id = ?1 AND skill_id = ?2",
        )?;
        let existing_rows = existing_stmt.query_map(params![scenario_id, skill_id], |row| {
            row.get::<_, String>(0)
        })?;
        let existing_tools: std::collections::HashSet<String> = existing_rows
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into_iter()
            .collect();

        let missing_tools: Vec<&String> = tools
            .iter()
            .filter(|tool| !existing_tools.contains(*tool))
            .collect();
        if missing_tools.is_empty() {
            return Ok(());
        }

        let tx = conn.unchecked_transaction()?;
        let now = chrono::Utc::now().timestamp_millis();

        for tool in missing_tools {
            tx.execute(
                "INSERT OR IGNORE INTO scenario_skill_tools (scenario_id, skill_id, tool, enabled, updated_at)
                 VALUES (?1, ?2, ?3, 1, ?4)",
                params![scenario_id, skill_id, tool, now],
            )?;
        }

        tx.commit()?;
        Ok(())
    }

    pub fn set_scenario_skill_tool_enabled(
        &self,
        scenario_id: &str,
        skill_id: &str,
        tool: &str,
        enabled: bool,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "INSERT INTO scenario_skill_tools (scenario_id, skill_id, tool, enabled, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(scenario_id, skill_id, tool)
             DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at",
            params![scenario_id, skill_id, tool, enabled, now],
        )?;
        Ok(())
    }

    pub fn replace_scenarios_from_metadata(
        &self,
        scenarios: &[super::sync_metadata::ScenarioMetaFile],
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let metadata_ids: std::collections::HashSet<&str> =
            scenarios.iter().map(|s| s.scenario_id.as_str()).collect();
        {
            let mut stmt = tx.prepare("SELECT id FROM scenarios")?;
            let ids = stmt
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for id in ids {
                if !metadata_ids.contains(id.as_str()) {
                    tx.execute("DELETE FROM scenarios WHERE id = ?1", params![id])?;
                }
            }
        }
        let now = chrono::Utc::now().timestamp_millis();
        for scenario in scenarios {
            tx.execute(
                "INSERT INTO scenarios (id, name, description, icon, sort_order, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
                 ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    description = excluded.description,
                    icon = excluded.icon,
                    sort_order = excluded.sort_order,
                    updated_at = excluded.updated_at",
                params![
                    scenario.scenario_id,
                    scenario.name,
                    scenario.description,
                    scenario.icon,
                    scenario.sort_order,
                    now,
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn replace_scenario_memberships_from_metadata(
        &self,
        memberships: &[super::sync_metadata::ScenarioSkillMetaFile],
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        tx.execute("DELETE FROM scenario_skill_tools", [])?;
        tx.execute("DELETE FROM scenario_skills", [])?;

        // OR IGNORE / OR REPLACE don't suppress FK violations in SQLite, so we
        // must skip memberships that reference skills or scenarios no longer in the DB.
        let valid_skill_ids: std::collections::HashSet<String> = {
            let mut stmt = tx.prepare("SELECT id FROM skills")?;
            let ids: rusqlite::Result<std::collections::HashSet<String>> =
                stmt.query_map([], |row| row.get::<_, String>(0))?.collect();
            ids?
        };
        let valid_scenario_ids: std::collections::HashSet<String> = {
            let mut stmt = tx.prepare("SELECT id FROM scenarios")?;
            let ids: rusqlite::Result<std::collections::HashSet<String>> =
                stmt.query_map([], |row| row.get::<_, String>(0))?.collect();
            ids?
        };

        let now = chrono::Utc::now().timestamp_millis();
        for member in memberships {
            if !valid_skill_ids.contains(&member.skill_id)
                || !valid_scenario_ids.contains(&member.scenario_id)
            {
                log::warn!(
                    "Skipping stale scenario membership (scenario_id={}, skill_id={}): referenced skill or scenario no longer exists",
                    member.scenario_id,
                    member.skill_id
                );
                continue;
            }
            tx.execute(
                "INSERT OR IGNORE INTO scenario_skills (scenario_id, skill_id, added_at, sort_order)
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    member.scenario_id,
                    member.skill_id,
                    now,
                    member.sort_order,
                ],
            )?;
            for (tool, enabled) in &member.tools {
                tx.execute(
                    "INSERT OR REPLACE INTO scenario_skill_tools (scenario_id, skill_id, tool, enabled, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        member.scenario_id,
                        member.skill_id,
                        tool,
                        enabled,
                        now,
                    ],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn get_scenario_skill_tool_toggles(
        &self,
        scenario_id: &str,
        skill_id: &str,
    ) -> Result<Vec<ScenarioSkillToolToggleRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT scenario_id, skill_id, tool, enabled, updated_at
             FROM scenario_skill_tools
             WHERE scenario_id = ?1 AND skill_id = ?2
             ORDER BY tool",
        )?;
        let rows = stmt.query_map(params![scenario_id, skill_id], |row| {
            Ok(ScenarioSkillToolToggleRecord {
                scenario_id: row.get(0)?,
                skill_id: row.get(1)?,
                tool: row.get(2)?,
                enabled: row.get(3)?,
                updated_at: row.get(4)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn get_enabled_tools_for_scenario_skill(
        &self,
        scenario_id: &str,
        skill_id: &str,
    ) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT tool
             FROM scenario_skill_tools
             WHERE scenario_id = ?1 AND skill_id = ?2 AND enabled = 1",
        )?;
        let rows = stmt.query_map(params![scenario_id, skill_id], |row| {
            row.get::<_, String>(0)
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    // ── Active Scenario ──

    pub fn get_active_scenario_id(&self) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt =
            conn.prepare("SELECT scenario_id FROM active_scenario WHERE key = 'current'")?;
        let mut rows = stmt.query_map([], |row| row.get::<_, Option<String>>(0))?;
        Ok(rows.next().and_then(|r| r.ok()).flatten())
    }

    pub fn clear_active_scenario(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM active_scenario WHERE key = 'current'", [])?;
        Ok(())
    }

    pub fn set_active_scenario(&self, scenario_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO active_scenario (key, scenario_id) VALUES ('current', ?1)",
            params![scenario_id],
        )?;
        Ok(())
    }

    // ── Projects ──

    pub fn insert_project(&self, project: &ProjectRecord) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO projects (
                id, name, path, workspace_type, linked_agent_key, linked_agent_name, disabled_path,
                sort_order, created_at, updated_at
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                project.id,
                project.name,
                project.path,
                project.workspace_type,
                project.linked_agent_key,
                project.linked_agent_name,
                project.disabled_path,
                project.sort_order,
                project.created_at,
                project.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn get_all_projects(&self) -> Result<Vec<ProjectRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, path, workspace_type, linked_agent_key, linked_agent_name, disabled_path,
                    sort_order, created_at, updated_at
             FROM projects
             ORDER BY sort_order, created_at",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(ProjectRecord {
                id: row.get(0)?,
                name: row.get(1)?,
                path: row.get(2)?,
                workspace_type: row.get(3)?,
                linked_agent_key: row.get(4)?,
                linked_agent_name: row.get(5)?,
                disabled_path: row.get(6)?,
                sort_order: row.get(7)?,
                created_at: row.get(8)?,
                updated_at: row.get(9)?,
            })
        })?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn get_project_by_id(&self, id: &str) -> Result<Option<ProjectRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, path, workspace_type, linked_agent_key, linked_agent_name, disabled_path,
                    sort_order, created_at, updated_at
             FROM projects
             WHERE id = ?1",
        )?;
        let mut rows = stmt.query_map(params![id], |row| {
            Ok(ProjectRecord {
                id: row.get(0)?,
                name: row.get(1)?,
                path: row.get(2)?,
                workspace_type: row.get(3)?,
                linked_agent_key: row.get(4)?,
                linked_agent_name: row.get(5)?,
                disabled_path: row.get(6)?,
                sort_order: row.get(7)?,
                created_at: row.get(8)?,
                updated_at: row.get(9)?,
            })
        })?;
        Ok(rows.next().and_then(|r| r.ok()))
    }

    pub fn delete_project(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM projects WHERE id = ?1", params![id])?;
        Ok(())
    }

    // ── Skill Tags ──

    pub fn get_all_tags(&self) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT DISTINCT tag FROM skill_tags ORDER BY tag")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn set_tags_for_skill(&self, skill_id: &str, tags: &[String]) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM skill_tags WHERE skill_id = ?1",
            params![skill_id],
        )?;
        for tag in tags {
            let trimmed = tag.trim();
            if !trimmed.is_empty() {
                conn.execute(
                    "INSERT OR IGNORE INTO skill_tags (skill_id, tag) VALUES (?1, ?2)",
                    params![skill_id, trimmed],
                )?;
            }
        }
        Ok(())
    }

    pub fn get_tags_map(&self) -> Result<std::collections::HashMap<String, Vec<String>>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT skill_id, tag FROM skill_tags ORDER BY tag")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        let mut map: std::collections::HashMap<String, Vec<String>> =
            std::collections::HashMap::new();
        for row in rows.filter_map(|r| r.ok()) {
            map.entry(row.0).or_default().push(row.1);
        }
        Ok(map)
    }

    /// Globally rename a tag across every skill that carries it. Returns the
    /// ids of the affected skills so the caller can refresh their metadata.
    /// If a skill already has `new`, the rows are merged (no duplicate) thanks
    /// to `UPDATE OR IGNORE` followed by removing any leftover old rows.
    pub fn rename_tag(&self, old: &str, new: &str) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let affected: Vec<String> = {
            let mut stmt =
                conn.prepare("SELECT DISTINCT skill_id FROM skill_tags WHERE tag = ?1")?;
            let rows = stmt.query_map(params![old], |row| row.get::<_, String>(0))?;
            rows.filter_map(|r| r.ok()).collect()
        };
        // Guard self-rename: the cleanup DELETE below would otherwise wipe the
        // tag entirely (the UPDATE is a no-op when old == new).
        if old == new {
            return Ok(affected);
        }
        // One transaction so a crash can't leave the tag half-renamed (the
        // non-conflicting rows updated while merged rows still hold `old`).
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "UPDATE OR IGNORE skill_tags SET tag = ?1 WHERE tag = ?2",
            params![new, old],
        )?;
        tx.execute("DELETE FROM skill_tags WHERE tag = ?1", params![old])?;
        tx.commit()?;
        Ok(affected)
    }

    /// Globally remove a tag from every skill that carries it. Returns the ids
    /// of the affected skills so the caller can refresh their metadata.
    pub fn delete_tag(&self, name: &str) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let affected: Vec<String> = {
            let mut stmt =
                conn.prepare("SELECT DISTINCT skill_id FROM skill_tags WHERE tag = ?1")?;
            let rows = stmt.query_map(params![name], |row| row.get::<_, String>(0))?;
            rows.filter_map(|r| r.ok()).collect()
        };
        conn.execute("DELETE FROM skill_tags WHERE tag = ?1", params![name])?;
        Ok(affected)
    }

    // ── Audit log ──

    /// Append an audit entry. Best-effort: errors are swallowed so callers
    /// never have to wrap or propagate them. Auto-prunes when the table
    /// grows beyond AUDIT_MAX_ENTRIES.
    pub fn log_audit(&self, draft: AuditDraft) {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);

        let conn = match self.conn.lock() {
            Ok(c) => c,
            Err(_) => return,
        };
        let insert = conn.execute(
            "INSERT INTO audit_log (ts, action, skill_id, skill_name, tool, success, detail)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                ts,
                draft.action,
                draft.skill_id,
                draft.skill_name,
                draft.tool,
                draft.success as i32,
                draft.detail,
            ],
        );
        if insert.is_err() {
            return;
        }
        // Prune to MAX_ENTRIES newest. Cheap when under the cap (DELETE matches 0 rows).
        let _ = conn.execute(
            "DELETE FROM audit_log WHERE id IN (
                 SELECT id FROM audit_log ORDER BY id DESC LIMIT -1 OFFSET ?1
             )",
            params![AUDIT_MAX_ENTRIES],
        );
    }

    /// Read the most recent audit entries (newest first). When `limit` is
    /// `None`, returns everything.
    pub fn list_audit(&self, limit: Option<i64>) -> Result<Vec<AuditEntry>> {
        let conn = self.conn.lock().unwrap();
        let sql = if limit.is_some() {
            "SELECT id, ts, action, skill_id, skill_name, tool, success, detail
             FROM audit_log ORDER BY id DESC LIMIT ?1"
        } else {
            "SELECT id, ts, action, skill_id, skill_name, tool, success, detail
             FROM audit_log ORDER BY id DESC"
        };
        let mut stmt = conn.prepare(sql)?;
        let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<AuditEntry> {
            Ok(AuditEntry {
                id: row.get(0)?,
                ts: row.get(1)?,
                action: row.get(2)?,
                skill_id: row.get(3)?,
                skill_name: row.get(4)?,
                tool: row.get(5)?,
                success: row.get::<_, i32>(6)? != 0,
                detail: row.get(7)?,
            })
        };
        let rows = if let Some(n) = limit {
            stmt.query_map(params![n], map_row)?
                .collect::<rusqlite::Result<Vec<_>>>()?
        } else {
            stmt.query_map([], map_row)?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        Ok(rows)
    }

    // ── Chinese skill center overlay ──

    pub fn get_skill_localizations(&self) -> Result<Vec<SkillLocalizationRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT skill_id, zh_name, zh_summary, use_cases_json, status, source_hash, quality_version, updated_at
             FROM localizations ORDER BY zh_name",
        )?;
        let rows = stmt.query_map([], |row| {
            let use_cases_json: String = row.get(3)?;
            Ok(SkillLocalizationRecord {
                skill_id: row.get(0)?,
                zh_name: row.get(1)?,
                zh_summary: row.get(2)?,
                use_cases: serde_json::from_str(&use_cases_json).unwrap_or_default(),
                status: row.get(4)?,
                source_hash: row.get(5)?,
                quality_version: row.get(6)?,
                updated_at: row.get(7)?,
            })
        })?;
        Ok(rows.filter_map(|row| row.ok()).collect())
    }

    pub fn save_skill_localizations(&self, items: &[SaveSkillLocalization]) -> Result<usize> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        {
            let mut statement = tx.prepare(
                "INSERT INTO localizations
                   (skill_id, zh_name, zh_summary, use_cases_json, status, source_hash, quality_version, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(skill_id) DO UPDATE SET
                   zh_name=CASE
                     WHEN localizations.status='edited' AND excluded.status!='edited'
                       THEN localizations.zh_name
                     ELSE excluded.zh_name
                   END,
                   zh_summary=CASE
                     WHEN localizations.status='edited' AND excluded.status!='edited'
                       THEN localizations.zh_summary
                     ELSE excluded.zh_summary
                   END,
                   use_cases_json=CASE
                     WHEN localizations.status='edited' AND excluded.status!='edited'
                       THEN localizations.use_cases_json
                     ELSE excluded.use_cases_json
                   END,
                   status=CASE
                     WHEN localizations.status='edited' AND excluded.status!='edited'
                       THEN localizations.status
                     ELSE excluded.status
                   END,
                   quality_version=CASE
                     WHEN localizations.status='edited' AND excluded.status!='edited'
                       THEN localizations.quality_version
                     ELSE excluded.quality_version
                   END,
                   source_hash=excluded.source_hash,
                   updated_at=excluded.updated_at",
            )?;
            for item in items {
                if item.skill_id.trim().is_empty()
                    || item.zh_name.trim().is_empty()
                    || item.zh_summary.trim().is_empty()
                {
                    anyhow::bail!("skill_id, zh_name and zh_summary are required");
                }
                if !matches!(item.status.as_str(), "generated" | "edited" | "stale") {
                    anyhow::bail!("invalid localization status: {}", item.status);
                }
                if item.quality_version < 1 {
                    anyhow::bail!("quality_version must be at least 1");
                }
                statement.execute(params![
                    item.skill_id,
                    item.zh_name,
                    item.zh_summary,
                    serde_json::to_string(&item.use_cases)?,
                    item.status,
                    item.source_hash,
                    item.quality_version,
                    chrono::Utc::now().to_rfc3339(),
                ])?;
            }
        }
        tx.commit()?;
        Ok(items.len())
    }

    pub fn get_skill_source_origins(&self) -> Result<Vec<SkillSourceOriginRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT skill_id, repo_url, repo_path, detection_method, confidence, updated_at
             FROM skill_source_origins ORDER BY repo_url, repo_path",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(SkillSourceOriginRecord {
                skill_id: row.get(0)?,
                repo_url: row.get(1)?,
                repo_path: row.get(2)?,
                detection_method: row.get(3)?,
                confidence: row.get(4)?,
                updated_at: row.get(5)?,
            })
        })?;
        Ok(rows.filter_map(|row| row.ok()).collect())
    }

    pub fn list_skill_collections(&self) -> Result<Vec<SkillCollectionRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut statement = conn.prepare(
            "SELECT id, name, description, skill_ids_json, updated_at
             FROM collections ORDER BY lower(name), id",
        )?;
        let rows = statement.query_map([], |row| {
            let skill_ids_json: String = row.get(3)?;
            Ok(SkillCollectionRecord {
                id: row.get(0)?,
                name: row.get(1)?,
                description: row.get(2)?,
                skill_ids: serde_json::from_str(&skill_ids_json).unwrap_or_default(),
                updated_at: row.get(4)?,
            })
        })?;
        Ok(rows.filter_map(|row| row.ok()).collect())
    }

    pub fn save_skill_collection(&self, collection: &SkillCollectionRecord) -> Result<()> {
        let name = collection.name.trim();
        if name.is_empty() {
            anyhow::bail!("collection name is required");
        }
        let conn = self.conn.lock().unwrap();
        let duplicate: i64 = conn.query_row(
            "SELECT COUNT(*) FROM collections
             WHERE lower(trim(name))=lower(trim(?1)) AND id<>?2",
            params![name, collection.id],
            |row| row.get(0),
        )?;
        if duplicate > 0 {
            anyhow::bail!("collection name already exists");
        }
        conn.execute(
            "INSERT INTO collections (id, name, description, skill_ids_json, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET
               name=excluded.name,
               description=excluded.description,
               skill_ids_json=excluded.skill_ids_json,
               updated_at=excluded.updated_at",
            params![
                collection.id,
                name,
                collection.description,
                serde_json::to_string(&collection.skill_ids)?,
                collection.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn delete_skill_collection(&self, collection_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM collections WHERE id=?1", params![collection_id])?;
        Ok(())
    }

    pub fn add_skills_to_collections(
        &self,
        skill_ids: &[String],
        collection_ids: &[String],
    ) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut collections = Vec::new();
        for collection_id in collection_ids {
            let json = tx.query_row(
                "SELECT skill_ids_json FROM collections WHERE id=?1",
                params![collection_id],
                |row| row.get::<_, String>(0),
            )?;
            collections.push((collection_id, serde_json::from_str::<Vec<String>>(&json)?));
        }
        let now = chrono::Utc::now().to_rfc3339();
        for (collection_id, mut existing) in collections {
            let mut seen: HashSet<String> = existing.iter().cloned().collect();
            for skill_id in skill_ids {
                if seen.insert(skill_id.clone()) {
                    existing.push(skill_id.clone());
                }
            }
            tx.execute(
                "UPDATE collections SET skill_ids_json=?1, updated_at=?2 WHERE id=?3",
                params![serde_json::to_string(&existing)?, now, collection_id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn reorder_collection_skills(
        &self,
        collection_id: &str,
        ordered_skill_ids: &[String],
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let current_json: String = conn.query_row(
            "SELECT skill_ids_json FROM collections WHERE id=?1",
            params![collection_id],
            |row| row.get(0),
        )?;
        let current: Vec<String> = serde_json::from_str(&current_json)?;
        let current_set: HashSet<&str> = current.iter().map(String::as_str).collect();
        let ordered_set: HashSet<&str> = ordered_skill_ids.iter().map(String::as_str).collect();
        if current_set != ordered_set || current.len() != ordered_skill_ids.len() {
            anyhow::bail!("reordered skills must contain exactly the current collection members");
        }
        conn.execute(
            "UPDATE collections SET skill_ids_json=?1, updated_at=?2 WHERE id=?3",
            params![
                serde_json::to_string(ordered_skill_ids)?,
                chrono::Utc::now().to_rfc3339(),
                collection_id,
            ],
        )?;
        Ok(())
    }

    pub fn replace_verified_skill_source_origins(
        &self,
        items: &[SkillSourceOriginRecord],
    ) -> Result<usize> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        {
            let mut statement = tx.prepare(
                "INSERT INTO skill_source_origins
                   (skill_id, repo_url, repo_path, detection_method, confidence, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(skill_id) DO UPDATE SET
                   repo_url=excluded.repo_url,
                   repo_path=excluded.repo_path,
                   detection_method=excluded.detection_method,
                   confidence=excluded.confidence,
                   updated_at=excluded.updated_at",
            )?;
            for item in items {
                if item.confidence != "verified" {
                    anyhow::bail!("only verified source origins may be persisted");
                }
                statement.execute(params![
                    item.skill_id,
                    item.repo_url,
                    item.repo_path,
                    item.detection_method,
                    item.confidence,
                    item.updated_at,
                ])?;
            }
        }
        tx.commit()?;
        Ok(items.len())
    }

    pub fn save_invocation_draft(&self, draft: &InvocationDraftRecord) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO invocation_drafts
               (id, project_path, ordered_items_json, ordered_skill_ids_json, invoke_names_json,
                task_text, message, missing_collection_ids_json, missing_skill_ids_json,
                empty_collection_ids_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                draft.id,
                draft.project_path,
                serde_json::to_string(&draft.ordered_items)?,
                serde_json::to_string(&draft.ordered_skill_ids)?,
                serde_json::to_string(&draft.invoke_names)?,
                draft.task_text,
                draft.message,
                serde_json::to_string(&draft.missing_collection_ids)?,
                serde_json::to_string(&draft.missing_skill_ids)?,
                serde_json::to_string(&draft.empty_collection_ids)?,
                draft.created_at,
            ],
        )?;
        Ok(())
    }

    pub fn latest_invocation_draft(
        &self,
        project_path: &str,
    ) -> Result<Option<InvocationDraftRecord>> {
        use rusqlite::OptionalExtension;
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT id, project_path, ordered_items_json, ordered_skill_ids_json,
                    invoke_names_json, task_text, message, missing_collection_ids_json,
                    missing_skill_ids_json, empty_collection_ids_json, created_at
             FROM invocation_drafts WHERE project_path=?1 ORDER BY created_at DESC LIMIT 1",
            params![project_path],
            |row| {
                let ordered_items: String = row.get(2)?;
                let skill_ids: String = row.get(3)?;
                let invoke_names: String = row.get(4)?;
                let missing_collections: String = row.get(7)?;
                let missing: String = row.get(8)?;
                let empty_collections: String = row.get(9)?;
                Ok(InvocationDraftRecord {
                    id: row.get(0)?,
                    project_path: row.get(1)?,
                    ordered_items: serde_json::from_str(&ordered_items).unwrap_or_default(),
                    ordered_skill_ids: serde_json::from_str(&skill_ids).unwrap_or_default(),
                    invoke_names: serde_json::from_str(&invoke_names).unwrap_or_default(),
                    task_text: row.get(5)?,
                    message: row.get(6)?,
                    missing_collection_ids: serde_json::from_str(&missing_collections)
                        .unwrap_or_default(),
                    missing_skill_ids: serde_json::from_str(&missing).unwrap_or_default(),
                    empty_collection_ids: serde_json::from_str(&empty_collections)
                        .unwrap_or_default(),
                    created_at: row.get(10)?,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }
}

#[cfg(test)]
mod localization_tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn localization_quality_version_round_trips_and_preserves_manual_edits() {
        let tmp = tempdir().unwrap();
        let store = SkillStore::new(&tmp.path().join("test.db")).unwrap();
        let generated = SaveSkillLocalization {
            skill_id: "skill-1".into(),
            zh_name: "模型名称".into(),
            zh_summary: "模型简介".into(),
            use_cases: vec![],
            status: "generated".into(),
            source_hash: Some("generated-hash".into()),
            quality_version: 2,
        };
        store.save_skill_localizations(&[generated]).unwrap();
        let saved = store.get_skill_localizations().unwrap();
        assert_eq!(saved[0].quality_version, 2);

        let edited = SaveSkillLocalization {
            skill_id: "skill-1".into(),
            zh_name: "人工名称".into(),
            zh_summary: "人工简介".into(),
            use_cases: vec!["人工场景".into()],
            status: "edited".into(),
            source_hash: Some("edited-hash".into()),
            quality_version: 1,
        };
        store.save_skill_localizations(&[edited]).unwrap();
        let newer_generated = SaveSkillLocalization {
            skill_id: "skill-1".into(),
            zh_name: "新模型名称".into(),
            zh_summary: "新模型简介".into(),
            use_cases: vec![],
            status: "generated".into(),
            source_hash: Some("newer-generated-hash".into()),
            quality_version: 2,
        };
        store.save_skill_localizations(&[newer_generated]).unwrap();

        let saved = store.get_skill_localizations().unwrap();
        assert_eq!(saved[0].status, "edited");
        assert_eq!(saved[0].zh_name, "人工名称");
        assert_eq!(saved[0].quality_version, 1);
    }

    #[test]
    fn generated_localization_does_not_downgrade_edited_status() {
        let tmp = tempdir().unwrap();
        let store = SkillStore::new(&tmp.path().join("test.db")).unwrap();
        let edited = SaveSkillLocalization {
            skill_id: "skill-1".into(),
            zh_name: "人工名称".into(),
            zh_summary: "人工简介".into(),
            use_cases: vec!["人工场景".into()],
            status: "edited".into(),
            source_hash: Some("old".into()),
            quality_version: 1,
        };
        store.save_skill_localizations(&[edited]).unwrap();
        let generated = SaveSkillLocalization {
            skill_id: "skill-1".into(),
            zh_name: "模型名称".into(),
            zh_summary: "模型简介".into(),
            use_cases: vec![],
            status: "generated".into(),
            source_hash: Some("new".into()),
            quality_version: 2,
        };
        store.save_skill_localizations(&[generated]).unwrap();

        let saved = store.get_skill_localizations().unwrap();
        assert_eq!(saved[0].status, "edited");
        assert_eq!(saved[0].zh_name, "人工名称");
        assert_eq!(saved[0].zh_summary, "人工简介");
    }
}

#[cfg(test)]
mod source_origin_tests {
    use super::*;
    use tempfile::tempdir;

    fn sample_skill(id: &str, central_path: &str) -> SkillRecord {
        SkillRecord {
            id: id.into(),
            name: id.into(),
            description: None,
            source_type: "import".into(),
            source_ref: Some(central_path.into()),
            source_ref_resolved: None,
            source_subpath: None,
            source_branch: None,
            source_revision: None,
            remote_revision: None,
            central_path: central_path.into(),
            content_hash: Some("hash".into()),
            enabled: true,
            created_at: 0,
            updated_at: 0,
            status: "ok".into(),
            update_status: "local_only".into(),
            last_checked_at: None,
            last_check_error: None,
        }
    }

    #[test]
    fn verified_source_origins_round_trip_without_changing_install_source() {
        let temp = tempdir().unwrap();
        let store = SkillStore::new(&temp.path().join("test.db")).unwrap();
        let central = temp.path().join("skill-one").to_string_lossy().to_string();
        store.insert_skill(&sample_skill("skill-one", &central)).unwrap();
        let origin = SkillSourceOriginRecord {
            skill_id: "skill-one".into(),
            repo_url: "https://github.com/anthropics/skills".into(),
            repo_path: Some("skills/skill-one".into()),
            detection_method: "content_hash".into(),
            confidence: "verified".into(),
            updated_at: "2026-08-09T00:00:00Z".into(),
        };

        assert_eq!(
            store
                .replace_verified_skill_source_origins(&[origin.clone()])
                .unwrap(),
            1
        );
        assert_eq!(store.get_skill_source_origins().unwrap(), vec![origin]);
        let skill = store.get_skill_by_id("skill-one").unwrap().unwrap();
        assert_eq!(skill.source_ref.as_deref(), Some(central.as_str()));
        assert_eq!(skill.source_ref_resolved, None);
    }

    #[test]
    fn suggested_source_origins_are_rejected() {
        let temp = tempdir().unwrap();
        let store = SkillStore::new(&temp.path().join("test.db")).unwrap();
        let item = SkillSourceOriginRecord {
            skill_id: "skill-one".into(),
            repo_url: "https://github.com/a/b".into(),
            repo_path: None,
            detection_method: "name".into(),
            confidence: "suggested".into(),
            updated_at: "2026-08-09T00:00:00Z".into(),
        };
        assert!(store
            .replace_verified_skill_source_origins(&[item])
            .is_err());
    }
}

#[cfg(test)]
mod skill_collection_tests {
    use super::*;
    use crate::core::skill_collection::InvocationSelectionItem;
    use tempfile::tempdir;

    #[test]
    fn collections_are_independent_ordered_and_case_insensitively_unique() {
        let temp = tempdir().unwrap();
        let store = SkillStore::new(&temp.path().join("test.db")).unwrap();
        let scenario = ScenarioRecord {
            id: "existing-scenario".into(),
            name: "现有预设".into(),
            description: None,
            icon: None,
            sort_order: 0,
            created_at: 0,
            updated_at: 0,
        };
        store.insert_scenario(&scenario).unwrap();

        let collection = SkillCollectionRecord {
            id: "design".into(),
            name: "网页设计".into(),
            description: Some("设计类技能".into()),
            skill_ids: vec!["skill-b".into(), "skill-a".into()],
            updated_at: "2026-08-09T00:00:00Z".into(),
        };
        store.save_skill_collection(&collection).unwrap();

        assert_eq!(store.list_skill_collections().unwrap(), vec![collection]);
        assert!(store
            .save_skill_collection(&SkillCollectionRecord {
                id: "duplicate".into(),
                name: "网页设计".to_uppercase(),
                description: None,
                skill_ids: vec![],
                updated_at: "2026-08-09T00:00:01Z".into(),
            })
            .is_err());
        assert_eq!(store.get_all_scenarios().unwrap().len(), 1);
        assert_eq!(store.get_all_scenarios().unwrap()[0].id, scenario.id);

        store.delete_skill_collection("design").unwrap();
        assert!(store.list_skill_collections().unwrap().is_empty());
        assert_eq!(store.get_all_scenarios().unwrap().len(), 1);
        assert_eq!(store.get_all_scenarios().unwrap()[0].id, scenario.id);
    }

    #[test]
    fn adds_skills_to_multiple_collections_without_duplicates_and_reorders_one_collection() {
        let temp = tempdir().unwrap();
        let store = SkillStore::new(&temp.path().join("test.db")).unwrap();
        for (id, name) in [("one", "一"), ("two", "二")] {
            store
                .save_skill_collection(&SkillCollectionRecord {
                    id: id.into(),
                    name: name.into(),
                    description: None,
                    skill_ids: vec!["existing".into()],
                    updated_at: "2026-08-09T00:00:00Z".into(),
                })
                .unwrap();
        }

        store
            .add_skills_to_collections(
                &["existing".into(), "new".into()],
                &["one".into(), "two".into()],
            )
            .unwrap();
        store
            .reorder_collection_skills("one", &["new".into(), "existing".into()])
            .unwrap();

        let collections = store.list_skill_collections().unwrap();
        assert_eq!(collections[0].id, "one");
        assert_eq!(collections[0].skill_ids, vec!["new", "existing"]);
        assert_eq!(collections[1].id, "two");
        assert_eq!(collections[1].skill_ids, vec!["existing", "new"]);
    }

    #[test]
    fn invocation_draft_round_trips_original_collection_selection_and_expansion_errors() {
        let temp = tempdir().unwrap();
        let store = SkillStore::new(&temp.path().join("test.db")).unwrap();
        let draft = InvocationDraftRecord {
            id: "draft-one".into(),
            project_path: "C:/project".into(),
            ordered_items: vec![
                InvocationSelectionItem::Collection { id: "design".into() },
                InvocationSelectionItem::Skill { id: "standalone".into() },
            ],
            ordered_skill_ids: vec!["a".into(), "b".into()],
            invoke_names: vec!["a".into(), "b".into()],
            task_text: "任务".into(),
            message: "".into(),
            missing_collection_ids: vec!["deleted".into()],
            missing_skill_ids: vec!["missing".into()],
            empty_collection_ids: vec!["empty".into()],
            created_at: "2026-08-09T00:00:00Z".into(),
        };

        store.save_invocation_draft(&draft).unwrap();
        let saved = store
            .latest_invocation_draft("C:/project")
            .unwrap()
            .unwrap();

        assert_eq!(saved.ordered_items, draft.ordered_items);
        assert_eq!(saved.ordered_skill_ids, draft.ordered_skill_ids);
        assert_eq!(saved.missing_collection_ids, vec!["deleted"]);
        assert_eq!(saved.missing_skill_ids, vec!["missing"]);
        assert_eq!(saved.empty_collection_ids, vec!["empty"]);
    }
}

#[cfg(test)]
mod audit_log_tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn log_audit_appends_and_lists_newest_first() {
        let tmp = tempdir().unwrap();
        let store = SkillStore::new(&tmp.path().join("test.db")).unwrap();

        store.log_audit(AuditDraft::new("install").skill("id1", "first").ok());
        store.log_audit(AuditDraft::new("install").skill("id2", "second").ok());
        store.log_audit(
            AuditDraft::new("remove")
                .skill("id1", "first")
                .fail("missing"),
        );

        let entries = store.list_audit(None).unwrap();
        assert_eq!(entries.len(), 3);
        // Newest first
        assert_eq!(entries[0].action, "remove");
        assert!(!entries[0].success);
        assert_eq!(entries[0].detail.as_deref(), Some("missing"));
        assert_eq!(entries[2].action, "install");
        assert_eq!(entries[2].skill_name.as_deref(), Some("first"));
    }

    #[test]
    fn log_audit_respects_limit() {
        let tmp = tempdir().unwrap();
        let store = SkillStore::new(&tmp.path().join("test.db")).unwrap();
        for i in 0..5 {
            store.log_audit(AuditDraft::new("sync").detail(format!("{i}")).ok());
        }
        let entries = store.list_audit(Some(2)).unwrap();
        assert_eq!(entries.len(), 2);
        // Newest first — latest detail is "4".
        assert_eq!(entries[0].detail.as_deref(), Some("4"));
    }
}

#[cfg(test)]
mod scenario_membership_tests {
    use super::*;
    use crate::core::sync_metadata::ScenarioSkillMetaFile;
    use std::collections::BTreeMap;
    use tempfile::tempdir;

    fn sample_skill(id: &str) -> SkillRecord {
        SkillRecord {
            id: id.to_string(),
            name: id.to_string(),
            description: None,
            source_type: "import".to_string(),
            source_ref: None,
            source_ref_resolved: None,
            source_subpath: None,
            source_branch: None,
            source_revision: None,
            remote_revision: None,
            central_path: format!("/tmp/{id}"),
            content_hash: None,
            enabled: true,
            created_at: 1,
            updated_at: 1,
            status: "ok".to_string(),
            update_status: "local_only".to_string(),
            last_checked_at: None,
            last_check_error: None,
        }
    }

    fn membership(scenario_id: &str, skill_id: &str) -> ScenarioSkillMetaFile {
        let mut tools = BTreeMap::new();
        tools.insert("ToolA".to_string(), true);
        ScenarioSkillMetaFile {
            schema_version: 1,
            scenario_id: scenario_id.to_string(),
            skill_id: skill_id.to_string(),
            sort_order: 0,
            tools,
        }
    }

    #[test]
    fn skips_memberships_referencing_missing_skill_or_scenario() {
        let tmp = tempdir().unwrap();
        let store = SkillStore::new(&tmp.path().join("test.db")).unwrap();

        store.insert_scenario(&ScenarioRecord {
            id: "s1".to_string(),
            name: "S1".to_string(),
            description: None,
            icon: None,
            sort_order: 0,
            created_at: 1,
            updated_at: 1,
        })
        .unwrap();
        store.upsert_skill(&sample_skill("k1")).unwrap();

        let memberships = vec![
            membership("s1", "k1"),       // valid
            membership("s1", "ghost"),    // skill missing
            membership("ghost-s", "k1"),  // scenario missing
        ];

        // Must not panic with a FOREIGN KEY constraint failure.
        store
            .replace_scenario_memberships_from_metadata(&memberships)
            .unwrap();

        assert_eq!(store.get_skill_ids_for_scenario("s1").unwrap(), vec!["k1"]);
        assert_eq!(
            store.get_enabled_tools_for_scenario_skill("s1", "k1").unwrap(),
            vec!["ToolA"]
        );
        assert!(store
            .get_enabled_tools_for_scenario_skill("ghost-s", "k1")
            .unwrap()
            .is_empty());
    }
}

fn map_skill_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SkillRecord> {
    Ok(SkillRecord {
        id: row.get(0)?,
        name: row.get(1)?,
        description: row.get(2)?,
        source_type: row.get(3)?,
        source_ref: row.get(4)?,
        source_ref_resolved: row.get(5)?,
        source_subpath: row.get(6)?,
        source_branch: row.get(7)?,
        source_revision: row.get(8)?,
        remote_revision: row.get(9)?,
        central_path: row.get(10)?,
        content_hash: row.get(11)?,
        enabled: row.get::<_, i32>(12)? != 0,
        created_at: row.get(13)?,
        updated_at: row.get(14)?,
        status: row.get(15)?,
        update_status: row.get(16)?,
        last_checked_at: row.get(17)?,
        last_check_error: row.get(18)?,
    })
}

#[cfg(test)]
mod tag_tests {
    use super::*;
    use tempfile::tempdir;

    fn skill(id: &str) -> SkillRecord {
        SkillRecord {
            id: id.to_string(),
            name: id.to_string(),
            description: None,
            source_type: "import".to_string(),
            source_ref: None,
            source_ref_resolved: None,
            source_subpath: None,
            source_branch: None,
            source_revision: None,
            remote_revision: None,
            central_path: format!("/tmp/{id}"),
            content_hash: None,
            enabled: true,
            created_at: 1,
            updated_at: 1,
            status: "ok".to_string(),
            update_status: "local_only".to_string(),
            last_checked_at: None,
            last_check_error: None,
        }
    }

    #[test]
    fn rename_tag_updates_all_and_merges_into_existing() {
        let tmp = tempdir().unwrap();
        let store = SkillStore::new(&tmp.path().join("test.db")).unwrap();
        store.insert_skill(&skill("a")).unwrap();
        store.insert_skill(&skill("b")).unwrap();
        store.set_tags_for_skill("a", &["old".into()]).unwrap();
        // b already carries the target name, so the rename must merge, not dup.
        store
            .set_tags_for_skill("b", &["old".into(), "new".into()])
            .unwrap();

        let mut affected = store.rename_tag("old", "new").unwrap();
        affected.sort();
        assert_eq!(affected, vec!["a".to_string(), "b".to_string()]);

        assert_eq!(store.get_all_tags().unwrap(), vec!["new".to_string()]);
        let map = store.get_tags_map().unwrap();
        assert_eq!(map.get("a").unwrap(), &vec!["new".to_string()]);
        assert_eq!(map.get("b").unwrap(), &vec!["new".to_string()]);
    }

    #[test]
    fn rename_tag_to_itself_is_noop_not_delete() {
        let tmp = tempdir().unwrap();
        let store = SkillStore::new(&tmp.path().join("test.db")).unwrap();
        store.insert_skill(&skill("a")).unwrap();
        store.set_tags_for_skill("a", &["keep".into()]).unwrap();

        let affected = store.rename_tag("keep", "keep").unwrap();
        assert_eq!(affected, vec!["a".to_string()]);
        // The tag must survive a self-rename, not be wiped.
        assert_eq!(store.get_all_tags().unwrap(), vec!["keep".to_string()]);
    }

    #[test]
    fn delete_tag_removes_from_all_skills() {
        let tmp = tempdir().unwrap();
        let store = SkillStore::new(&tmp.path().join("test.db")).unwrap();
        store.insert_skill(&skill("a")).unwrap();
        store.insert_skill(&skill("b")).unwrap();
        store
            .set_tags_for_skill("a", &["keep".into(), "drop".into()])
            .unwrap();
        store.set_tags_for_skill("b", &["drop".into()]).unwrap();

        let mut affected = store.delete_tag("drop").unwrap();
        affected.sort();
        assert_eq!(affected, vec!["a".to_string(), "b".to_string()]);
        assert_eq!(store.get_all_tags().unwrap(), vec!["keep".to_string()]);
        let map = store.get_tags_map().unwrap();
        assert_eq!(map.get("a").unwrap(), &vec!["keep".to_string()]);
        assert!(map.get("b").is_none());
    }
}
