declare module "*localization.mjs" {
  export const LOCALIZATION_QUALITY_VERSION: 2;
  export const MAX_SKILL_EXCERPT_CHARS: 1200;
  export const MAX_LOCALIZATION_BATCH: 5;
  export const MAX_LOCALIZATION_PROMPT_CHARS: 16000;
  export const INSUFFICIENT_INFORMATION_SUMMARY: "原始说明不足，暂无法判断具体用途";
  export type LocalizationState = "missing" | "edited" | "stale" | "needs_optimization" | "generated";

  export interface LocalizationRecord {
    zh_name: string;
    zh_summary: string;
    use_cases: string[];
    status: "generated" | "edited" | "stale";
    source_hash: string | null;
    quality_version: number;
  }

  export interface LocalizationSourceItem {
    skill_id: string;
    name: string;
    description: string | null;
    instructions_excerpt: string;
    source_hash: string | null;
    localization: LocalizationRecord | null;
  }

  export interface LocalizationPromptItem {
    skill_id: string;
    name: string;
    description: string | null;
    instructions_excerpt: string;
    source_hash: string | null;
  }

  export function extractSkillExcerpt(markdown: string | null | undefined, limit?: number): string;
  export function isLowQualityLocalization(localization: LocalizationRecord | null | undefined): boolean;
  export function getLocalizationState(entry: {
    source_hash: string | null;
    localization: LocalizationRecord | null;
  }): LocalizationState;
  export function selectLocalizationCandidates(
    entries: LocalizationSourceItem[] | null | undefined,
    limit?: number,
  ): LocalizationSourceItem[];
  export function buildLocalizationPrompt(
    items: LocalizationPromptItem[] | null | undefined,
    requestId?: string | null,
  ): string;
}
