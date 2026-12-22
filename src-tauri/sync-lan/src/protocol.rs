use serde::{Deserialize, Serialize};
use vega_sync_store::{ApplyBatchResult, AssetInput, AssetRecord, ChangePage, SnapshotPage, SyncChange};

pub const PROTOCOL_VERSION: u32 = 2;
pub const MAX_BODY_BYTES: usize = 512 * 1024;
pub const MAX_BATCH_BYTES: usize = 256 * 1024;
pub const DEFAULT_TRANSFER_CHUNK_BYTES: usize = 1024 * 1024;
pub const MAX_TRANSFER_CHUNK_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_CHUNK_BODY_BYTES: usize = MAX_TRANSFER_CHUNK_BYTES + 12 + 16;
pub const PAIR_INVITE_TTL_MS: i64 = 120_000;
pub const MAX_PAIR_FAILURES_PER_MINUTE: usize = 5;
pub const ALLOWED_CATEGORIES: [&str; 5] = [
    "history",
    "watchlist",
    "assets",
    "feed",
    "providers",
];

pub fn is_valid_category(category: &str) -> bool {
    ALLOWED_CATEGORIES.contains(&category)
}

pub fn normalize_categories(categories: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for cat in categories {
        let trimmed = cat.trim();
        if is_valid_category(trimmed) && !out.iter().any(|existing: &String| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedEnvelope {
    pub iv: String,
    pub ciphertext: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub protocol_version: u32,
    pub device_id: String,
    pub display_name: String,
    pub server_time_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequestBody {
    pub invite_id: String,
    pub phone_device_id: String,
    pub phone_name: String,
    pub phone_nonce: String,
    pub pair_proof: String,
    #[serde(default)]
    pub requested_categories: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairRequestResponse {
    pub request_id: String,
    pub status: String,
    pub confirmation_code: String,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairStatusRequest {
    pub invite_id: String,
    pub request_id: String,
    pub phone_device_id: String,
    pub phone_nonce: String,
    pub pair_proof: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairStatusResponse {
    pub status: String,
    pub desktop_device_id: String,
    pub desktop_name: String,
    pub key_fingerprint: Option<String>,
    pub allowed_categories: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairingInviteView {
    pub invite_id: String,
    #[serde(default)]
    pub invite_secret: String,
    pub desktop_device_id: String,
    pub desktop_name: String,
    pub desktop_fingerprint: String,
    #[serde(default)]
    pub tls_fingerprint: String,
    pub endpoints: Vec<String>,
    pub expires_at_ms: i64,
    pub qr_uri: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingPairingView {
    pub request_id: String,
    pub invite_id: String,
    pub phone_device_id: String,
    pub phone_name: String,
    pub confirmation_code: String,
    pub requested_categories: Vec<String>,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHelloRequest {
    pub protocol_version: u32,
    pub peer_device_id: String,
    pub client_nonce: String,
    pub envelope: EncryptedEnvelope,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClientHelloPayload {
    pub protocol_version: u32,
    pub peer_device_id: String,
    #[serde(default)]
    pub categories: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServerHelloPayload {
    pub protocol_version: u32,
    pub session_id: String,
    pub server_nonce: String,
    pub db_generation: String,
    pub categories: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub device_allowed_categories: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_body_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_batch_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capabilities: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHelloResponse {
    pub protocol_version: u32,
    pub server_nonce: String,
    pub envelope: EncryptedEnvelope,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcEnvelopeRequest {
    pub session_id: String,
    pub seq: u64,
    pub envelope: EncryptedEnvelope,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcEnvelopeResponse {
    pub session_id: String,
    pub seq: u64,
    pub envelope: EncryptedEnvelope,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ByteRange {
    pub start_byte: u64,
    pub end_byte: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFileOffer {
    pub media_key: String,
    pub asset_id: String,
    pub title: String,
    pub show_name: Option<String>,
    pub episode_name: Option<String>,
    pub season_title: Option<String>,
    pub media_type: String,
    pub is_subtitle: bool,
    pub subtitle_parent_key: Option<String>,
    pub suggested_file_name: Option<String>,
    pub digest_sha256: Option<String>,
    pub total_bytes: u64,
    pub variant: Option<String>,
    #[serde(default)]
    pub completed_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadChunkRequest {
    pub media_key: String,
    pub expected_digest_sha256: String,
    pub offset: u64,
    pub length: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UploadChunkAck {
    pub transfer_id: String,
    pub offset: u64,
    pub length: u32,
    pub verified_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceivedFileEvent {
    pub media_key: String,
    pub asset: AssetRecord,
    pub file_path: String,
    pub display_file_name: String,
    pub total_bytes: u64,
    pub digest_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum RpcRequest {
    #[serde(rename_all = "camelCase")]
    GetCategoryState { category: String },
    #[serde(rename_all = "camelCase")]
    SnapshotPage {
        category: String,
        #[serde(default)]
        after_key: Option<String>,
        #[serde(default)]
        limit: Option<u32>,
        #[serde(default)]
        max_bytes: Option<usize>,
    },
    #[serde(rename_all = "camelCase")]
    PullChanges {
        category: String,
        after_seq: i64,
        #[serde(default)]
        limit: Option<u32>,
        #[serde(default)]
        max_bytes: Option<usize>,
    },
    #[serde(rename_all = "camelCase")]
    PushChanges {
        category: String,
        changes: Vec<SyncChange>,
        #[serde(default)]
        next_cursor: Option<i64>,
        #[serde(default)]
        prev_cursor: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    AckChanges { category: String, acked_seq: i64 },
    #[serde(rename_all = "camelCase")]
    CloseSession,
    #[serde(rename_all = "camelCase")]
    BeginSnapshotPush { category: String, generation: String },
    #[serde(rename_all = "camelCase")]
    PushSnapshotPage {
        category: String,
        generation: String,
        changes: Vec<SyncChange>,
    },
    #[serde(rename_all = "camelCase")]
    CommitSnapshotPush {
        category: String,
        generation: String,
        watermark_seq: i64,
    },
    #[serde(rename_all = "camelCase")]
    ListAvailableFiles,
    #[serde(rename_all = "camelCase")]
    ListAvailableFilesPage {
        #[serde(default)]
        after_key: Option<String>,
        #[serde(default)]
        limit: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    PrepareDownload { media_key: String },
    #[serde(rename_all = "camelCase")]
    InitUpload {
        asset: AssetInput,
        digest_sha256: String,
        total_bytes: u64,
        suggested_file_name: String,
        #[serde(default)]
        transfer_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    FinalizeUpload { transfer_id: String },
    #[serde(rename_all = "camelCase")]
    CancelUpload { transfer_id: String },
}

impl RpcRequest {
    pub fn category(&self) -> &str {
        match self {
            RpcRequest::GetCategoryState { category }
            | RpcRequest::SnapshotPage { category, .. }
            | RpcRequest::PullChanges { category, .. }
            | RpcRequest::PushChanges { category, .. }
            | RpcRequest::AckChanges { category, .. }
            | RpcRequest::BeginSnapshotPush { category, .. }
            | RpcRequest::PushSnapshotPage { category, .. }
            | RpcRequest::CommitSnapshotPush { category, .. } => category,
            RpcRequest::CloseSession => "",
            RpcRequest::ListAvailableFiles
            | RpcRequest::ListAvailableFilesPage { .. }
            | RpcRequest::PrepareDownload { .. }
            | RpcRequest::InitUpload { .. }
            | RpcRequest::FinalizeUpload { .. }
            | RpcRequest::CancelUpload { .. } => "assets",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum RpcResponse {
    #[serde(rename_all = "camelCase")]
    CategoryState {
        category: String,
        db_generation: String,
        latest_seq: i64,
    },
    #[serde(rename_all = "camelCase")]
    SnapshotPage { page: SnapshotPage },
    #[serde(rename_all = "camelCase")]
    Changes { page: ChangePage },
    #[serde(rename_all = "camelCase")]
    PushResult { result: ApplyBatchResult },
    #[serde(rename_all = "camelCase")]
    Acked { category: String, acked_seq: i64 },
    #[serde(rename_all = "camelCase")]
    SessionClosed,
    #[serde(rename_all = "camelCase")]
    SnapshotPushStarted { generation: String },
    #[serde(rename_all = "camelCase")]
    SnapshotPageStaged { staged: usize },
    #[serde(rename_all = "camelCase")]
    SnapshotPushCommitted { result: ApplyBatchResult },
    #[serde(rename_all = "camelCase")]
    AvailableFiles {
        files: Vec<RemoteFileOffer>,
        max_chunk_bytes: u32,
        recommended_chunk_bytes: u32,
        #[serde(default)]
        has_more: bool,
        #[serde(default)]
        next_cursor: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    DownloadPrepared {
        offer: RemoteFileOffer,
        related_subtitles: Vec<RemoteFileOffer>,
        #[serde(default)]
        missing_subtitles: Vec<String>,
        max_chunk_bytes: u32,
        recommended_chunk_bytes: u32,
    },
    #[serde(rename_all = "camelCase")]
    UploadSession {
        transfer_id: String,
        status: String,
        already_present: bool,
        verified_ranges: Vec<ByteRange>,
        verified_bytes: u64,
        max_chunk_bytes: u32,
    },
    #[serde(rename_all = "camelCase")]
    UploadFinalized {
        transfer_id: String,
        media_key: String,
        digest_sha256: String,
        total_bytes: u64,
        display_file_name: String,
    },
    #[serde(rename_all = "camelCase")]
    UploadCancelled { transfer_id: String },
    #[serde(rename_all = "camelCase")]
    UploadChunkAck(UploadChunkAck),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ErrorResponse {
    pub code: String,
    pub error: String,
}
