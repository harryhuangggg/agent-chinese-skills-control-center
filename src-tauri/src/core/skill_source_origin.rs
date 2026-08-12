use anyhow::{bail, Result};
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalSkillFingerprint {
    pub skill_id: String,
    pub skill_name: String,
    pub content_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteSkillFingerprint {
    pub repo_url: String,
    pub repo_path: String,
    pub skill_name: String,
    pub content_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OriginMatch {
    pub skill_id: String,
    pub repo_url: String,
    pub repo_path: String,
    pub detection_method: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OriginMatchReport {
    pub matches: Vec<OriginMatch>,
    pub ambiguous_skill_ids: Vec<String>,
    pub unmatched_skill_ids: Vec<String>,
}

pub fn match_unique_origins(
    local: &[LocalSkillFingerprint],
    remote: &[RemoteSkillFingerprint],
) -> OriginMatchReport {
    let mut by_hash: HashMap<&str, Vec<&RemoteSkillFingerprint>> = HashMap::new();
    let mut by_name: HashMap<String, Vec<&RemoteSkillFingerprint>> = HashMap::new();
    for candidate in remote {
        by_hash
            .entry(candidate.content_hash.as_str())
            .or_default()
            .push(candidate);
        by_name
            .entry(candidate.skill_name.trim().to_ascii_lowercase())
            .or_default()
            .push(candidate);
    }

    let mut report = OriginMatchReport::default();
    for skill in local {
        match by_hash.get(skill.content_hash.as_str()).map(Vec::as_slice) {
            Some([candidate]) => report.matches.push(OriginMatch {
                skill_id: skill.skill_id.clone(),
                repo_url: candidate.repo_url.clone(),
                repo_path: candidate.repo_path.clone(),
                detection_method: "content_hash".to_string(),
            }),
            Some(_) => report.ambiguous_skill_ids.push(skill.skill_id.clone()),
            None => match by_name
                .get(&skill.skill_name.trim().to_ascii_lowercase())
                .map(Vec::as_slice)
            {
                Some([candidate]) => report.matches.push(OriginMatch {
                    skill_id: skill.skill_id.clone(),
                    repo_url: candidate.repo_url.clone(),
                    repo_path: candidate.repo_path.clone(),
                    detection_method: "unique_name".to_string(),
                }),
                Some(_) => report.ambiguous_skill_ids.push(skill.skill_id.clone()),
                None => report.unmatched_skill_ids.push(skill.skill_id.clone()),
            },
        }
    }
    report.matches.sort_by(|a, b| a.skill_id.cmp(&b.skill_id));
    report.ambiguous_skill_ids.sort();
    report.unmatched_skill_ids.sort();
    report
}

pub fn canonical_repository_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if !trimmed.to_ascii_lowercase().starts_with("https://") || trimmed.contains('@') {
        bail!("Repository URL must be a credential-free HTTPS URL");
    }

    let without_query = trimmed
        .split(['?', '#'])
        .next()
        .unwrap_or(trimmed)
        .trim_end_matches('/');
    let authority_and_path = &without_query["https://".len()..];
    let mut parts = authority_and_path.split('/');
    let host = parts.next().unwrap_or_default().to_ascii_lowercase();
    let owner = parts.next().unwrap_or_default();
    let repository = parts
        .next()
        .unwrap_or_default()
        .trim_end_matches(".git");

    if host.is_empty() || owner.is_empty() || repository.is_empty() {
        bail!("Repository URL must include host, owner and repository");
    }
    Ok(format!("https://{host}/{owner}/{repository}"))
}

pub fn repository_key(raw: &str) -> Option<String> {
    canonical_repository_url(raw)
        .ok()
        .map(|url| url.to_ascii_lowercase())
}

pub fn repository_display_name(raw: &str) -> Option<String> {
    canonical_repository_url(raw).ok().and_then(|url| {
        let mut parts = url.trim_start_matches("https://").split('/');
        parts.next()?;
        Some(parts.collect::<Vec<_>>().join("/"))
    })
}

#[cfg(test)]
mod tests {
    use super::{
        canonical_repository_url, match_unique_origins, repository_display_name, repository_key,
        LocalSkillFingerprint, RemoteSkillFingerprint,
    };

    #[test]
    fn canonicalizes_github_repository_variants() {
        assert_eq!(
            canonical_repository_url("https://GitHub.com/anthropics/skills.git/").unwrap(),
            "https://github.com/anthropics/skills"
        );
        assert_eq!(
            canonical_repository_url(
                "https://github.com/anthropics/skills/tree/main/skills/pdf?tab=readme#usage"
            )
            .unwrap(),
            "https://github.com/anthropics/skills"
        );
    }

    #[test]
    fn rejects_unsafe_repository_urls() {
        assert!(canonical_repository_url("file:///C:/skills").is_err());
        assert!(canonical_repository_url("https://token@github.com/a/b").is_err());
        assert!(canonical_repository_url("https://github.com/owner").is_err());
    }

    #[test]
    fn derives_stable_key_and_display_name() {
        assert_eq!(
            repository_key("https://GitHub.com/Anthropics/Skills.git"),
            Some("https://github.com/anthropics/skills".to_string())
        );
        assert_eq!(
            repository_display_name("https://github.com/anthropics/skills/tree/main"),
            Some("anthropics/skills".to_string())
        );
    }

    #[test]
    fn only_accepts_unique_content_hash_matches() {
        let local = vec![
            LocalSkillFingerprint {
                skill_id: "skill-unique".into(),
                skill_name: "unique".into(),
                content_hash: "unique".into(),
            },
            LocalSkillFingerprint {
                skill_id: "skill-ambiguous".into(),
                skill_name: "ambiguous".into(),
                content_hash: "same".into(),
            },
            LocalSkillFingerprint {
                skill_id: "skill-missing".into(),
                skill_name: "missing".into(),
                content_hash: "none".into(),
            },
        ];
        let remote = vec![
            RemoteSkillFingerprint {
                repo_url: "https://github.com/a/one".into(),
                repo_path: "skills/unique".into(),
                skill_name: "unique".into(),
                content_hash: "unique".into(),
            },
            RemoteSkillFingerprint {
                repo_url: "https://github.com/a/one".into(),
                repo_path: "skills/x".into(),
                skill_name: "x".into(),
                content_hash: "same".into(),
            },
            RemoteSkillFingerprint {
                repo_url: "https://github.com/b/two".into(),
                repo_path: "skills/y".into(),
                skill_name: "y".into(),
                content_hash: "same".into(),
            },
        ];

        let report = match_unique_origins(&local, &remote);
        assert_eq!(report.matches.len(), 1);
        assert_eq!(report.matches[0].skill_id, "skill-unique");
        assert_eq!(report.ambiguous_skill_ids, vec!["skill-ambiguous"]);
        assert_eq!(report.unmatched_skill_ids, vec!["skill-missing"]);
    }

    #[test]
    fn falls_back_to_unique_skill_name_when_repository_content_changed() {
        let local = vec![LocalSkillFingerprint {
            skill_id: "local-algorithmic-art".into(),
            skill_name: "Algorithmic-Art".into(),
            content_hash: "old-content".into(),
        }];
        let remote = vec![RemoteSkillFingerprint {
            repo_url: "https://github.com/anthropics/skills".into(),
            repo_path: "skills/algorithmic-art".into(),
            skill_name: "algorithmic-art".into(),
            content_hash: "new-content".into(),
        }];

        let report = match_unique_origins(&local, &remote);

        assert_eq!(report.matches.len(), 1);
        assert_eq!(report.matches[0].skill_id, "local-algorithmic-art");
        assert_eq!(report.matches[0].detection_method, "unique_name");
        assert!(report.unmatched_skill_ids.is_empty());
    }

    #[test]
    fn duplicate_skill_names_across_candidate_repositories_stay_ambiguous() {
        let local = vec![LocalSkillFingerprint {
            skill_id: "local-demo".into(),
            skill_name: "demo".into(),
            content_hash: "old-content".into(),
        }];
        let remote = vec![
            RemoteSkillFingerprint {
                repo_url: "https://github.com/a/one".into(),
                repo_path: "skills/demo".into(),
                skill_name: "demo".into(),
                content_hash: "new-a".into(),
            },
            RemoteSkillFingerprint {
                repo_url: "https://github.com/b/two".into(),
                repo_path: "skills/demo".into(),
                skill_name: "DEMO".into(),
                content_hash: "new-b".into(),
            },
        ];

        let report = match_unique_origins(&local, &remote);

        assert!(report.matches.is_empty());
        assert_eq!(report.ambiguous_skill_ids, vec!["local-demo"]);
    }
}
