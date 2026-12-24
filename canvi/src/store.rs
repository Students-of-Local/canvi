//! Blob and document storage. One server owns a data directory. Readers see
//! immutable versions, and a single writer publishes each new head atomically.
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{SecondsFormat, Utc};
use hmac::{Hmac, Mac};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs::{self, OpenOptions},
    io::{self, BufRead, BufReader, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::sync::broadcast;
use walkdir::WalkDir;

pub const MAX_FILE: usize = 16 << 20;
pub const MAX_FILES: usize = 512;
pub const MAX_DOC: usize = 1 << 20;
const MAX_TEXT: usize = 256 << 10;

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("not found")]
    NotFound,
    #[error("insufficient access")]
    Forbidden,
    #[error("conflict")]
    Conflict(i64),
    #[error("invalid: {0}")]
    Invalid(String),
    #[error(transparent)]
    Other(#[from] anyhow::Error),
}
impl From<io::Error> for StoreError {
    fn from(err: io::Error) -> Self {
        if err.kind() == io::ErrorKind::NotFound {
            Self::NotFound
        } else {
            Self::Other(err.into())
        }
    }
}
impl From<serde_json::Error> for StoreError {
    fn from(err: serde_json::Error) -> Self {
        Self::Other(err.into())
    }
}
type Result<T> = std::result::Result<T, StoreError>;

#[derive(Default, Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct File {
    pub hash: String,
    pub size: i64,
}

type Files = BTreeMap<String, File>;
#[derive(Default, Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Version {
    pub n: i64,
    pub time: String,
    pub by: String,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub actor: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub msg: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub base: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub caps: Vec<String>,
    pub files: Files,
}

#[derive(Default, Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Sub {
    pub host: String,
    pub thread: String,
    pub by: String,
}

#[derive(Default, Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Meta {
    pub id: String,
    pub title: String,
    pub owner: String,
    pub access: String,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub grants: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub r#type: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub folder: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub archived: bool,
    pub head: i64,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub subs: Vec<Sub>,
    pub created: String,
    pub updated: String,
}

#[derive(Default, Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Doc {
    pub id: String,
    pub v: i64,
    pub data: Value,
    pub by: String,
    pub time: String,
}

#[derive(Default, Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Event {
    pub seq: i64,
    pub time: String,
    pub a: String,
    pub r#type: String,
    pub by: String,
    #[serde(skip_serializing_if = "Value::is_null")]
    pub data: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub was: Option<Meta>,
}

#[derive(Default, Clone, Debug)]
pub struct Commit {
    pub base: i64,
    pub keep: bool,
    pub put: Files,
    pub rm: Vec<String>,
    pub layer: String,
    pub title: Option<String>,
    pub folder: Option<String>,
    pub copied_from: BTreeSet<String>,
    pub caps: Option<Vec<String>>,
    pub msg: String,
    pub by: String,
    pub actor: BTreeMap<String, String>,
}

pub const ROLES: [&str; 6] = ["", "view", "comment", "interact", "edit", "owner"];

pub fn role(m: &Meta, login: &str) -> usize {
    if login == m.owner {
        return 5;
    }
    m.grants
        .get(login)
        .and_then(|g| ROLES.iter().position(|r| r == g && !r.is_empty()))
        .unwrap_or_else(|| usize::from(m.access == "tailnet"))
}

// A personal collection stays private even from the artifact's owner.
pub fn doc_rule(path: &str, login: &str) -> (usize, usize) {
    let mut parts = path.split('/');
    let collection = parts.next().unwrap_or("");
    match collection {
        "users" if parts.next() == Some(login) => (1, 1),
        "users" => (9, 9),
        // A differently cased spelling can alias a reserved collection on
        // a case-insensitive volume. Never let it skip the collection rules.
        name if ["users", "_comments", "_chats"]
            .iter()
            .any(|reserved| name != *reserved && name.eq_ignore_ascii_case(reserved)) =>
        {
            (9, 9)
        }
        "_comments" if path == "_comments" => (1, 9),
        "_comments" => (1, 2),
        name if name.starts_with('_') => (4, 4),
        _ => (1, 3),
    }
}

// Check the live grant while holding the writer lock. Request extraction
// alone cannot protect a mutation across a slow or interrupted upload.
fn require(m: &Meta, by: &str, min: usize) -> Result<usize> {
    match role(m, by) {
        0 => Err(StoreError::NotFound),
        rank if rank < min => Err(StoreError::Forbidden),
        rank => Ok(rank),
    }
}

fn check_title(title: &str) -> Result<()> {
    if title.len() > 64 << 10 {
        return Err(StoreError::Invalid("title over 64 KiB".into()));
    }
    Ok(())
}

pub fn valid_segment(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 200
        && s.bytes().enumerate().all(|(i, b)| {
            b.is_ascii_alphanumeric()
                || b"_~:@+-".contains(&b)
                || (i > 0 && matches!(b, b'.' | b' '))
        })
}
pub fn valid_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .enumerate()
            .all(|(i, b)| b.is_ascii_alphanumeric() || (i > 0 && b"_.:@-".contains(&b)))
}
pub fn safe_path(p: &str) -> bool {
    p.len() <= 512 && p.split('/').all(valid_segment)
}
pub fn split_ref(layer: &str) -> Option<(&str, i64)> {
    let (id, n) = layer.split_once('@')?;
    valid_segment(id).then_some((id, n.parse().ok()?))
}
pub fn new_id() -> String {
    const ABC: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";
    rand::random::<[u8; 12]>()
        .iter()
        .map(|b| ABC[*b as usize % ABC.len()] as char)
        .collect()
}

fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Nanos, true)
}
fn mkdir(path: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(path)
}
fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}
fn atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path.parent().expect("storage file has a directory");
    mkdir(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    tmp.write_all(bytes)?;
    tmp.persist(path).map_err(|err| err.error)?;
    Ok(())
}
fn write_json(path: &Path, value: &impl Serialize) -> Result<()> {
    atomic(path, &serde_json::to_vec(value)?)
}

type TextCache = HashMap<String, (Arc<str>, Arc<str>)>;
pub struct Store {
    root: PathBuf,
    key: [u8; 32],
    // The metadata index is rebuilt at startup. It keeps listing and permission
    // checks independent of the number of file opens on the backing filesystem.
    index: RwLock<BTreeMap<String, Meta>>,
    writer: Mutex<fs::File>,
    text: Mutex<TextCache>,
    feed: Arc<Mutex<Feed>>,
}

struct Feed {
    events: Vec<Arc<Event>>,
    live: broadcast::Sender<Arc<Event>>,
    viewers: BTreeMap<String, usize>,
}

impl Store {
    pub fn open(dir: &str) -> Result<Self> {
        let root = PathBuf::from(dir);
        mkdir(&root.join("blobs"))?;
        mkdir(&root.join("a"))?;
        let mut opts = OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let log = opts
            .create(true)
            .read(true)
            .append(true)
            .open(root.join("events.jsonl"))?;
        log.try_lock().map_err(|e| {
            StoreError::Other(anyhow::anyhow!(
                "cannot lock the Canvi store for a single writer: {e}"
            ))
        })?;
        let kp = root.join("key");
        let key = match fs::read(&kp) {
            Ok(bytes) => bytes
                .try_into()
                .map_err(|_| StoreError::Invalid("expected a 32 byte store key".into()))?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                let key = rand::random::<[u8; 32]>();
                atomic(&kp, &key)?;
                key
            }
            Err(e) => return Err(e.into()),
        };
        let mut index = BTreeMap::new();
        for entry in fs::read_dir(root.join("a"))? {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let id = entry.file_name().to_string_lossy().into_owned();
            if !valid_segment(&id) {
                continue;
            }
            match read_json::<Meta>(&entry.path().join("meta.json")) {
                Ok(m) if m.id == id => {
                    index.insert(id, m);
                }
                Ok(_) => return Err(StoreError::Invalid("artifact ID mismatch".into())),
                Err(StoreError::NotFound) => continue,
                Err(e) => return Err(e),
            }
        }
        let mut events = Vec::new();
        for line in BufReader::new(&log).split(b'\n') {
            let bytes = line?;
            if let Ok(event) = serde_json::from_slice::<Event>(&bytes) {
                events.push(Arc::new(event));
            }
        }
        Ok(Self {
            root,
            key,
            index: RwLock::new(index),
            writer: Mutex::new(log),
            text: Mutex::default(),
            feed: Arc::new(Mutex::new(Feed {
                events,
                live: broadcast::channel(256).0,
                viewers: BTreeMap::new(),
            })),
        })
    }

    fn adir(&self, id: &str) -> Result<PathBuf> {
        if !valid_segment(id) {
            return Err(StoreError::NotFound);
        }
        Ok(self.root.join("a").join(id))
    }
    pub fn put_blob(&self, data: &[u8]) -> Result<File> {
        if data.len() > MAX_FILE {
            return Err(StoreError::Invalid("file over 16 MB".into()));
        }
        let hash = format!("{:x}", Sha256::digest(data));
        let path = self.blob_path(&hash);
        if !path.is_file() {
            atomic(&path, data)?;
        }
        Ok(File {
            hash,
            size: data.len() as i64,
        })
    }
    pub fn blob_path(&self, hash: &str) -> PathBuf {
        let valid = hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit());
        self.root
            .join("blobs")
            .join(if valid { hash } else { "invalid" })
    }
    pub fn meta(&self, id: &str) -> Result<Meta> {
        self.index
            .read()
            .get(id)
            .cloned()
            .ok_or(StoreError::NotFound)
    }
    pub fn list(&self) -> Vec<Meta> {
        let mut items: Vec<_> = self.index.read().values().cloned().collect();
        items.sort_by(|a, b| b.updated.cmp(&a.updated));
        items
    }
    pub fn create(&self, m: &mut Meta) -> Result<()> {
        let mut log = self.writer.lock();
        if m.id.is_empty() {
            m.id = new_id();
        }
        if let Some(old) = self.index.read().get(&m.id) {
            return Err(StoreError::Conflict(old.head));
        }
        check_title(&m.title)?;
        m.created = now();
        m.updated.clone_from(&m.created);
        self.save_meta(&mut log, m, "meta", &m.owner)
    }
    fn save_meta(&self, log: &mut fs::File, m: &Meta, kind: &str, by: &str) -> Result<()> {
        write_json(&self.adir(&m.id)?.join("meta.json"), m)?;
        self.index.write().insert(m.id.clone(), m.clone());
        self.emit(
            log,
            Event {
                a: m.id.clone(),
                r#type: kind.into(),
                by: by.into(),
                data: json!({"head":m.head,"title":m.title}),
                ..Event::default()
            },
        )
    }
    pub fn update(
        &self,
        id: &str,
        by: &str,
        owner_only: bool,
        f: impl FnOnce(&mut Meta),
    ) -> Result<Meta> {
        let mut log = self.writer.lock();
        let mut m = self.meta(id)?;
        require(&m, by, if owner_only { 5 } else { 4 })?;
        f(&mut m);
        check_title(&m.title)?;
        self.save_meta(&mut log, &m, "meta", by)?;
        Ok(m)
    }
    pub fn delete(&self, id: &str, by: &str) -> Result<()> {
        let mut log = self.writer.lock();
        let m = self.meta(id)?;
        require(&m, by, 5)?;
        fs::remove_dir_all(self.adir(id)?)?;
        self.index.write().remove(id);
        self.emit(
            &mut log,
            Event {
                a: id.into(),
                r#type: "delete".into(),
                by: by.into(),
                was: Some(m),
                ..Event::default()
            },
        )
    }
    fn version_path(&self, id: &str, n: i64) -> Result<PathBuf> {
        Ok(self.adir(id)?.join("v").join(format!("{n}.json")))
    }
    pub fn version(&self, id: &str, n: i64) -> Result<Version> {
        read_json(&self.version_path(id, n)?)
    }
    pub fn files(&self, id: &str, n: i64) -> Result<(Files, Vec<String>)> {
        self.layers(id, n, 0)
    }
    fn layers(&self, id: &str, n: i64, depth: usize) -> Result<(Files, Vec<String>)> {
        let v = self.version(id, n)?;
        if depth < 4
            && let Some((base, n)) = split_ref(&v.base)
        {
            let n = if n == 0 { self.meta(base)?.head } else { n };
            let (mut files, mut caps) = self.layers(base, n, depth + 1)?;
            files.extend(v.files);
            caps.extend(v.caps);
            return Ok((files, caps));
        }
        Ok((v.files, v.caps))
    }
    pub fn commit(&self, id: &str, c: Commit) -> Result<Version> {
        let mut log = self.writer.lock();
        let mut m = self.meta(id)?;
        require(&m, &c.by, if c.folder.is_some() { 5 } else { 4 })?;
        for source in &c.copied_from {
            require(&self.meta(source)?, &c.by, 1)?;
        }
        if c.base >= 0 && c.base != m.head {
            return Err(StoreError::Conflict(m.head));
        }
        if let Some(title) = c.title {
            check_title(&title)?;
            m.title = title;
        }
        if let Some(folder) = c.folder {
            m.folder = folder;
        }
        let mut v = Version {
            n: m.head + 1,
            time: now(),
            by: c.by,
            actor: c.actor,
            msg: c.msg,
            base: c.layer,
            ..Version::default()
        };
        if m.head > 0 {
            let prev = self.version(id, m.head)?;
            if c.keep {
                v.files = prev.files;
            }
            if v.base.is_empty() {
                v.base = prev.base;
            }
            v.caps = prev.caps;
        }
        if let Some(caps) = c.caps {
            v.caps = caps;
        }
        if c.put.keys().chain(&c.rm).any(|p| !safe_path(p)) {
            return Err(StoreError::Invalid("unsafe path".into()));
        }
        v.files.extend(c.put);
        for p in c.rm {
            v.files.remove(&p);
        }
        if v.files.len() > MAX_FILES {
            return Err(StoreError::Invalid(format!("more than {MAX_FILES} files")));
        }
        write_json(&self.version_path(id, v.n)?, &v)?;
        m.head = v.n;
        m.updated.clone_from(&v.time);
        if let (Some(host), Some(thread)) = (v.actor.get("host"), v.actor.get("thread"))
            && !host.is_empty()
            && !thread.is_empty()
        {
            let sub = Sub {
                host: host.clone(),
                thread: thread.clone(),
                by: v.by.clone(),
            };
            m.subs.retain(|x| x != &sub);
            m.subs.push(sub);
        }
        self.save_meta(&mut log, &m, "version", &v.by)?;
        Ok(v)
    }

    fn doc_path(&self, id: &str, p: &str) -> Result<PathBuf> {
        if !safe_path(p) {
            return Err(StoreError::Invalid("unsafe document path".into()));
        }
        Ok(self.adir(id)?.join("d").join(format!("{p}.json")))
    }
    pub fn get_doc(&self, id: &str, p: &str) -> Result<Doc> {
        read_json(&self.doc_path(id, p)?)
    }
    pub fn list_docs(&self, id: &str, coll: &str) -> Vec<Doc> {
        if !safe_path(coll) {
            return vec![];
        }
        let Ok(root) = self.adir(id) else {
            return vec![];
        };
        let Ok(entries) = fs::read_dir(root.join("d").join(coll)) else {
            return vec![];
        };
        let mut docs: Vec<_> = entries
            .flatten()
            .filter_map(|e| {
                let name = e.file_name();
                let leaf = name.to_str()?.strip_suffix(".json")?;
                self.get_doc(id, &format!("{coll}/{leaf}")).ok()
            })
            .collect();
        docs.sort_by(|a, b| a.id.cmp(&b.id));
        docs
    }

    // Check the final merged value inside the same critical section as the
    // precondition. Two editors can never both claim the same revision.
    #[allow(clippy::too_many_arguments)]
    pub fn put_doc(
        &self,
        id: &str,
        p: &str,
        mut data: Option<Value>,
        ifv: i64,
        merge: bool,
        by: &str,
        check: impl FnOnce(usize, Option<&Value>, Option<&Value>) -> Result<()>,
    ) -> Result<Doc> {
        let mut log = self.writer.lock();
        let rank = require(&self.meta(id)?, by, doc_rule(p, by).1)?;
        let path = self.doc_path(id, p)?;
        let old = match self.get_doc(id, p) {
            Ok(d) => Some(d),
            Err(StoreError::NotFound) => None,
            Err(err) => return Err(err),
        };
        let v = old.as_ref().map_or(0, |d| d.v);
        if ifv >= 0 && ifv != v {
            return Err(StoreError::Conflict(v));
        }
        let prev = old.as_ref().map(|d| &d.data);
        if merge && let (Some(a), Some(b)) = (prev, &mut data) {
            let (Some(a), Some(b)) = (a.as_object(), b.as_object_mut()) else {
                return Err(StoreError::Invalid("update needs JSON objects".into()));
            };
            for (k, v) in a {
                b.entry(k).or_insert_with(|| v.clone());
            }
        }
        check(rank, prev, data.as_ref())?;
        let deleted = data.is_none();
        let doc = Doc {
            id: p.rsplit('/').next().unwrap().into(),
            v: v + 1,
            data: data.unwrap_or_default(),
            by: by.into(),
            time: now(),
        };
        if deleted {
            fs::remove_file(path)?;
        } else {
            if serde_json::to_vec(&doc.data)?.len() > MAX_DOC {
                return Err(StoreError::Invalid("document over 1 MB".into()));
            }
            write_json(&path, &doc)?;
        }
        self.emit(
            &mut log,
            Event {
                a: id.into(),
                r#type: "doc".into(),
                by: by.into(),
                data: json!({"path":p,"v":doc.v,"deleted":deleted,"data":doc.data}),
                ..Event::default()
            },
        )?;
        Ok(doc)
    }

    pub fn text(&self, id: &str) -> (Arc<str>, Arc<str>) {
        let mut cache = self.text.lock();
        if let Some(entry) = cache.get(id) {
            return entry.clone();
        }
        let Ok(meta) = self.meta(id) else {
            return Default::default();
        };
        let mut words = String::new();
        if let Ok(version) = self.version(id, meta.head) {
            for (name, file) in version.files {
                if words.len() >= MAX_TEXT {
                    break;
                }
                let ext = name
                    .rsplit_once('.')
                    .map(|x| x.1.to_ascii_lowercase())
                    .unwrap_or_default();
                if file.size > MAX_DOC as i64
                    || !matches!(ext.as_str(), "htm" | "html" | "md" | "txt" | "json" | "csv")
                {
                    continue;
                }
                if let Ok(data) = fs::read(self.blob_path(&file.hash)) {
                    let s = String::from_utf8_lossy(&data);
                    if ext.starts_with("htm") {
                        words.push_str(&prose(&s));
                    } else {
                        words.push_str(&s);
                    }
                    words.push('\n');
                }
            }
        }
        // Search never indexes private user state, comments or machine chats.
        let root = self.root.join("a").join(id).join("d");
        for e in WalkDir::new(&root)
            .sort_by_file_name()
            .into_iter()
            .filter_entry(|e| {
                if e.depth() != 1 {
                    return true;
                }
                let name = e.file_name().to_string_lossy();
                !name.starts_with('_') && !name.eq_ignore_ascii_case("users")
            })
            .flatten()
        {
            if words.len() >= MAX_TEXT {
                break;
            }
            if e.file_type().is_file()
                && let Ok(doc) = read_json::<Doc>(e.path())
            {
                words.push_str(&doc.data.to_string());
                words.push('\n');
            }
        }
        let mut said = words.split_whitespace().collect::<Vec<_>>().join(" ");
        said.truncate(said.floor_char_boundary(MAX_TEXT));
        let result = (Arc::from(said.as_str()), Arc::from(said.to_lowercase()));
        cache.insert(id.into(), result.clone());
        result
    }

    fn emit(&self, log: &mut fs::File, mut event: Event) -> Result<()> {
        self.text.lock().remove(&event.a);
        let mut feed = self.feed.lock();
        event.seq = feed.events.len() as i64 + 1;
        event.time = now();
        let mut record = serde_json::to_vec(&event)?;
        record.push(b'\n');
        log.write_all(&record)?;
        let event = Arc::new(event);
        feed.events.push(event.clone());
        let _ = feed.live.send(event);
        Ok(())
    }

    // Take the cursor snapshot and register under the same lock. Replay
    // shares immutable payloads, even for large documents and many viewers.
    pub fn subscribe(&self, seq: i64, here: &str) -> (Vec<Arc<Event>>, Subscription) {
        let mut feed = self.feed.lock();
        let rx = feed.live.subscribe();
        let history = feed.events.get(seq as usize..).unwrap_or_default().to_vec();
        if here.contains('/') {
            *feed.viewers.entry(here.into()).or_default() += 1;
            feed.presence(here);
        }
        drop(feed);
        (
            history,
            Subscription {
                feed: self.feed.clone(),
                rx,
                here: here.into(),
            },
        )
    }

    fn mac(&self, msg: &str) -> Hmac<Sha256> {
        let mut mac =
            Hmac::<Sha256>::new_from_slice(&self.key).expect("HMAC accepts a 32 byte key");
        mac.update(msg.as_bytes());
        mac
    }
    pub fn sign(&self, id: &str, n: i64, ttl: Duration) -> String {
        let expires = Utc::now()
            .timestamp()
            .saturating_add_unsigned(ttl.as_secs());
        let msg = format!("{id}.{n}.{expires}");
        let tag = self.mac(&msg).finalize().into_bytes();
        format!("{msg}.{}", URL_SAFE_NO_PAD.encode(&tag[..16]))
    }
    pub fn verify(&self, tok: &str) -> Option<(String, i64)> {
        let (msg, tag) = tok.rsplit_once('.')?;
        let raw = URL_SAFE_NO_PAD.decode(tag).ok()?;
        if raw.len() != 16 {
            return None;
        }
        self.mac(msg).verify_truncated_left(&raw).ok()?;
        let mut fields = msg.rsplitn(3, '.');
        let exp = fields.next()?.parse::<i64>().ok()?;
        let n = fields.next()?.parse().ok()?;
        let id = fields.next()?;
        (valid_segment(id) && Utc::now().timestamp() < exp).then(|| (id.into(), n))
    }
}

fn prose(mut s: &str) -> String {
    let mut text = String::new();
    while let Some((before, tag)) = s.split_once('<') {
        text.push_str(before);
        text.push(' ');
        let end = if tag
            .get(..5)
            .is_some_and(|t| t.eq_ignore_ascii_case("style"))
        {
            "</style>"
        } else {
            ">"
        };
        let Some((_, after)) = tag.split_once(end) else {
            break;
        };
        s = after;
    }
    text.push_str(s);
    html_escape::decode_html_entities(&text).into_owned()
}

impl Feed {
    fn presence(&self, here: &str) {
        let Some((id, _)) = here.split_once('/') else {
            return;
        };
        let people: BTreeSet<_> = self
            .viewers
            .keys()
            .filter_map(|k| {
                let (artifact, login) = k.split_once('/')?;
                (artifact == id).then_some(login)
            })
            .collect();
        let _ = self.live.send(Arc::new(Event {
            a: id.into(),
            time: now(),
            r#type: "here".into(),
            data: json!(people),
            ..Event::default()
        }));
    }
}

pub struct Subscription {
    feed: Arc<Mutex<Feed>>,
    rx: broadcast::Receiver<Arc<Event>>,
    here: String,
}
impl Subscription {
    pub async fn recv(&mut self) -> Option<Arc<Event>> {
        self.rx.recv().await.ok()
    }
}
impl Drop for Subscription {
    fn drop(&mut self) {
        let mut feed = self.feed.lock();
        if let Some(n) = feed.viewers.get_mut(&self.here) {
            *n -= 1;
            if *n == 0 {
                feed.viewers.remove(&self.here);
            }
            feed.presence(&self.here);
        }
    }
}

#[cfg(test)]
mod tests;
