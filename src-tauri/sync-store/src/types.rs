use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StoreMeta {
    pub schema_version: u32,
    pub installation_id: String,
    pub db_generation: String,
    pub hlc_physical_ms: i64,
    pub hlc_logical: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PageResult<T> {
    pub items: Vec<T>,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryCursor {
    pub last_played_ms: i64,
    pub entry_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPageOptions {
    pub after: Option<HistoryCursor>,
    pub limit: Option<u32>,
    #[serde(default)]
    pub include_hidden: bool,
    #[serde(default)]
    pub include_progress_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryInput {
    pub entry_key: String,
    pub title_key: String,
    pub playable_key: String,
    pub provider: String,
    pub link: String,
    pub title: String,
    #[serde(default)]
    pub poster: Option<String>,
    #[serde(default)]
    pub background: Option<String>,
    #[serde(default)]
    pub episode_title: Option<String>,
    #[serde(default)]
    pub season_title: Option<String>,
    #[serde(default)]
    pub episode_json: Option<String>,
    #[serde(default)]
    pub media_type: Option<String>,
    #[serde(default)]
    pub is_series: bool,
    #[serde(default)]
    pub playback_rate: Option<f64>,
    pub last_played_ms: i64,
    #[serde(default = "default_true")]
    pub visible: bool,
    #[serde(default)]
    pub progress_only: bool,
    #[serde(default)]
    pub version_hlc: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryRecord {
    pub entry_key: String,
    pub title_key: String,
    pub playable_key: String,
    pub provider: String,
    pub link: String,
    pub title: String,
    pub poster: Option<String>,
    pub background: Option<String>,
    pub episode_title: Option<String>,
    pub season_title: Option<String>,
    pub episode_json: Option<String>,
    pub media_type: Option<String>,
    pub is_series: bool,
    pub playback_rate: Option<f64>,
    pub last_played_ms: i64,
    pub visible: bool,
    pub progress_only: bool,
    pub version_hlc: String,
    pub position_ms: Option<i64>,
    pub duration_ms: Option<i64>,
    pub completed: Option<bool>,
}

pub type ContinueWatchingRecord = HistoryRecord;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProgressInput {
    pub playable_key: String,
    pub title_key: String,
    #[serde(default)]
    pub provider: Option<String>,
    pub position_ms: i64,
    #[serde(default)]
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub session_started_hlc: Option<String>,
    pub last_played_ms: i64,
    #[serde(default)]
    pub version_hlc: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProgressRecord {
    pub playable_key: String,
    pub title_key: String,
    pub provider: Option<String>,
    pub position_ms: i64,
    pub duration_ms: Option<i64>,
    pub completed: bool,
    pub session_id: Option<String>,
    pub session_started_hlc: Option<String>,
    pub last_played_ms: i64,
    pub version_hlc: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WatchlistCursor {
    pub updated_at_ms: i64,
    pub link: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WatchlistInput {
    pub link: String,
    pub title: String,
    #[serde(default)]
    pub poster: String,
    pub provider: String,
    #[serde(default)]
    pub external_item_json: Option<String>,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub version_hlc: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WatchlistRecord {
    pub link: String,
    pub title: String,
    pub poster: String,
    pub provider: String,
    pub external_item_json: Option<String>,
    pub updated_at_ms: i64,
    pub version_hlc: String,
    pub collection_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CollectionInput {
    pub id: String,
    pub name: String,
    pub icon: String,
    #[serde(default)]
    pub color: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub version_hlc: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CollectionRecord {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub color: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub version_hlc: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MembershipInput {
    pub watchlist_link: String,
    pub collection_id: String,
    #[serde(default)]
    pub version_hlc: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MembershipRecord {
    pub watchlist_link: String,
    pub collection_id: String,
    pub version_hlc: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssetInput {
    pub media_key: String,
    pub asset_id: String,
    pub title: String,
    #[serde(default)]
    pub show_name: Option<String>,
    #[serde(default)]
    pub episode_name: Option<String>,
    #[serde(default)]
    pub season_title: Option<String>,
    pub media_type: String,
    #[serde(default)]
    pub is_subtitle: bool,
    #[serde(default)]
    pub imdb_id: Option<String>,
    #[serde(default)]
    pub poster: Option<String>,
    #[serde(default)]
    pub background: Option<String>,
    #[serde(default)]
    pub synopsis: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub info_url: Option<String>,
    #[serde(default)]
    pub source_link: Option<String>,
    #[serde(default)]
    pub suggested_file_name: Option<String>,
    #[serde(default)]
    pub digest_sha256: Option<String>,
    #[serde(default)]
    pub total_bytes: i64,
    #[serde(default)]
    pub variant: Option<String>,
    #[serde(default)]
    pub subtitle_parent_key: Option<String>,
    #[serde(default)]
    pub skip_json: Option<String>,
    pub completed_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub version_hlc: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssetRecord {
    pub media_key: String,
    pub asset_id: String,
    pub title: String,
    pub show_name: Option<String>,
    pub episode_name: Option<String>,
    pub season_title: Option<String>,
    pub media_type: String,
    pub is_subtitle: bool,
    pub imdb_id: Option<String>,
    pub poster: Option<String>,
    pub background: Option<String>,
    pub synopsis: Option<String>,
    pub provider: Option<String>,
    pub info_url: Option<String>,
    pub source_link: Option<String>,
    pub suggested_file_name: Option<String>,
    pub digest_sha256: Option<String>,
    pub total_bytes: i64,
    pub variant: Option<String>,
    pub subtitle_parent_key: Option<String>,
    pub skip_json: Option<String>,
    pub completed_at_ms: i64,
    pub updated_at_ms: i64,
    pub version_hlc: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileInput {
    pub media_key: String,
    pub local_uri: String,
    #[serde(default)]
    pub display_file_name: Option<String>,
    #[serde(default = "default_available")]
    pub availability: String,
    #[serde(default)]
    pub suppressed_auto_download: bool,
    #[serde(default)]
    pub verified_at_ms: Option<i64>,
    pub updated_at_ms: i64,
}

fn default_available() -> String {
    "available".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileRecord {
    pub media_key: String,
    pub local_uri: String,
    pub display_file_name: Option<String>,
    pub availability: String,
    pub suppressed_auto_download: bool,
    pub verified_at_ms: Option<i64>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssetWithLocalFile {
    pub asset: AssetRecord,
    pub local_file: Option<LocalFileRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeletionInput {
    pub entity_kind: String,
    pub entity_key: String,
    pub deleted_at_ms: i64,
    pub version_hlc: String,
    #[serde(default)]
    pub extra_json: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClearMarkerInput {
    pub scope: String,
    pub cleared_at_ms: i64,
    pub version_hlc: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncChange {
    #[serde(default)]
    pub seq: Option<i64>,
    pub op_id: String,
    pub category: String,
    pub entity_kind: String,
    pub entity_key: String,
    pub op_type: String,
    pub version_hlc: String,
    pub payload_json: String,
    #[serde(default)]
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChangePage {
    pub changes: Vec<SyncChange>,
    pub next_cursor: i64,
    pub has_more: bool,
    #[serde(default)]
    pub baseline_required: bool,
    #[serde(default)]
    pub latest_seq: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotPage {
    pub category: String,
    pub db_generation: String,
    pub watermark_seq: i64,
    pub items: Vec<SyncChange>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RejectedOp {
    pub op_id: String,
    pub reason: String,
    #[serde(default)]
    pub retryable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RejectedOpRecord {
    pub peer_device_id: String,
    pub category: String,
    pub op_id: String,
    pub entity_kind: String,
    pub entity_key: String,
    pub reason: String,
    pub retryable: bool,
    pub rejected_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DirtyCategoryRevision {
    pub category: String,
    pub view_revision: i64,
    pub hydrated_revision: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalLocatorInput {
    pub portable_key: String,
    pub kind: String,
    #[serde(default)]
    pub provider: String,
    pub local_value: String,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalLocatorRecord {
    pub portable_key: String,
    pub kind: String,
    pub provider: String,
    pub local_value: String,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TitleInput {
    pub title_key: String,
    #[serde(default)]
    pub media_type: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub link: Option<String>,
    #[serde(default)]
    pub external_ids_json: Option<String>,
    pub display_title: String,
    #[serde(default)]
    pub poster: Option<String>,
    #[serde(default)]
    pub background: Option<String>,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub version_hlc: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TitleAliasInput {
    pub alias_key: String,
    pub title_key: String,
    #[serde(default)]
    pub provider: Option<String>,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EpisodeInput {
    pub episode_key: String,
    pub title_key: String,
    #[serde(default)]
    pub season_number: Option<i32>,
    #[serde(default)]
    pub episode_number: Option<i32>,
    #[serde(default)]
    pub season_title: Option<String>,
    #[serde(default)]
    pub episode_title: Option<String>,
    #[serde(default)]
    pub provider_episode_id: Option<String>,
    #[serde(default)]
    pub edition: Option<String>,
    #[serde(default)]
    pub version_hlc: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClearMarkerRecord {
    pub scope: String,
    pub cleared_at_ms: i64,
    pub version_hlc: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ApplyBatchResult {
    pub applied: u32,
    pub skipped_duplicate: u32,
    pub skipped_stale: u32,
    pub rejected: Vec<RejectedOp>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryCounts {
    pub history_total: u32,
    pub history_visible: u32,
    pub history_progress_only: u32,
    pub progress: u32,
    pub watchlist: u32,
    pub collections: u32,
    pub memberships: u32,
    pub assets: u32,
    pub local_files: u32,
    pub deletions: u32,
    pub clear_markers: u32,
    pub changes: u32,
    pub unrecognized: u32,
    #[serde(default)]
    pub feed_catalogs: u32,
    #[serde(default)]
    pub provider_sources: u32,
    #[serde(default)]
    pub provider_states: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MigrationStateRecord {
    pub migration_id: String,
    pub source_kind: String,
    pub status: String,
    pub checkpoint_json: String,
    pub inventory_json: Option<String>,
    pub validation_json: Option<String>,
    #[serde(default)]
    pub source_fingerprint: Option<String>,
    #[serde(default)]
    pub schema_version: Option<u32>,
    #[serde(default)]
    pub baseline_json: Option<String>,
    pub updated_at_ms: i64,
    pub completed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UnrecognizedRecordInput {
    pub record_kind: String,
    pub reason: String,
    pub raw_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct MigrationBatchPayload {
    #[serde(default)]
    pub clear_markers: Vec<ClearMarkerInput>,
    #[serde(default)]
    pub deletions: Vec<DeletionInput>,
    #[serde(default)]
    pub titles: Vec<TitleInput>,
    #[serde(default)]
    pub title_aliases: Vec<TitleAliasInput>,
    #[serde(default)]
    pub episodes: Vec<EpisodeInput>,
    #[serde(default)]
    pub collections: Vec<CollectionInput>,
    #[serde(default)]
    pub watchlist: Vec<WatchlistInput>,
    #[serde(default)]
    pub memberships: Vec<MembershipInput>,
    #[serde(default)]
    pub history: Vec<HistoryInput>,
    #[serde(default)]
    pub progress: Vec<ProgressInput>,
    #[serde(default)]
    pub assets: Vec<AssetInput>,
    #[serde(default)]
    pub local_files: Vec<LocalFileInput>,
    #[serde(default)]
    pub local_locators: Vec<LocalLocatorInput>,
    #[serde(default)]
    pub unrecognized: Vec<UnrecognizedRecordInput>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInput {
    pub device_id: String,
    pub display_name: String,
    #[serde(default)]
    pub public_identity: Option<String>,
    pub pairing_state: String,
    #[serde(default)]
    pub allowed_categories: Vec<String>,
    #[serde(default)]
    pub last_contact_ms: Option<i64>,
    #[serde(default)]
    pub last_sync_ms: Option<i64>,
    #[serde(default = "default_asset_share_mode")]
    pub asset_share_mode: String,
    pub created_at_ms: i64,
}

fn default_asset_share_mode() -> String {
    "selected".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRecord {
    pub device_id: String,
    pub display_name: String,
    pub public_identity: Option<String>,
    pub pairing_state: String,
    pub allowed_categories: Vec<String>,
    pub last_contact_ms: Option<i64>,
    #[serde(default)]
    pub last_sync_ms: Option<i64>,
    #[serde(default = "default_asset_share_mode")]
    pub asset_share_mode: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PeerStateRecord {
    pub peer_device_id: String,
    pub category: String,
    pub db_generation: Option<String>,
    pub receive_cursor: i64,
    pub acked_send_cursor: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedCatalogInput {
    pub id: String,
    pub name: String,
    pub service: String,
    pub source_json: String,
    #[serde(default)]
    pub filters_json: Option<String>,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub sort_order: i64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub version_hlc: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedCatalogRecord {
    pub id: String,
    pub name: String,
    pub service: String,
    pub source_json: String,
    pub filters_json: Option<String>,
    pub hidden: bool,
    pub sort_order: i64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub version_hlc: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedSettingsInput {
    #[serde(default)]
    pub show_hero: bool,
    #[serde(default)]
    pub show_search: bool,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub version_hlc: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedSettingsRecord {
    pub scope: String,
    pub show_hero: bool,
    pub show_search: bool,
    pub updated_at_ms: i64,
    pub version_hlc: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSourceInput {
    pub author: String,
    pub url: String,
    #[serde(default)]
    pub manifest_url: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub is_default: bool,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub version_hlc: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSourceRecord {
    pub author: String,
    pub url: String,
    pub manifest_url: Option<String>,
    pub name: Option<String>,
    pub is_default: bool,
    pub updated_at_ms: i64,
    pub version_hlc: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStateInput {
    pub source_author: String,
    pub provider_value: String,
    pub installed: bool,
    #[serde(default)]
    pub disabled: bool,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub version_hlc: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStateRecord {
    pub provider_key: String,
    pub source_author: String,
    pub provider_value: String,
    pub installed: bool,
    pub disabled: bool,
    pub updated_at_ms: i64,
    pub version_hlc: String,
}

fn default_initiation_mode() -> String {
    "manual".to_string()
}

fn default_user_intent() -> String {
    "active".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TransferInput {
    pub transfer_id: String,
    pub peer_device_id: String,
    pub media_key: String,
    #[serde(default)]
    pub digest_sha256: Option<String>,
    pub direction: String,
    #[serde(default)]
    pub destination_uri: Option<String>,
    #[serde(default)]
    pub temp_uri: Option<String>,
    #[serde(default)]
    pub total_bytes: i64,
    #[serde(default)]
    pub verified_bytes: i64,
    pub state: String,
    #[serde(default)]
    pub pause_reason: Option<String>,
    #[serde(default)]
    pub attempts: i32,
    #[serde(default = "default_initiation_mode")]
    pub initiation_mode: String,
    #[serde(default = "default_user_intent")]
    pub user_intent: String,
    #[serde(default)]
    pub source_fingerprint: Option<String>,
    #[serde(default)]
    pub receipt_json: Option<String>,
    #[serde(default)]
    pub download_root: Option<String>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TransferRecord {
    pub transfer_id: String,
    pub peer_device_id: String,
    pub media_key: String,
    pub digest_sha256: Option<String>,
    pub direction: String,
    pub destination_uri: Option<String>,
    pub temp_uri: Option<String>,
    pub total_bytes: i64,
    pub verified_bytes: i64,
    pub state: String,
    pub pause_reason: Option<String>,
    pub attempts: i32,
    #[serde(default = "default_initiation_mode")]
    pub initiation_mode: String,
    #[serde(default = "default_user_intent")]
    pub user_intent: String,
    #[serde(default)]
    pub source_fingerprint: Option<String>,
    #[serde(default)]
    pub receipt_json: Option<String>,
    #[serde(default)]
    pub download_root: Option<String>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedRangeInput {
    pub transfer_id: String,
    pub start_byte: i64,
    pub end_byte: i64,
    #[serde(default)]
    pub chunk_sha256: Option<String>,
    pub verified_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedRangeRecord {
    pub transfer_id: String,
    pub start_byte: i64,
    pub end_byte: i64,
    pub chunk_sha256: Option<String>,
    pub verified_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkUsageInput {
    pub period_key: String,
    pub interface_kind: String,
    pub category: String,
    pub direction: String,
    pub bytes: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkUsageRecord {
    pub period_key: String,
    pub interface_kind: String,
    pub category: String,
    pub direction: String,
    pub bytes: i64,
    pub updated_at_ms: i64,
}
