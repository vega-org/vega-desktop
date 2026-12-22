use std::collections::{HashMap, VecDeque};

use crate::crypto::{
    build_pairing_uri_with_tls, compute_confirmation_code, derive_pair_key, desktop_fingerprint,
    key_fingerprint, random_hex, random_invite_secret, verify_pair_proof,
};
use crate::protocol::{
    normalize_categories, PairRequestBody, PairRequestResponse, PairStatusRequest,
    PairStatusResponse, PairingInviteView, PendingPairingView, MAX_PAIR_FAILURES_PER_MINUTE,
    PAIR_INVITE_TTL_MS,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairingError {
    RateLimited,
    Expired,
    InvalidInvite,
    InvalidProof,
    AlreadyUsed,
    NotFound,
    BadRequest(String),
}

#[derive(Debug, Clone)]
enum PairingStatus {
    Pending,
    ApprovedAwaitingConfirm {
        pair_key: [u8; 32],
        key_fingerprint: String,
        allowed_categories: Vec<String>,
    },
    Approved {
        key_fingerprint: String,
        allowed_categories: Vec<String>,
    },
    Rejected,
}

struct ActiveInvite {
    invite_id: String,
    invite_secret: String,
    desktop_device_id: String,
    expires_at_ms: i64,
    consumed: bool,
}

struct PendingRequest {
    request_id: String,
    invite_id: String,
    invite_secret: String,
    phone_device_id: String,
    phone_name: String,
    phone_nonce: String,
    requested_categories: Vec<String>,
    confirmation_code: String,
    pair_key: [u8; 32],
    expires_at_ms: i64,
    status: PairingStatus,
}

pub struct ApprovedPairing {
    pub phone_device_id: String,
    pub phone_name: String,
    pub key_fingerprint: String,
    pub allowed_categories: Vec<String>,
    pub pair_key: [u8; 32],
}

pub struct PairingManager {
    invites: HashMap<String, ActiveInvite>,
    requests: HashMap<String, PendingRequest>,
    failures: VecDeque<i64>,
}

impl Default for PairingManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PairingManager {
    pub fn new() -> Self {
        Self {
            invites: HashMap::new(),
            requests: HashMap::new(),
            failures: VecDeque::new(),
        }
    }

    fn prune(&mut self, now_ms: i64) {
        let cutoff = now_ms - 60_000;
        while let Some(&ts) = self.failures.front() {
            if ts <= cutoff {
                self.failures.pop_front();
            } else {
                break;
            }
        }
        self.invites.retain(|_, inv| inv.expires_at_ms + 60_000 > now_ms);
        for req in self.requests.values_mut() {
            if req.expires_at_ms <= now_ms {
                req.pair_key.fill(0);
                if let PairingStatus::ApprovedAwaitingConfirm { ref mut pair_key, .. } = req.status {
                    pair_key.fill(0);
                }
            }
        }
        self.requests.retain(|_, req| req.expires_at_ms + 60_000 > now_ms);
    }

    fn check_rate_limit(&mut self, now_ms: i64) -> Result<(), PairingError> {
        self.prune(now_ms);
        if self.failures.len() >= MAX_PAIR_FAILURES_PER_MINUTE {
            return Err(PairingError::RateLimited);
        }
        Ok(())
    }

    fn record_failure(&mut self, now_ms: i64) {
        self.failures.push_back(now_ms);
    }

    pub fn create_invite(
        &mut self,
        desktop_device_id: &str,
        desktop_name: &str,
        endpoints: Vec<String>,
        now_ms: i64,
    ) -> Result<PairingInviteView, String> {
        self.create_invite_with_tls(desktop_device_id, desktop_name, endpoints, None, now_ms)
    }

    pub fn create_invite_with_tls(
        &mut self,
        desktop_device_id: &str,
        desktop_name: &str,
        endpoints: Vec<String>,
        tls_fingerprint: Option<&str>,
        now_ms: i64,
    ) -> Result<PairingInviteView, String> {
        self.prune(now_ms);
        if endpoints.is_empty() {
            return Err("No LAN endpoints available for pairing invite".to_string());
        }
        let invite_id = random_hex(12)?;
        let invite_secret = random_invite_secret()?;
        let fp = desktop_fingerprint(desktop_device_id, &invite_secret);
        let tls_fp = tls_fingerprint.map(|s| s.trim().to_ascii_lowercase()).unwrap_or_default();
        let expires_at_ms = now_ms + PAIR_INVITE_TTL_MS;
        let qr_uri = build_pairing_uri_with_tls(
            &invite_id,
            &invite_secret,
            desktop_device_id,
            &fp,
            desktop_name,
            &endpoints,
            expires_at_ms,
            if tls_fp.is_empty() { None } else { Some(tls_fp.as_str()) },
        );
        self.invites.insert(
            invite_id.clone(),
            ActiveInvite {
                invite_id: invite_id.clone(),
                invite_secret: invite_secret.clone(),
                desktop_device_id: desktop_device_id.to_string(),
                expires_at_ms,
                consumed: false,
            },
        );
        Ok(PairingInviteView {
            invite_id,
            invite_secret,
            desktop_device_id: desktop_device_id.to_string(),
            desktop_name: desktop_name.to_string(),
            desktop_fingerprint: fp,
            tls_fingerprint: tls_fp,
            endpoints,
            expires_at_ms,
            qr_uri,
        })
    }

    pub fn handle_pair_request(
        &mut self,
        body: PairRequestBody,
        now_ms: i64,
    ) -> Result<PairRequestResponse, PairingError> {
        self.check_rate_limit(now_ms)?;

        if body.phone_device_id.trim().is_empty() || body.phone_nonce.trim().is_empty() {
            self.record_failure(now_ms);
            return Err(PairingError::BadRequest(
                "phoneDeviceId and phoneNonce are required".to_string(),
            ));
        }

        let Some(invite) = self.invites.get_mut(&body.invite_id) else {
            self.record_failure(now_ms);
            return Err(PairingError::InvalidInvite);
        };
        if invite.expires_at_ms <= now_ms {
            self.record_failure(now_ms);
            return Err(PairingError::Expired);
        }
        if invite.consumed {
            self.record_failure(now_ms);
            return Err(PairingError::AlreadyUsed);
        }
        if !verify_pair_proof(
            &invite.invite_secret,
            &invite.invite_id,
            &body.phone_device_id,
            &body.phone_nonce,
            &body.pair_proof,
        ) {
            self.record_failure(now_ms);
            return Err(PairingError::InvalidProof);
        }

        let requested_categories = normalize_categories(&body.requested_categories);
        if requested_categories.is_empty() {
            return Err(PairingError::BadRequest(
                "At least one valid sync category is required".to_string(),
            ));
        }

        let pair_key = derive_pair_key(
            &invite.invite_secret,
            &invite.desktop_device_id,
            &body.phone_device_id,
            &invite.invite_id,
            &body.phone_nonce,
        )
        .map_err(PairingError::BadRequest)?;
        let confirmation_code = compute_confirmation_code(
            &pair_key,
            &invite.desktop_device_id,
            &body.phone_device_id,
            &invite.invite_id,
        );
        let request_id = random_hex(12).map_err(PairingError::BadRequest)?;
        let expires_at_ms = invite.expires_at_ms;
        let invite_id = invite.invite_id.clone();
        let invite_secret = invite.invite_secret.clone();
        invite.consumed = true;

        let display_name = if body.phone_name.trim().is_empty() {
            "Vega Mobile".to_string()
        } else {
            body.phone_name.trim().chars().take(80).collect()
        };

        self.requests.insert(
            request_id.clone(),
            PendingRequest {
                request_id: request_id.clone(),
                invite_id,
                invite_secret,
                phone_device_id: body.phone_device_id,
                phone_name: display_name,
                phone_nonce: body.phone_nonce,
                requested_categories,
                confirmation_code: confirmation_code.clone(),
                pair_key,
                expires_at_ms,
                status: PairingStatus::Pending,
            },
        );

        Ok(PairRequestResponse {
            request_id,
            status: "pending".to_string(),
            confirmation_code,
            expires_at_ms,
        })
    }

    pub fn handle_pair_status(
        &mut self,
        body: PairStatusRequest,
        desktop_device_id: &str,
        desktop_name: &str,
        now_ms: i64,
    ) -> Result<PairStatusResponse, PairingError> {
        self.check_rate_limit(now_ms)?;

        let Some(req) = self.requests.get(&body.request_id) else {
            self.record_failure(now_ms);
            return Err(PairingError::NotFound);
        };
        if req.invite_id != body.invite_id
            || req.phone_device_id != body.phone_device_id
            || req.phone_nonce != body.phone_nonce
            || !verify_pair_proof(
                &req.invite_secret,
                &req.invite_id,
                &req.phone_device_id,
                &req.phone_nonce,
                &body.pair_proof,
            )
        {
            self.record_failure(now_ms);
            return Err(PairingError::InvalidProof);
        }

        if matches!(req.status, PairingStatus::Pending | PairingStatus::ApprovedAwaitingConfirm { .. })
            && req.expires_at_ms <= now_ms
        {
            return Ok(PairStatusResponse {
                status: "expired".to_string(),
                desktop_device_id: desktop_device_id.to_string(),
                desktop_name: desktop_name.to_string(),
                key_fingerprint: None,
                allowed_categories: Vec::new(),
            });
        }

        match &req.status {
            PairingStatus::Pending => Ok(PairStatusResponse {
                status: "pending".to_string(),
                desktop_device_id: desktop_device_id.to_string(),
                desktop_name: desktop_name.to_string(),
                key_fingerprint: None,
                allowed_categories: Vec::new(),
            }),
            PairingStatus::Rejected => Ok(PairStatusResponse {
                status: "rejected".to_string(),
                desktop_device_id: desktop_device_id.to_string(),
                desktop_name: desktop_name.to_string(),
                key_fingerprint: None,
                allowed_categories: Vec::new(),
            }),
            PairingStatus::ApprovedAwaitingConfirm {
                key_fingerprint,
                allowed_categories,
                ..
            }
            | PairingStatus::Approved {
                key_fingerprint,
                allowed_categories,
            } => Ok(PairStatusResponse {
                status: "approved".to_string(),
                desktop_device_id: desktop_device_id.to_string(),
                desktop_name: desktop_name.to_string(),
                key_fingerprint: Some(key_fingerprint.clone()),
                allowed_categories: allowed_categories.clone(),
            }),
        }
    }

    pub fn list_pending(&mut self, now_ms: i64) -> Vec<PendingPairingView> {
        self.prune(now_ms);
        let mut out: Vec<PendingPairingView> = self
            .requests
            .values()
            .filter(|req| matches!(req.status, PairingStatus::Pending) && req.expires_at_ms > now_ms)
            .map(|req| PendingPairingView {
                request_id: req.request_id.clone(),
                invite_id: req.invite_id.clone(),
                phone_device_id: req.phone_device_id.clone(),
                phone_name: req.phone_name.clone(),
                confirmation_code: req.confirmation_code.clone(),
                requested_categories: req.requested_categories.clone(),
                expires_at_ms: req.expires_at_ms,
            })
            .collect();
        out.sort_by_key(|v| v.expires_at_ms);
        out
    }

    pub fn approve_request(
        &mut self,
        request_id: &str,
        allowed_categories: Option<Vec<String>>,
        now_ms: i64,
    ) -> Result<ApprovedPairing, PairingError> {
        self.prune(now_ms);
        let Some(req) = self.requests.get_mut(request_id) else {
            return Err(PairingError::NotFound);
        };
        if !matches!(req.status, PairingStatus::Pending) {
            return Err(PairingError::BadRequest(
                "Pairing request is no longer pending".to_string(),
            ));
        }
        if req.expires_at_ms <= now_ms {
            req.pair_key.fill(0);
            return Err(PairingError::Expired);
        }

        let categories = match allowed_categories {
            Some(list) => normalize_categories(&list)
                .into_iter()
                .filter(|cat| req.requested_categories.contains(cat))
                .collect(),
            None => req.requested_categories.clone(),
        };
        if categories.is_empty() {
            return Err(PairingError::BadRequest(
                "At least one allowed category is required".to_string(),
            ));
        }

        let pair_key = req.pair_key;
        req.pair_key.fill(0);
        let key_fp = key_fingerprint(&pair_key);
        // Keep the pair key staged in memory until the phone explicitly confirms.
        req.status = PairingStatus::ApprovedAwaitingConfirm {
            pair_key,
            key_fingerprint: key_fp.clone(),
            allowed_categories: categories.clone(),
        };

        Ok(ApprovedPairing {
            phone_device_id: req.phone_device_id.clone(),
            phone_name: req.phone_name.clone(),
            key_fingerprint: key_fp,
            allowed_categories: categories,
            pair_key: [0u8; 32],
        })
    }

    pub fn confirm_request(
        &mut self,
        body: PairStatusRequest,
        now_ms: i64,
    ) -> Result<ApprovedPairing, PairingError> {
        self.check_rate_limit(now_ms)?;
        let Some(req) = self.requests.get_mut(&body.request_id) else {
            self.record_failure(now_ms);
            return Err(PairingError::NotFound);
        };
        if req.invite_id != body.invite_id
            || req.phone_device_id != body.phone_device_id
            || req.phone_nonce != body.phone_nonce
            || !verify_pair_proof(
                &req.invite_secret,
                &req.invite_id,
                &req.phone_device_id,
                &req.phone_nonce,
                &body.pair_proof,
            )
        {
            self.record_failure(now_ms);
            return Err(PairingError::InvalidProof);
        }
        if req.expires_at_ms <= now_ms {
            req.pair_key.fill(0);
            if let PairingStatus::ApprovedAwaitingConfirm { ref mut pair_key, .. } = req.status {
                pair_key.fill(0);
            }
            return Err(PairingError::Expired);
        }
        match std::mem::replace(&mut req.status, PairingStatus::Rejected) {
            PairingStatus::ApprovedAwaitingConfirm {
                mut pair_key,
                key_fingerprint,
                allowed_categories,
            } => {
                let extracted = pair_key;
                pair_key.fill(0);
                req.status = PairingStatus::Approved {
                    key_fingerprint: key_fingerprint.clone(),
                    allowed_categories: allowed_categories.clone(),
                };
                Ok(ApprovedPairing {
                    phone_device_id: req.phone_device_id.clone(),
                    phone_name: req.phone_name.clone(),
                    key_fingerprint,
                    allowed_categories,
                    pair_key: extracted,
                })
            }
            other => {
                req.status = other;
                Err(PairingError::BadRequest(
                    "Pairing request is not awaiting phone confirmation".to_string(),
                ))
            }
        }
    }

    pub fn reject_request(&mut self, request_id: &str, now_ms: i64) -> Result<(), PairingError> {
        self.prune(now_ms);
        let Some(req) = self.requests.get_mut(request_id) else {
            return Err(PairingError::NotFound);
        };
        req.pair_key.fill(0);
        if let PairingStatus::ApprovedAwaitingConfirm { ref mut pair_key, .. } = req.status {
            pair_key.fill(0);
        }
        req.status = PairingStatus::Rejected;
        Ok(())
    }

    pub fn cancel_request(
        &mut self,
        body: PairStatusRequest,
        now_ms: i64,
    ) -> Result<(), PairingError> {
        self.prune(now_ms);
        let Some(req) = self.requests.get(&body.request_id) else {
            return Err(PairingError::NotFound);
        };
        if req.invite_id != body.invite_id
            || req.phone_device_id != body.phone_device_id
            || req.phone_nonce != body.phone_nonce
            || !verify_pair_proof(
                &req.invite_secret,
                &req.invite_id,
                &req.phone_device_id,
                &req.phone_nonce,
                &body.pair_proof,
            )
        {
            self.record_failure(now_ms);
            return Err(PairingError::InvalidProof);
        }
        if let Some(mut removed) = self.requests.remove(&body.request_id) {
            removed.pair_key.fill(0);
            if let PairingStatus::ApprovedAwaitingConfirm { ref mut pair_key, .. } = removed.status {
                pair_key.fill(0);
            }
        }
        Ok(())
    }

    pub fn clear_all(&mut self) {
        for req in self.requests.values_mut() {
            req.pair_key.fill(0);
            if let PairingStatus::ApprovedAwaitingConfirm { ref mut pair_key, .. } = req.status {
                pair_key.fill(0);
            }
        }
        self.invites.clear();
        self.requests.clear();
        self.failures.clear();
    }
}
