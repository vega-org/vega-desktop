use crate::types::SyncChange;
use regex::Regex;
use ring::digest::{digest, SHA256};
use serde_json::Value;
use std::sync::LazyLock;

const FIELDS: &str = "entryKey titleKey playableKey provider link title poster background episodeTitle seasonTitle episodeJson mediaType isSeries playbackRate lastPlayedMs visible progressOnly versionHlc positionMs durationMs completed sessionId sessionStartedHlc deletedAtMs watchlistLink collectionId id name icon color createdAtMs updatedAtMs externalItemJson mediaKey assetId showName episodeName isSubtitle imdbId synopsis infoUrl sourceLink suggestedFileName digestSha256 totalBytes variant subtitleParentKey skipJson completedAtMs showHero showSearch service sourceJson filtersJson hidden sortOrder scope clearedAtMs entityKind entityKey extraJson sourceAuthor providerValue installed";
const NESTED: &str = "id title link sourceLink description image seasonNumber episodeNumber skip start end startTime endTime type kind name poster background imdbId tmdbId mediaType year rating overview releaseDate preset genre genres language country sortBy order service listId query value label page provider category media_type sort_by with_genres contentType timePeriod season seasonYear tabId username target listFilter listSlug collectionId importedListId providerValue providerName providerIcon filter categoryType catalogOnly hero filterConfig customFilters key remoteId altTitle userScore status progress totalEpisodes anilistId malId logo directProvider providerLink providerItemId updatedAt";

pub fn portable(raw: &str) -> String {
    if raw.starts_with('#') && (4..=9).contains(&raw.len()) && raw[1..].bytes().all(|b| b.is_ascii_hexdigit()) {
        return raw.to_owned();
    }
    static ROUTE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)(^|:)(?:/(?:movie|show|ep|episode|src|m|tv|series|watch|anime)/[a-z0-9_.-]+)+$",
        )
        .unwrap()
    });
    static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)[\\/?#]|%[0-9a-f]{2}|(?:file|content|vega-local|data|blob|https?|ph|assets-library):").unwrap()
    });
    if !PRIVATE.is_match(&ROUTE.replace(raw, "$1")) {
        return raw.to_owned();
    }
    let hash = digest(&SHA256, raw.as_bytes());
    let hex: String = hash.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    format!("portable:{hex}")
}

fn is_display_text_field(name: &str) -> bool {
    matches!(
        name,
        "title"
            | "showName"
            | "episodeName"
            | "episodeTitle"
            | "seasonTitle"
            | "synopsis"
            | "name"
            | "label"
            | "description"
            | "overview"
            | "altTitle"
            | "username"
            | "genre"
            | "language"
            | "country"
            | "season"
            | "status"
    )
}

pub fn sanitize_display_text(raw: &str) -> String {
    static EMBEDDED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?i)(?:(?:https?|ftp|file|content|data|blob|ph|assets-library)://\S+|vega-local:\S+|[a-z]:\\[^\s"'<>]+|/(?:storage|data|sdcard|Users|home|var/mobile|private/var)/[^\s"'<>]+)"#,
        )
        .unwrap()
    });
    EMBEDDED
        .replace_all(raw, |caps: &regex::Captures<'_>| {
            let hash = digest(&SHA256, caps[0].as_bytes());
            let short: String = hash.as_ref().iter().take(4).map(|b| format!("{b:02x}")).collect();
            format!("[redacted:{short}]")
        })
        .into_owned()
}

fn clean(value: &mut Value, allowed: &str, depth: usize, field_name: Option<&str>) {
    if depth > 10 {
        *value = Value::Null;
        return;
    }
    match value {
        Value::String(s) => {
            *s = if field_name.is_some_and(is_display_text_field) {
                sanitize_display_text(s)
            } else {
                portable(s)
            };
        }
        Value::Array(items) => {
            for item in items {
                clean(item, NESTED, depth + 1, field_name);
            }
        }
        Value::Object(map) => {
            map.retain(|k, _| allowed.split_ascii_whitespace().any(|field| field == k));
            for (k, v) in map {
                if k.ends_with("Json") && v.is_string() {
                    *v = match serde_json::from_str::<Value>(v.as_str().unwrap()) {
                        Ok(mut parsed) => {
                            clean(&mut parsed, NESTED, depth + 1, None);
                            Value::String(parsed.to_string())
                        }
                        Err(_) => Value::Null,
                    };
                } else {
                    clean(v, NESTED, depth + 1, Some(k.as_str()));
                }
            }
        }
        _ => {}
    }
}

fn portable_provider_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("local") && !trimmed.contains("..") {
        let mut segments = trimmed.split('/');
        let first = segments.next();
        let second = segments.next();
        let third = segments.next();
        let valid_seg = |seg: &str| {
            !seg.is_empty()
                && seg != "."
                && seg != ".."
                && seg
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        };
        if third.is_none()
            && first.is_some_and(valid_seg)
            && second.map_or(true, valid_seg)
        {
            return trimmed.to_owned();
        }
    }
    portable(trimmed)
}

pub fn wire_change(mut change: SyncChange) -> SyncChange {
    if change.entity_kind == "provider_state" {
        let parsed = serde_json::from_str::<Value>(&change.payload_json).unwrap_or(Value::Null);
        let author = parsed.get("sourceAuthor").and_then(|v| v.as_str()).unwrap_or("");
        let value = parsed.get("providerValue").and_then(|v| v.as_str()).unwrap_or("");
        let installed = parsed.get("installed").and_then(|v| v.as_bool()).unwrap_or(false);
        let updated_at_ms = parsed.get("updatedAtMs").and_then(|v| v.as_i64()).unwrap_or(0);
        let safe_author = portable_provider_id(author);
        let safe_value = portable_provider_id(value);
        let safe_hlc = portable(&change.version_hlc);
        change.entity_key = format!("{safe_author}::{safe_value}");
        change.op_id = if change.op_id.starts_with("snap:provider_state:upsert:") {
            format!("snap:provider_state:upsert:{safe_author}::{safe_value}:{safe_hlc}")
        } else {
            portable(&change.op_id)
        };
        change.version_hlc = safe_hlc;
        change.payload_json = serde_json::json!({
            "sourceAuthor": safe_author,
            "providerValue": safe_value,
            "installed": installed,
            "updatedAtMs": updated_at_ms,
        })
        .to_string();
        return change;
    }
    change.entity_key = if change.entity_kind == "membership" {
        serde_json::from_str::<[String; 2]>(&change.entity_key)
            .map(|pair| serde_json::json!(pair.map(|v| portable(&v))).to_string())
            .unwrap_or_else(|_| portable(&change.entity_key))
    } else {
        portable(&change.entity_key)
    };
    change.entity_kind = portable(&change.entity_kind);
    change.op_type = portable(&change.op_type);
    change.op_id = portable(&change.op_id);
    change.version_hlc = portable(&change.version_hlc);
    let mut payload = serde_json::from_str(&change.payload_json).unwrap_or(Value::Null);
    clean(&mut payload, FIELDS, 0, None);
    change.payload_json = payload.to_string();
    change
}
