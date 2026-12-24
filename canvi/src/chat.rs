// Machine discovery and the server side of editor chat. The node, not the
// browser, owns delivery and the T3 thread assigned to each conversation.
use std::{collections::BTreeMap, sync::Mutex};

use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{ApiError, ApiResult, User};
use crate::store::{StoreError, valid_name};

#[derive(Default)]
pub(super) struct Machines(Mutex<BTreeMap<(String, String), DateTime<Utc>>>);

impl Machines {
    pub(super) fn heartbeat(&self, login: &str, body: &[u8]) -> ApiResult<Value> {
        let value: Value = serde_json::from_slice(body).unwrap_or_default();
        let host = value["host"]
            .as_str()
            .filter(|s| valid_name(s))
            .ok_or_else(|| ApiError::bad("a machine heartbeat needs one plain host name"))?;
        let now = Utc::now();
        self.0
            .lock()
            .unwrap()
            .insert((login.into(), host.into()), now);
        Ok(json!({"host": host, "seen": now.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true)}))
    }

    pub(super) fn list(&self, login: &str) -> Vec<Value> {
        let cutoff = Utc::now() - chrono::Duration::seconds(90);
        let mut nodes = self.0.lock().unwrap();
        nodes.retain(|_, seen| *seen > cutoff);
        nodes.iter().filter(|((who, _), _)| who == login)
            .map(|((_, host), seen)| json!({"host": host, "seen": seen.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true)}))
            .collect()
    }
}

pub(super) fn visible(data: &Value, login: &str) -> bool {
    data["owner"].as_str() == Some(login)
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Session {
    host: String,
    owner: String,
    thread: String,
    agent: String,
    error: String,
    title: String,
    msgs: Vec<Message>,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Message {
    by: String,
    agent: bool,
    text: String,
    time: String,
}

fn invalid(message: &str) -> StoreError {
    StoreError::Invalid(message.into())
}

pub(super) fn check(
    user: &User,
    old: Option<&Value>,
    next: Option<&Value>,
) -> Result<(), StoreError> {
    let value = next.ok_or_else(|| invalid("a chat cannot be deleted"))?;
    let object = value
        .as_object()
        .ok_or_else(|| invalid("a chat must be an object"))?;
    for key in object.keys() {
        if !matches!(
            key.as_str(),
            "host" | "owner" | "thread" | "agent" | "error" | "title" | "msgs"
        ) {
            return Err(invalid(&format!("unknown chat field {key}")));
        }
    }
    let t = Session::deserialize(value).map_err(|_| invalid("a chat must be an object"))?;
    if t.owner != user.login
        || !valid_name(&t.host)
        || !(1..=160).contains(&t.title.len())
        || !(1..=500).contains(&t.msgs.len())
    {
        return Err(invalid(
            "a chat needs its owner, a machine, a title and messages",
        ));
    }
    // A request must still fit after the node assigns a 128-byte thread
    // name and, independently, records an unconfirmed delivery. Check the
    // merged value so a small PATCH cannot consume the reserved space.
    if t.agent == "requested" {
        let reserve = 64 + if t.thread.is_empty() { 144 } else { 0 };
        if serde_json::to_vec(value)?.len() + reserve > crate::store::MAX_DOC {
            return Err(invalid("this chat is full, start a new chat"));
        }
    }
    let actor = |key: &str| user.actor.get(key).map_or("", String::as_str);
    let previous = match old {
        None => {
            if !t.thread.is_empty() || t.agent != "requested" {
                return Err(invalid(
                    "a new chat starts with no thread and an agent request",
                ));
            }
            Session::default()
        }
        Some(data) => {
            let prior =
                Session::deserialize(data).map_err(|_| invalid("a chat must be an object"))?;
            if t.owner != prior.owner || t.host != prior.host || t.title != prior.title {
                return Err(invalid("chat ownership and its machine cannot change"));
            }
            if !matches!(t.agent.as_str(), "requested" | "delivered" | "failed") {
                return Err(invalid("bad chat state"));
            }
            let node = actor("host") == t.host
                && (actor("thread").is_empty() || actor("thread") == prior.thread);
            if t.thread != prior.thread || t.agent != prior.agent || t.error != prior.error {
                let prompt = (t.msgs.len() > prior.msgs.len() || prior.agent == "failed")
                    && t.thread == prior.thread
                    && t.agent == "requested"
                    && t.error.is_empty();
                if !prompt && !node {
                    return Err(invalid(
                        "only the chat's own machine or thread can update its state",
                    ));
                }
            }
            prior
        }
    };
    if t.error.len() > 500 || (!t.thread.is_empty() && !valid_name(&t.thread)) {
        return Err(invalid("bad chat routing state"));
    }
    if t.msgs.len() < previous.msgs.len() {
        return Err(invalid("a chat only grows"));
    }
    for (i, m) in t.msgs.iter().enumerate() {
        let timestamp = DateTime::parse_from_rfc3339(&m.time).ok();
        if m.by != user.login
            || !(1..=100_000).contains(&m.text.len())
            || timestamp
                .is_none_or(|t| t.timestamp() == -62135596800 && t.timestamp_subsec_nanos() == 0)
        {
            return Err(invalid("a message needs your login, text and time"));
        }
        if let Some(was) = previous.msgs.get(i) {
            // The browser and the node can spell the same UTC instant differently.
            if m.by != was.by
                || m.text != was.text
                || m.agent != was.agent
                || timestamp != DateTime::parse_from_rfc3339(&was.time).ok()
            {
                return Err(invalid("a message cannot be changed once sent"));
            }
        } else if m.agent && (previous.thread.is_empty() || actor("thread") != previous.thread) {
            return Err(invalid("only the chat's own T3 thread can answer"));
        }
    }
    Ok(())
}
