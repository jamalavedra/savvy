use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use uuid::Uuid;

pub type EntityId = Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClientWorkspace {
    pub id: EntityId,
    pub name: String,
    pub folder_path: PathBuf,
    pub index_status: IndexStatus,
    /// Why the last scan failed, in words for the user.
    #[serde(default)]
    pub index_problem: Option<String>,
    pub document_count: usize,
    pub last_indexed_at: Option<DateTime<Utc>>,
    pub active_brief_id: Option<EntityId>,
    /// Files in the folder the user has switched off. Stored as folder-relative
    /// paths so the choice survives re-indexing and content changes.
    #[serde(default)]
    pub excluded_paths: Vec<PathBuf>,
    #[serde(default)]
    pub connected_sources: Vec<ConnectedSource>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedSource {
    pub provider: String,
    pub kind: String,
    pub account_id: String,
    pub record_id: String,
    pub title: String,
    pub url: String,
    pub modified_at: Option<String>,
    pub relative_path: PathBuf,
    pub content_hash: Option<String>,
    pub refreshed_at: Option<DateTime<Utc>>,
}

/// One file in a client folder as the Prepare tab lists it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClientDocument {
    pub relative_path: PathBuf,
    /// `None` when Savvy cannot read this file type.
    pub kind: Option<DocumentKind>,
    pub included: bool,
}

impl ClientWorkspace {
    pub fn new(name: impl Into<String>, folder_path: PathBuf) -> Self {
        Self {
            id: Uuid::new_v4(),
            name: name.into(),
            folder_path,
            index_status: IndexStatus::Pending,
            index_problem: None,
            document_count: 0,
            last_indexed_at: None,
            active_brief_id: None,
            excluded_paths: Vec::new(),
            connected_sources: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum IndexStatus {
    Pending,
    Indexing,
    Ready,
    Stale,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceDocument {
    pub id: EntityId,
    pub client_id: EntityId,
    pub relative_path: PathBuf,
    pub kind: DocumentKind,
    pub content_hash: String,
    pub byte_size: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum DocumentKind {
    Pdf,
    Docx,
    Pptx,
    Xlsx,
    Csv,
    Markdown,
    Text,
    Epub,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceLocator {
    pub label: String,
    pub page: Option<u32>,
    pub slide: Option<u32>,
    pub sheet: Option<String>,
    pub row_start: Option<u32>,
    pub row_end: Option<u32>,
    pub chapter: Option<String>,
    pub heading: Option<String>,
    pub line_start: Option<u32>,
    pub line_end: Option<u32>,
}

impl SourceLocator {
    pub fn document(label: impl Into<String>) -> Self {
        Self {
            label: label.into(),
            page: None,
            slide: None,
            sheet: None,
            row_start: None,
            row_end: None,
            chapter: None,
            heading: None,
            line_start: None,
            line_end: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceReference {
    pub kind: ContextSourceKind,
    pub document_id: EntityId,
    pub chunk_id: EntityId,
    pub relative_path: PathBuf,
    pub locator: SourceLocator,
    pub excerpt: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ContextSourceKind {
    Guideline,
    Client,
    Brief,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IndexedSourceChunk {
    pub scope_id: EntityId,
    pub source: SourceReference,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OutlineSection {
    pub id: EntityId,
    pub title: String,
    pub objective: String,
    pub talking_points: Vec<String>,
    pub keywords: Vec<String>,
    pub order: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GroundedFact {
    pub statement: String,
    pub sources: Vec<SourceReference>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Concession {
    pub item: String,
    pub condition: String,
    pub requires_approval: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum BriefStatus {
    Draft,
    Approved,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NegotiationBrief {
    pub id: EntityId,
    #[serde(default)]
    pub client_id: Option<EntityId>,
    pub version: u32,
    pub status: BriefStatus,
    pub title: String,
    pub objective: String,
    pub response_language: String,
    pub our_position: String,
    pub client_position: String,
    pub priorities: Vec<String>,
    pub agenda: Vec<OutlineSection>,
    pub desired_outcomes: Vec<String>,
    pub questions_to_ask: Vec<String>,
    pub facts_to_use: Vec<GroundedFact>,
    pub concessions: Vec<Concession>,
    pub red_lines: Vec<String>,
    pub prohibited_claims: Vec<String>,
    pub unauthorized_commitments: Vec<String>,
    pub risks: Vec<String>,
    pub custom_instructions: String,
    #[serde(default)]
    pub document_path: Option<PathBuf>,
    #[serde(default)]
    pub document_content: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceReadiness {
    pub index_status: IndexStatus,
    /// Why the scan failed, in words for the user.
    pub index_problem: Option<String>,
    pub document_count: usize,
    pub checked_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreparationSnapshot {
    pub client: Option<ClientWorkspace>,
    pub brief: Option<NegotiationBrief>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SpeakerChannel {
    SelfSpeaker,
    Other,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptTurn {
    pub id: EntityId,
    pub session_id: EntityId,
    pub channel: SpeakerChannel,
    pub text: String,
    pub language: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub is_final: bool,
    pub confidence: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum LanguagePolicy {
    Fixed { language: String },
    Auto { preferred: String },
}

impl LanguagePolicy {
    pub fn response_language(&self) -> &str {
        match self {
            Self::Fixed { language } => language,
            // Follows the conversation. `preferred` is only there for the stored shape.
            Self::Auto { .. } => "multi",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BriefSnapshot {
    pub brief_id: EntityId,
    pub version: u32,
    pub content_hash: String,
    pub markdown: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ContextPack {
    pub hash: String,
    pub language_policy: LanguagePolicy,
    pub hard_constraints: Vec<String>,
    pub guideline_sources: Vec<SourceReference>,
    pub client_sources: Vec<SourceReference>,
    pub brief: Option<BriefSnapshot>,
    pub client_id: Option<EntityId>,
    pub source_revision: String,
    #[serde(default)]
    pub excluded_paths: Vec<PathBuf>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum LedgerKind {
    Decision,
    Objection,
    Question,
    Commitment,
    Constraint,
    Concession,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LedgerItem {
    pub kind: LedgerKind,
    pub text: String,
    pub source_turn_ids: Vec<EntityId>,
}

impl LedgerItem {
    pub fn is_bounded(&self) -> bool {
        self.text.len() <= 2048
            && self.text.chars().count() <= 512
            && !self.source_turn_ids.is_empty()
            && self.source_turn_ids.len() <= 32
            && self
                .source_turn_ids
                .iter()
                .enumerate()
                .all(|(i, id)| !self.source_turn_ids[..i].contains(id))
    }

    // Worst-case JSON escaping plus UUIDs, keys and the longest kind name.
    pub fn json_size_bound(&self) -> usize {
        self.text
            .len()
            .saturating_mul(6)
            .saturating_add(self.source_turn_ids.len().saturating_mul(40))
            .saturating_add(128)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MeetingLedger {
    pub items: Vec<LedgerItem>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Trigger {
    Question,
    Objection,
    Commitment,
    Decision,
    Risk,
    Opportunity,
    Manual,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Grounding {
    Dossier,
    Brief,
    Mixed,
    Inference,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RecommendationLifecycle {
    Local,
    Completed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Recommendation {
    pub id: EntityId,
    pub session_id: EntityId,
    pub outline_section_id: Option<EntityId>,
    pub trigger: Trigger,
    pub say: String,
    pub avoid: Option<String>,
    pub rationale: String,
    pub grounding: Grounding,
    pub grounding_score: f32,
    pub language: String,
    pub sources: Vec<SourceReference>,
    pub source_turn_ids: Vec<EntityId>,
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    pub generation_id: u64,
    pub transcript_revision: u64,
    pub context_pack_hash: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub lifecycle: RecommendationLifecycle,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MeetingState {
    Preparing,
    Recording,
    Paused,
    Completed,
    Interrupted,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MeetingSession {
    pub id: EntityId,
    #[serde(default)]
    pub client_id: Option<EntityId>,
    #[serde(default)]
    pub brief_id: Option<EntityId>,
    pub state: MeetingState,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub audio_path: Option<PathBuf>,
    pub context_pack_hash: String,
    pub source_index_revision: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderHealth {
    pub provider: String,
    pub available: bool,
    pub credential_present: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppStatus {
    pub version: String,
    pub platform: String,
    /// Why the listening shortcut does not work, in words for the user.
    pub shortcut_problem: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DashboardSnapshot {
    pub clients: Vec<ClientWorkspace>,
    pub active_brief: Option<NegotiationBrief>,
    pub active_session: Option<MeetingSession>,
    pub latest_recommendation: Option<Recommendation>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptUpdate {
    pub turn: TranscriptTurn,
    pub recommendation: Option<Recommendation>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum MeetingEvent {
    Transcript {
        session_id: EntityId,
        sequence: u64,
        turn: TranscriptTurn,
        interim: bool,
    },
    RecommendationStarted {
        session_id: EntityId,
        sequence: u64,
        generation_id: u64,
        transcript_revision: u64,
        trigger: Trigger,
        local: Option<Recommendation>,
    },
    RecommendationThinking {
        session_id: EntityId,
        sequence: u64,
        generation_id: u64,
        transcript_revision: u64,
    },
    RecommendationCompleted {
        session_id: EntityId,
        sequence: u64,
        generation_id: u64,
        transcript_revision: u64,
        recommendation: Recommendation,
    },
    RecommendationSkipped {
        session_id: EntityId,
        sequence: u64,
        generation_id: u64,
        transcript_revision: u64,
    },
    RecommendationFailed {
        session_id: EntityId,
        sequence: u64,
        generation_id: u64,
        transcript_revision: u64,
        message: String,
    },
    RecommendationCancelled {
        session_id: EntityId,
        sequence: u64,
        generation_id: u64,
        transcript_revision: u64,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn meeting_events_carry_the_field_names_the_window_reads() {
        let session_id = Uuid::new_v4();
        let sequence = 3;
        let generation_id = 2;
        let transcript_revision = 7;
        let turn = TranscriptTurn {
            id: Uuid::new_v4(),
            session_id,
            channel: SpeakerChannel::Other,
            text: "We need a discount".into(),
            language: "en".into(),
            start_ms: 0,
            end_ms: 1000,
            is_final: true,
            confidence: 0.5,
        };
        let recommendation = Recommendation {
            id: Uuid::new_v4(),
            session_id,
            outline_section_id: None,
            trigger: Trigger::Opportunity,
            say: "Ask what the discount buys.".into(),
            avoid: None,
            rationale: String::new(),
            grounding: Grounding::Inference,
            grounding_score: 0.5,
            language: "English".into(),
            sources: vec![],
            source_turn_ids: vec![turn.id],
            created_at: DateTime::UNIX_EPOCH,
            expires_at: DateTime::UNIX_EPOCH,
            generation_id,
            transcript_revision,
            context_pack_hash: "pack".into(),
            provider: None,
            model: None,
            lifecycle: RecommendationLifecycle::Completed,
        };
        let generation = |kind: &str| {
            json!({
                "type": kind,
                "sessionId": session_id,
                "sequence": 3,
                "generationId": 2,
                "transcriptRevision": 7,
            })
        };
        let mut started = generation("recommendationStarted");
        started["trigger"] = json!("opportunity");
        started["local"] = json!(recommendation);
        let mut completed = generation("recommendationCompleted");
        completed["recommendation"] = json!(recommendation);
        let mut failed = generation("recommendationFailed");
        failed["message"] = json!("The model did not answer.");

        // src/types.ts declares these names by hand, and the window drops an event without them.
        for (event, expected) in [
            (
                MeetingEvent::Transcript {
                    session_id,
                    sequence,
                    turn: turn.clone(),
                    interim: true,
                },
                json!({
                    "type": "transcript",
                    "sessionId": session_id,
                    "sequence": 3,
                    "turn": turn,
                    "interim": true,
                }),
            ),
            (
                MeetingEvent::RecommendationStarted {
                    session_id,
                    sequence,
                    generation_id,
                    transcript_revision,
                    trigger: Trigger::Opportunity,
                    local: Some(recommendation.clone()),
                },
                started,
            ),
            (
                MeetingEvent::RecommendationThinking {
                    session_id,
                    sequence,
                    generation_id,
                    transcript_revision,
                },
                generation("recommendationThinking"),
            ),
            (
                MeetingEvent::RecommendationCompleted {
                    session_id,
                    sequence,
                    generation_id,
                    transcript_revision,
                    recommendation,
                },
                completed,
            ),
            (
                MeetingEvent::RecommendationSkipped {
                    session_id,
                    sequence,
                    generation_id,
                    transcript_revision,
                },
                generation("recommendationSkipped"),
            ),
            (
                MeetingEvent::RecommendationFailed {
                    session_id,
                    sequence,
                    generation_id,
                    transcript_revision,
                    message: "The model did not answer.".into(),
                },
                failed,
            ),
            (
                MeetingEvent::RecommendationCancelled {
                    session_id,
                    sequence,
                    generation_id,
                    transcript_revision,
                },
                generation("recommendationCancelled"),
            ),
        ] {
            assert_eq!(json!(event), expected);
        }
    }
}
