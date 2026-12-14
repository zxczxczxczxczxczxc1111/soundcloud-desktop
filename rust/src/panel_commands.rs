use crate::{browser, panel::Scope, site_state, transport};
use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};
use std::time::{Duration, Instant};

// Ответ сайта может завершить только запрос текущего окна истории.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResultMessage {
    nonce: String,
    desktop: String,
    user: u64,
    session: u64,
    id: u64,
    value: Value,
}

pub fn parse(raw: &str, nonce: &str) -> Option<ResultMessage> {
    if nonce.is_empty()
        || raw.len() > 1024 * 1024
        || !raw.starts_with("{\"desktop\":\"historyResult\",")
    {
        return None;
    }
    let reply: ResultMessage = serde_json::from_str(raw).ok()?;
    (reply.nonce == nonce && reply.desktop == "historyResult").then_some(reply)
}

enum Kind {
    Play,
    Queue,
    Lookup,
}

#[derive(Default)]
pub struct Pending(Vec<(Scope, u64, u64, Kind, Instant)>);

impl Pending {
    pub fn clear(&mut self) {
        self.0.clear();
    }

    pub fn begin(
        &mut self,
        scope: Scope,
        user: u64,
        id: u64,
        play: bool,
        args: &RawValue,
    ) -> Option<Value> {
        if user == 0 || args.get().len() > 8192 {
            return None;
        }
        let args: Vec<Value> = serde_json::from_str(args.get()).ok()?;
        let (argument, queue_action, kind) = match (play, args.as_slice()) {
            (true, [argument]) => (argument, None, Kind::Play),
            (true, [argument, action]) if matches!(action.as_str(), Some("next" | "last")) => {
                (argument, action.as_str(), Kind::Queue)
            }
            (false, [argument]) => (argument, None, Kind::Lookup),
            _ => return None,
        };
        if play {
            let path = argument.as_str()?;
            if !site_state::valid_action_path(path, 2)
                || !browser::is_music_page(&format!("https://soundcloud.com{path}"))
            {
                return None;
            }
        } else {
            let ids = argument.as_array()?;
            if !(1..=200).contains(&ids.len())
                || !ids.iter().all(|n| {
                    n.as_u64()
                        .is_some_and(|id| (1..=site_state::MAX_SAFE_INT).contains(&id))
                })
            {
                return None;
            }
        }
        self.0
            .retain(|(s, _, _, _, at)| *s == scope && at.elapsed() < Duration::from_secs(45));
        if self.0.len() >= 16 || self.0.iter().any(|entry| entry.2 == id) {
            return None;
        }
        self.0.push((scope, user, id, kind, Instant::now()));
        let mut query = json!({"user":user, "session":scope.session, "id":id, "play":play, "argument":argument});
        if let Some(action) = queue_action {
            query["queueAction"] = json!(action);
        }
        Some(query)
    }

    pub fn finish(&mut self, scope: Scope, user: u64, reply: ResultMessage) -> Option<String> {
        if user != reply.user || scope.session != reply.session {
            return None;
        }
        let at = self
            .0
            .iter()
            .position(|(s, owner, id, _, _)| *s == scope && *owner == user && *id == reply.id)?;
        let (_, _, id, kind, started) = self.0.swap_remove(at);
        let valid = match kind {
            Kind::Lookup => {
                reply.value.is_null()
                    || ["asked", "tracks"].iter().all(|k| {
                        reply
                            .value
                            .get(k)
                            .and_then(Value::as_array)
                            .is_some_and(|values| values.len() <= 200)
                    })
            }
            Kind::Play | Kind::Queue => matches!(
                (kind, reply.value.as_str()),
                (
                    _,
                    Some("superseded" | "not-ready" | "unavailable" | "failed")
                ) | (Kind::Play, Some("played"))
                    | (Kind::Queue, Some("queued"))
            ),
        };
        let result = if valid && started.elapsed() < Duration::from_secs(45) {
            Ok(reply.value)
        } else {
            Err("invalid-site-result")
        };
        Some(transport::panel_reply(id, result))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn protects_response_target_and_rejects_replay() {
        let mut pending = Pending::default();
        let s = Scope {
            generation: 2,
            session: 7,
        };
        let args = |v: Value| serde_json::value::to_raw_value(&v).unwrap();
        assert!(pending
            .begin(s, 1, 1, true, &args(json!(["/login/user"])))
            .is_none());
        assert!(pending
            .begin(s, 1, 1, false, &args(json!([[1, -1]])))
            .is_none());
        assert!(pending
            .begin(s, 1, 1, true, &args(json!(["/artist/song"])))
            .is_some());
        let raw = r#"{"desktop":"historyResult","nonce":"a","session":7,"id":1,"user":1,"value":"unavailable"}"#;
        assert!(parse(raw, "b").is_none());
        let reply = || parse(raw, "a").unwrap();
        assert!(pending.finish(s, 2, reply()).is_none());
        assert!(pending
            .finish(Scope { generation: 3, ..s }, 1, reply())
            .is_none());
        assert!(pending
            .finish(s, 1, reply())
            .unwrap()
            .contains("unavailable"));
        assert!(pending.finish(s, 1, reply()).is_none());
    }

    #[test]
    fn validates_queue_action_and_requires_the_matching_result() {
        let mut pending = Pending::default();
        let scope = Scope {
            generation: 1,
            session: 8,
        };
        let args = |value: Value| serde_json::value::to_raw_value(&value).unwrap();
        let reply = |id, value: &str| ResultMessage {
            nonce: "a".into(),
            desktop: "historyResult".into(),
            user: 7,
            session: scope.session,
            id,
            value: json!(value),
        };
        for invalid in [
            json!(["/artist/song", "replace"]),
            json!(["/artist/song", null]),
            json!(["/artist/song", "Next"]),
            json!(["/artist/song", "last", 3]),
            json!(["/login/user", "next"]),
        ] {
            assert!(pending.begin(scope, 7, 1, true, &args(invalid)).is_none());
        }
        assert!(pending
            .begin(scope, 7, 1, false, &args(json!([[1], "next"])))
            .is_none());
        assert!(pending
            .begin(scope, 0, 1, true, &args(json!(["/artist/song", "next"])))
            .is_none());
        let ordinary = pending
            .begin(scope, 7, 1, true, &args(json!(["/artist/song"])))
            .unwrap();
        assert!(ordinary.get("queueAction").is_none());
        assert!(pending
            .finish(scope, 7, reply(1, "queued"))
            .unwrap()
            .contains("invalid-site-result"));
        let next = pending
            .begin(scope, 7, 2, true, &args(json!(["/artist/song", "next"])))
            .unwrap();
        assert_eq!(next["argument"], "/artist/song");
        assert_eq!(next["play"], true);
        assert_eq!(next["queueAction"], "next");
        assert!(pending
            .finish(scope, 7, reply(2, "played"))
            .unwrap()
            .contains("invalid-site-result"));
        let last = pending
            .begin(scope, 7, 3, true, &args(json!(["/artist/song", "last"])))
            .unwrap();
        assert_eq!(last["queueAction"], "last");
        assert!(pending.finish(scope, 8, reply(3, "queued")).is_none());
        assert!(pending
            .finish(scope, 7, reply(3, "queued"))
            .unwrap()
            .contains("\"value\":\"queued\""));
    }
}
