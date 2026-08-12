use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SkillCollectionRecord {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub skill_ids: Vec<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum InvocationSelectionItem {
    Collection { id: String },
    Skill { id: String },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct InvocationExpansion {
    pub ordered_skill_ids: Vec<String>,
    pub missing_collection_ids: Vec<String>,
    pub missing_skill_ids: Vec<String>,
    pub empty_collection_ids: Vec<String>,
}

pub fn expand_invocation_selection(
    items: &[InvocationSelectionItem],
    collections: &[SkillCollectionRecord],
    valid_skill_ids: &HashSet<String>,
) -> InvocationExpansion {
    let collections_by_id: HashMap<&str, &SkillCollectionRecord> = collections
        .iter()
        .map(|collection| (collection.id.as_str(), collection))
        .collect();
    let mut expansion = InvocationExpansion::default();
    let mut seen_skills = HashSet::new();
    let mut seen_missing_skills = HashSet::new();
    let mut seen_missing_collections = HashSet::new();
    let mut seen_empty_collections = HashSet::new();

    let mut push_skill = |skill_id: &str, expansion: &mut InvocationExpansion| {
        if !valid_skill_ids.contains(skill_id) {
            if seen_missing_skills.insert(skill_id.to_string()) {
                expansion.missing_skill_ids.push(skill_id.to_string());
            }
        } else if seen_skills.insert(skill_id.to_string()) {
            expansion.ordered_skill_ids.push(skill_id.to_string());
        }
    };

    for item in items {
        match item {
            InvocationSelectionItem::Skill { id } => push_skill(id, &mut expansion),
            InvocationSelectionItem::Collection { id } => match collections_by_id.get(id.as_str()) {
                None => {
                    if seen_missing_collections.insert(id.clone()) {
                        expansion.missing_collection_ids.push(id.clone());
                    }
                }
                Some(collection) if collection.skill_ids.is_empty() => {
                    if seen_empty_collections.insert(id.clone()) {
                        expansion.empty_collection_ids.push(id.clone());
                    }
                }
                Some(collection) => {
                    for skill_id in &collection.skill_ids {
                        push_skill(skill_id, &mut expansion);
                    }
                }
            },
        }
    }
    expansion
}
