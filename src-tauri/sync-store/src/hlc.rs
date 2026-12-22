use std::fmt;

pub const MAX_PHYSICAL_MS: i64 = 999_999_999_999_999;
pub const MAX_LOGICAL: u16 = 0xffff;
pub const MAX_CLOCK_DRIFT_MS: i64 = 300_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hlc {
    pub physical_ms: i64,
    pub logical: u16,
    pub device_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HlcState {
    pub physical_ms: i64,
    pub logical: u16,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HlcError {
    InvalidFormat(String),
    ClockSkew { remote_ms: i64, now_ms: i64, max_drift_ms: i64 },
    LogicalOverflow,
}

impl fmt::Display for HlcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            HlcError::InvalidFormat(msg) => write!(f, "invalid_hlc: {msg}"),
            HlcError::ClockSkew {
                remote_ms,
                now_ms,
                max_drift_ms,
            } => write!(
                f,
                "clock_skew: remote_ms={remote_ms} exceeds now_ms={now_ms} + {max_drift_ms}"
            ),
            HlcError::LogicalOverflow => write!(f, "hlc_logical_overflow"),
        }
    }
}

impl std::error::Error for HlcError {}

pub fn sanitize_device_id(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(64));
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
        } else {
            out.push('-');
        }
        if out.len() == 64 {
            break;
        }
    }
    if out.is_empty() {
        "device".to_string()
    } else {
        out
    }
}

pub fn is_valid_device_id(device_id: &str) -> bool {
    !device_id.is_empty()
        && device_id.len() <= 64
        && device_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

pub fn format_hlc(physical_ms: i64, logical: u16, device_id: &str) -> String {
    let clamped = physical_ms.clamp(0, MAX_PHYSICAL_MS);
    let safe_device = sanitize_device_id(device_id);
    format!("{clamped:015}:{logical:04x}:{safe_device}")
}

pub fn parse_hlc(raw: &str) -> Result<Hlc, HlcError> {
    let mut parts = raw.splitn(3, ':');
    let physical_part = parts
        .next()
        .ok_or_else(|| HlcError::InvalidFormat("missing physical part".into()))?;
    let logical_part = parts
        .next()
        .ok_or_else(|| HlcError::InvalidFormat("missing logical part".into()))?;
    let device_part = parts
        .next()
        .ok_or_else(|| HlcError::InvalidFormat("missing device id".into()))?;

    if physical_part.len() != 15 || !physical_part.chars().all(|c| c.is_ascii_digit()) {
        return Err(HlcError::InvalidFormat("physical part must be 15 ASCII digits".into()));
    }
    if logical_part.len() != 4
        || !logical_part
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    {
        return Err(HlcError::InvalidFormat("logical part must be 4 lowercase hex digits".into()));
    }
    if !is_valid_device_id(device_part) {
        return Err(HlcError::InvalidFormat("device id must match [A-Za-z0-9_-]{1,64}".into()));
    }

    let physical_ms = physical_part
        .parse::<i64>()
        .map_err(|_| HlcError::InvalidFormat("physical parse error".into()))?;
    let logical = u16::from_str_radix(logical_part, 16)
        .map_err(|_| HlcError::InvalidFormat("logical parse error".into()))?;

    Ok(Hlc {
        physical_ms,
        logical,
        device_id: device_part.to_string(),
    })
}

pub fn from_legacy_timestamp(updated_at_ms: i64, device_id: &str) -> String {
    format_hlc(updated_at_ms.max(0), 0, device_id)
}

pub fn tick(state: &mut HlcState, now_ms: i64, device_id: &str) -> Result<String, HlcError> {
    let physical = now_ms.clamp(0, MAX_PHYSICAL_MS);
    if physical > state.physical_ms {
        state.physical_ms = physical;
        state.logical = 0;
    } else {
        if state.logical == MAX_LOGICAL {
            return Err(HlcError::LogicalOverflow);
        }
        state.logical += 1;
    }
    Ok(format_hlc(state.physical_ms, state.logical, device_id))
}

pub fn receive(
    state: &mut HlcState,
    remote_raw: &str,
    now_ms: i64,
    max_drift_ms: i64,
) -> Result<Hlc, HlcError> {
    let remote = parse_hlc(remote_raw)?;
    let clamped_now = now_ms.clamp(0, MAX_PHYSICAL_MS);
    let max_allowed = clamped_now.saturating_add(max_drift_ms.max(0));
    if remote.physical_ms > max_allowed {
        return Err(HlcError::ClockSkew {
            remote_ms: remote.physical_ms,
            now_ms: clamped_now,
            max_drift_ms: max_drift_ms.max(0),
        });
    }

    let max_physical = state.physical_ms.max(remote.physical_ms).max(clamped_now);
    if max_physical == state.physical_ms && max_physical == remote.physical_ms {
        let next = state.logical.max(remote.logical);
        if next == MAX_LOGICAL {
            return Err(HlcError::LogicalOverflow);
        }
        state.logical = next + 1;
    } else if max_physical == state.physical_ms {
        if state.logical == MAX_LOGICAL {
            return Err(HlcError::LogicalOverflow);
        }
        state.logical += 1;
    } else if max_physical == remote.physical_ms {
        if remote.logical == MAX_LOGICAL {
            return Err(HlcError::LogicalOverflow);
        }
        state.logical = remote.logical + 1;
    } else {
        state.logical = 0;
    }
    state.physical_ms = max_physical;

    Ok(remote)
}
