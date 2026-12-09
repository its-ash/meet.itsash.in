use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

#[derive(Serialize, Deserialize, Clone)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum SignalMessage {
    Offer {
        sdp: String,
        #[serde(rename = "pairId", default, skip_serializing_if = "Option::is_none")]
        pair_id: Option<String>,
    },
    Answer {
        sdp: String,
        #[serde(rename = "pairId", default, skip_serializing_if = "Option::is_none")]
        pair_id: Option<String>,
    },
    IceCandidate {
        candidate: String,
        sdp_mid: Option<String>,
        sdp_m_line_index: Option<u16>,
        #[serde(rename = "pairId", default, skip_serializing_if = "Option::is_none")]
        pair_id: Option<String>,
    },
    PeerJoined {
        role: String,
        #[serde(rename = "pairId", default, skip_serializing_if = "Option::is_none")]
        pair_id: Option<String>,
    },
    PeerLeft,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[wasm_bindgen]
pub enum SessionState {
    Idle,
    WaitingForPeer,
    Signaling,
    Connected,
    Failed,
}

#[derive(Clone, Debug)]
#[wasm_bindgen(getter_with_clone)]
pub struct PendingAction {
    pub kind: String,
    pub payload: String,
}

fn is_valid_room_id(room_id: &str) -> bool {
    room_id.len() == 4 && room_id.chars().all(|c| c.is_ascii_alphanumeric())
}

#[wasm_bindgen]
pub struct SignalSession {
    room_id: String,
    state: SessionState,
    pair_id: Option<String>,
    queue: Vec<PendingAction>,
}

#[wasm_bindgen]
impl SignalSession {
    #[wasm_bindgen(constructor)]
    pub fn new(room_id: &str) -> Result<SignalSession, JsValue> {
        let normalized = room_id.to_ascii_lowercase();
        if !is_valid_room_id(&normalized) {
            return Err(JsValue::from_str("room id must be 4 alphanumeric characters"));
        }
        Ok(SignalSession {
            room_id: normalized,
            state: SessionState::WaitingForPeer,
            pair_id: None,
            queue: Vec::new(),
        })
    }

    #[wasm_bindgen(getter)]
    pub fn room_id(&self) -> String {
        self.room_id.clone()
    }

    #[wasm_bindgen(getter)]
    pub fn state(&self) -> SessionState {
        self.state
    }

    #[wasm_bindgen(getter)]
    pub fn pair_id(&self) -> Option<String> {
        self.pair_id.clone()
    }

    /// Feed a raw JSON signaling message received over the WebSocket.
    pub fn handle_message(&mut self, json: &str) -> Result<(), JsValue> {
        let message: SignalMessage =
            serde_json::from_str(json).map_err(|e| JsValue::from_str(&e.to_string()))?;

        match message {
            SignalMessage::PeerJoined { role, pair_id } => {
                self.state = SessionState::Signaling;
                self.pair_id = pair_id.clone();
                let payload = serde_json::json!({
                    "role": role,
                    "pairId": pair_id,
                })
                .to_string();
                self.queue.push(PendingAction { kind: "switch-peer".into(), payload });
            }
            SignalMessage::PeerLeft => {
                self.state = SessionState::WaitingForPeer;
                self.pair_id = None;
                self.queue.push(PendingAction {
                    kind: "peer-left".into(),
                    payload: String::new(),
                });
            }
            SignalMessage::Offer { sdp, pair_id } => {
                if self.is_stale(&pair_id) {
                    return Ok(());
                }
                self.state = SessionState::Signaling;
                self.queue.push(PendingAction { kind: "apply-offer".into(), payload: sdp });
            }
            SignalMessage::Answer { sdp, pair_id } => {
                if self.is_stale(&pair_id) {
                    return Ok(());
                }
                self.state = SessionState::Signaling;
                self.queue.push(PendingAction { kind: "apply-answer".into(), payload: sdp });
            }
            SignalMessage::IceCandidate { candidate, sdp_mid, sdp_m_line_index, pair_id } => {
                if self.is_stale(&pair_id) {
                    return Ok(());
                }
                let payload = serde_json::json!({
                    "candidate": candidate,
                    "sdpMid": sdp_mid,
                    "sdpMLineIndex": sdp_m_line_index,
                })
                .to_string();
                self.queue.push(PendingAction { kind: "apply-ice".into(), payload });
            }
        }
        Ok(())
    }

    fn is_stale(&self, incoming: &Option<String>) -> bool {
        matches!((incoming, &self.pair_id), (Some(a), Some(b)) if a != b)
    }

    pub fn mark_connected(&mut self) {
        self.state = SessionState::Connected;
    }

    pub fn mark_failed(&mut self) {
        self.state = SessionState::Failed;
    }

    pub fn build_offer_message(sdp: &str, pair_id: Option<String>) -> String {
        serde_json::to_string(&SignalMessage::Offer { sdp: sdp.to_string(), pair_id }).unwrap_or_default()
    }

    pub fn build_answer_message(sdp: &str, pair_id: Option<String>) -> String {
        serde_json::to_string(&SignalMessage::Answer { sdp: sdp.to_string(), pair_id }).unwrap_or_default()
    }

    pub fn build_ice_message(
        candidate: &str,
        sdp_mid: Option<String>,
        sdp_m_line_index: Option<u16>,
        pair_id: Option<String>,
    ) -> String {
        serde_json::to_string(&SignalMessage::IceCandidate {
            candidate: candidate.to_string(),
            sdp_mid,
            sdp_m_line_index,
            pair_id,
        })
        .unwrap_or_default()
    }

    /// Pop the next queued action for the JS glue layer to execute, if any.
    pub fn next_action(&mut self) -> Option<PendingAction> {
        if self.queue.is_empty() {
            None
        } else {
            Some(self.queue.remove(0))
        }
    }
}

#[wasm_bindgen]
pub fn normalize_room_id(input: &str) -> Option<String> {
    let s = input.trim().trim_end_matches('/');
    let code = s.rsplit('/').next().unwrap_or(s).to_ascii_lowercase();
    if is_valid_room_id(&code) {
        Some(code)
    } else {
        None
    }
}
