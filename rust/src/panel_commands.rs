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

#[derive(Default)]
pub struct Pending(Vec<(Scope, u64, u64, bool, Instant)>);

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
        let [argument]: [Value; 1] = serde_json::from_str(args.get()).ok()?;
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
        self.0.push((scope, user, id, play, Instant::now()));
        Some(
            json!({"user":user, "session":scope.session, "id":id, "play":play, "argument":argument}),
        )
    }

    pub fn finish(&mut self, scope: Scope, user: u64, reply: ResultMessage) -> Option<String> {
        if user != reply.user || scope.session != reply.session {
            return None;
        }
        let at = self
            .0
            .iter()
            .position(|(s, owner, id, _, _)| *s == scope && *owner == user && *id == reply.id)?;
        let (_, _, id, play, started) = self.0.swap_remove(at);
        let valid = if play {
            matches!(
                reply.value.as_str(),
                Some("played" | "superseded" | "not-ready" | "unavailable" | "failed")
            )
        } else {
            reply.value.is_null()
                || ["asked", "tracks"].iter().all(|k| {
                    reply
                        .value
                        .get(k)
                        .and_then(Value::as_array)
                        .is_some_and(|values| values.len() <= 200)
                })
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
}
