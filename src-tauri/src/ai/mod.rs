pub mod auto_tags;
pub mod best_shots;
pub mod clip_tokenizer;
pub mod commands;
pub mod cutout;
pub mod duplicates;
pub mod embedding_cache;
pub mod faces;
pub mod job_manager;
pub mod model_manager;
pub mod ocr;
pub mod semantic_search;
pub mod similarity;
pub mod smart_crop;

use serde::{Deserialize, Serialize};

pub const AI_JOB_UPDATE_EVENT: &str = "ai-job-update";

/// Releases all idle in-memory AI ONNX sessions, cached tokenizer, and cached static
/// text prompt embeddings, and bumps the AI cache generation so in-flight workers will
/// not repopulate cleared caches upon completion.
pub fn trim_idle_ai_caches() {
    similarity::bump_ai_cache_generation();
    similarity::clear_cached_vision_encoder();
    semantic_search::clear_cached_text_encoder();
    faces::clear_cached_face_detector();
    cutout::clear_cached_cutout_engine();
    clip_tokenizer::clear_cached_tokenizer();
    auto_tags::clear_cached_auto_tag_prompts();
    best_shots::clear_cached_aesthetic_prompts();
}

#[cfg(test)]
pub(crate) fn ai_cache_test_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(())).lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AiJobKind {
    DownloadModel,
    FindSimilar,
    SemanticSearch,
    ExtractText,
    FindDuplicates,
    AutoTag,
    RankBestShots,
    DetectFaces,
    SuggestSmartCrops,
    RemoveBackground,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AiJobStatus {
    Queued,
    Running,
    Completed,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SimilarityMatch {
    pub path: String,
    pub score: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateClusterMember {
    pub path: String,
    pub sharpness_score: f32,
    pub similarity_to_best: f32,
    pub is_best: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateCluster {
    pub cluster_id: usize,
    pub best_path: String,
    pub members: Vec<DuplicateClusterMember>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AutoTagScore {
    pub label: String,
    pub score: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImageAutoTags {
    pub path: String,
    pub tags: Vec<AutoTagScore>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BestShotScore {
    pub path: String,
    pub overall_score: f32,
    pub aesthetic_score: f32,
    pub sharpness_score: f32,
    pub rank: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DetectedFace {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub confidence: f32,
    pub sharpness_score: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImageFaceAnalysis {
    pub path: String,
    pub face_count: usize,
    pub faces: Vec<DetectedFace>,
    pub best_face_sharpness: f32,
    pub overall_sharpness: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SmartCropSuggestion {
    pub preset: String,
    pub label: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub strategy: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiJobSnapshot {
    pub job_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub revision: u64,
    pub kind: AiJobKind,
    pub status: AiJobStatus,
    pub phase: String,
    pub completed: usize,
    pub total: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub results: Option<Vec<SimilarityMatch>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extracted_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duplicate_clusters: Option<Vec<DuplicateCluster>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_tags: Option<Vec<ImageAutoTags>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub best_shot_scores: Option<Vec<BestShotScore>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub face_analyses: Option<Vec<ImageFaceAnalysis>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub smart_crop_suggestions: Option<Vec<SmartCropSuggestion>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cutout_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiJobStartResponse {
    pub job_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiStatus {
    pub ready: bool,
    pub semantic_search_ready: bool,
    pub face_detection_ready: bool,
    pub cutout_ready: bool,
    pub model_installed: bool,
    pub text_model_installed: bool,
    pub tokenizer_installed: bool,
    pub face_model_installed: bool,
    pub cutout_model_installed: bool,
    pub runtime_installed: bool,
    pub model_id: String,
    pub model_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_path: Option<String>,
    pub model_size_bytes: u64,
    pub runtime_size_bytes: u64,
    pub expected_download_bytes: u64,
    pub embedding_cache_size_bytes: u64,
    pub embedding_cache_entries: usize,
    pub total_disk_usage_bytes: u64,
    pub execution_provider: String,
    pub platform_supported: bool,
}
