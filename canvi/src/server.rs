// The API, shell and opaque-origin artifact pages share a loopback listener.
// Only the proxy can supply a production identity. Each content request checks
// current access, even with a valid, unexpired link.
#[path = "chat.rs"]
mod chat;
#[path = "site.rs"]
mod site;

use std::{
    collections::BTreeMap, convert::Infallible, fmt::Display, net::SocketAddr, sync::Arc,
    time::Duration,
};

use axum::{
    Json, Router,
    body::{Body, Bytes, to_bytes},
    extract::{FromRequestParts, Path, Request, State},
    http::{HeaderMap, Method, StatusCode, Uri, request::Parts},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    service::TowerToHyperService,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::time::timeout;

use crate::{
    BUILD, asset, asset_paths,
    store::{
        Commit, Event, MAX_DOC, Meta, ROLES, Store, StoreError, doc_rule, role, safe_path,
        valid_name,
    },
};

type App = Arc<Server>;
type ApiResult<T = Response> = Result<T, ApiError>;

struct Server {
    st: Store,
    url: String,
    addr: String,
    dev: String,
    machines: chat::Machines,
}

struct ApiError(StatusCode, Value);

impl ApiError {
    fn new(status: StatusCode, message: impl Display) -> Self {
        Self(status, json!({"error": message.to_string()}))
    }
    fn bad(message: impl Display) -> Self {
        Self::new(StatusCode::BAD_REQUEST, message)
    }
    fn forbidden(message: impl Display) -> Self {
        Self::new(StatusCode::FORBIDDEN, message)
    }
    fn missing() -> Self {
        Self::new(StatusCode::NOT_FOUND, "not found")
    }
    fn internal(err: impl Display) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, err)
    }
}

impl From<StoreError> for ApiError {
    fn from(err: StoreError) -> Self {
        match err {
            StoreError::NotFound => Self::missing(),
            StoreError::Forbidden => Self::forbidden(err),
            StoreError::Conflict(_) => Self::new(StatusCode::CONFLICT, "conflict"),
            StoreError::Invalid(_) => Self::bad(err),
            StoreError::Other(_) => Self::internal(err),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(self.1)).into_response()
    }
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
}

fn identity<'a>(sv: &'a Server, headers: &'a HeaderMap) -> &'a str {
    if sv.dev.is_empty() {
        header(headers, "tailscale-user-login")
    } else {
        match header(headers, "x-dev-user") {
            "" => &sv.dev,
            user => user,
        }
    }
}

struct User {
    login: String,
    actor: BTreeMap<String, String>,
}

// Run these checks before extracting or buffering a body, for every API route.
impl FromRequestParts<App> for User {
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, sv: &App) -> ApiResult<Self> {
        let h = &parts.headers;
        let login = identity(sv, h);
        if login.is_empty() {
            return Err(ApiError::new(
                StatusCode::UNAUTHORIZED,
                "no tailnet identity on this request",
            ));
        }
        if !matches!(header(h, "sec-fetch-site"), "" | "same-origin" | "none") {
            return Err(ApiError::forbidden("cross-site request refused"));
        }
        let origin = header(h, "origin");
        if parts.method != Method::GET
            && ((header(h, "x-canvi") != "1" && header(h, "x-easel") != "1")
                || (!origin.is_empty() && origin != sv.url))
        {
            return Err(ApiError::forbidden("cross-site write refused"));
        }
        let actor: BTreeMap<String, String> =
            serde_json::from_str(header(h, "x-canvi-actor")).unwrap_or_default();
        if actor.values().any(|s| !s.is_empty() && !valid_name(s)) {
            return Err(ApiError::bad("the actor header holds plain names"));
        }
        Ok(User {
            login: login.to_owned(),
            actor,
        })
    }
}

struct Access<const MIN: usize> {
    user: User,
    m: Meta,
    role: usize,
    path: String,
}

#[derive(Deserialize)]
struct ArtifactPath {
    id: String,
    #[serde(default)]
    path: String,
}

impl<const MIN: usize> FromRequestParts<App> for Access<MIN> {
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, sv: &App) -> ApiResult<Self> {
        let user = User::from_request_parts(parts, sv).await?;
        let Path(ArtifactPath { id, path }) = Path::from_request_parts(parts, sv)
            .await
            .map_err(|_| ApiError::missing())?;
        let m = sv.st.meta(&id).map_err(|_| ApiError::missing())?;
        let role = role(&m, &user.login);
        if role == 0 {
            return Err(ApiError::missing());
        }
        if role < MIN {
            return Err(ApiError::forbidden(
                "your role on this artifact does not allow that",
            ));
        }
        Ok(Self {
            user,
            m,
            role,
            path,
        })
    }
}

// Query parameters can repeat (copy, rm). A missing filter and an explicitly
// empty filter are different for folders, search and pagination.
struct Params(Vec<(String, String)>);

impl Params {
    fn new(uri: &Uri) -> Self {
        Self(
            url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes())
                .into_owned()
                .collect(),
        )
    }
    fn all<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a str> {
        self.0
            .iter()
            .filter(move |(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
    fn get(&self, name: &str) -> &str {
        self.0
            .iter()
            .find(|(key, _)| key == name)
            .map_or("", |(_, v)| v)
    }
    fn has(&self, name: &str) -> bool {
        self.0.iter().any(|(key, _)| key == name)
    }
    fn version(&self, m: &Meta) -> i64 {
        self.get("v")
            .parse()
            .ok()
            .filter(|v| (1..=m.head).contains(v))
            .unwrap_or(m.head)
    }
}

async fn read_body(req: Request, limit: usize, message: &str) -> ApiResult<Bytes> {
    timeout(Duration::from_secs(300), to_bytes(req.into_body(), limit))
        .await
        .map_err(|_| ApiError::new(StatusCode::REQUEST_TIMEOUT, "request timed out"))?
        .map_err(|_| ApiError::bad(message))
}

async fn parse<T: serde::de::DeserializeOwned>(
    req: Request,
    optional: bool,
    message: &str,
) -> ApiResult<T> {
    let bytes = read_body(req, 64 << 20, message).await?;
    let raw = if optional && bytes.iter().all(u8::is_ascii_whitespace) {
        b"{}".as_slice()
    } else {
        &bytes
    };
    serde_json::from_slice(raw).map_err(|_| ApiError::bad(message))
}

async fn headers(State(sv): State<App>, req: Request, next: Next) -> Response {
    let host = header(req.headers(), "host");
    if host.is_empty()
        || (host != sv.addr && Some(host) != sv.url.split_once("://").map(|(_, h)| h))
    {
        return (StatusCode::MISDIRECTED_REQUEST, "unknown host\n").into_response();
    }
    let path = req.uri().path();
    let api = path.starts_with("/api/");
    let shell = !api && !path.starts_with("/c/");
    let public = matches!(
        path,
        "/_/rt.js" | "/_/shot.js" | "/_/kit.css" | "/_/hanken.woff2"
    );
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert("x-content-type-options", "nosniff".parse().unwrap());
    h.insert("referrer-policy", "no-referrer".parse().unwrap());
    h.insert("x-canvi-build", BUILD.parse().unwrap());
    if shell {
        h.insert("cache-control", "no-cache".parse().unwrap());
        h.insert("etag", format!("\"{BUILD}\"").parse().unwrap());
    } else if api {
        h.insert("cache-control", "no-store".parse().unwrap());
    }
    if public {
        h.insert("access-control-allow-origin", "*".parse().unwrap());
    } else if !h.contains_key("cross-origin-resource-policy") {
        h.insert(
            "cross-origin-resource-policy",
            "same-origin".parse().unwrap(),
        );
    }
    res
}

fn router(sv: App) -> Router {
    Router::new()
        .route("/", get(shell))
        .route("/a/{id}", get(shell))
        .route("/_/{*path}", get(web))
        .route("/c/{token}/", get(content))
        .route("/c/{token}/{*path}", get(content))
        .route("/api/me", get(me))
        .route("/api/machines", get(machines))
        .route("/api/machines/heartbeat", post(heartbeat))
        .route("/api/a", get(list).post(create))
        .route("/api/a/{id}", get(artifact).patch(patch).delete(delete))
        .route("/api/a/{id}/v", get(versions).post(commit))
        .route("/api/a/{id}/f/{*path}", get(file))
        .route("/api/a/{id}/view", get(view))
        .route("/api/a/{id}/site.zip", get(site_zip))
        .route("/api/a/{id}/chat/", get(chat_list))
        .route("/api/a/{id}/chat/{*path}", get(chat_list))
        .route(
            "/api/a/{id}/d/{*path}",
            get(doc_get).put(doc_put).patch(doc_put).delete(doc_put),
        )
        .route("/api/events", get(events))
        .layer(middleware::from_fn_with_state(sv.clone(), headers))
        .with_state(sv)
}

fn mime(path: &str) -> String {
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    if mime.type_() == "text" {
        format!("{mime}; charset=utf-8")
    } else {
        mime.to_string()
    }
}

fn web_asset(path: &str, headers: HeaderMap) -> Response {
    let Some(data) = asset(&format!("web/{path}")) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let etag = format!("\"{BUILD}\"");
    if header(&headers, "if-none-match")
        .split(',')
        .any(|tag| tag.trim() == "*" || tag.trim().trim_start_matches("W/") == etag)
    {
        return StatusCode::NOT_MODIFIED.into_response();
    }
    ([("content-type", mime(path))], data).into_response()
}

async fn web(Path(path): Path<String>, headers: HeaderMap) -> Response {
    // Return source as plain text. It only runs inside a published page.
    if let Some(key) = path.strip_prefix("do/start/") {
        return match crate::starter::html(key) {
            Some(text) => text.into_response(),
            None => StatusCode::NOT_FOUND.into_response(),
        };
    }
    if path == "index.html" {
        return axum::response::Redirect::permanent("/_/").into_response();
    }
    web_asset(&path, headers)
}

async fn shell(headers: HeaderMap) -> Response {
    let mut res = web_asset("index.html", headers);
    res.headers_mut().insert("content-security-policy", "default-src 'self'; frame-src 'self' https://www.youtube-nocookie.com https://player.vimeo.com; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'".parse().unwrap());
    res
}

async fn me(State(sv): State<App>, u: User) -> Json<Value> {
    Json(json!({"login": u.login, "url": sv.url}))
}

async fn machines(State(sv): State<App>, u: User) -> Json<Vec<Value>> {
    Json(sv.machines.list(&u.login))
}

async fn heartbeat(State(sv): State<App>, u: User, req: Request) -> ApiResult<Json<Value>> {
    let body = read_body(req, 4096, "a machine heartbeat needs one plain host name").await?;
    sv.machines.heartbeat(&u.login, &body).map(Json)
}

fn show(sv: &Server, m: &Meta, login: &str, with_files: bool) -> Value {
    let rank = role(m, login);
    let mut item = json!(m);
    let fields = item.as_object_mut().unwrap();
    if rank < 5 {
        fields.remove("grants");
    }
    if rank < 4 {
        fields.remove("subs");
    }
    item["role"] = ROLES[rank].into();
    item["url"] = format!("{}/a/{}", sv.url, m.id).into();
    item["caps"] = Value::Null;
    if m.head > 0
        && let Ok((files, caps)) = sv.st.files(&m.id, m.head)
    {
        if !caps.is_empty() {
            item["caps"] = json!(caps);
        }
        if with_files && !files.is_empty() {
            item["files"] = json!(files);
        }
    }
    item
}

async fn artifact(State(sv): State<App>, mut a: Access<1>, uri: Uri) -> ApiResult<Json<Value>> {
    let query = Params::new(&uri);
    if query.has("v") {
        a.m.head = query
            .get("v")
            .parse::<i64>()
            .ok()
            .filter(|v| (1..=a.m.head).contains(v))
            .ok_or_else(|| ApiError::bad("invalid version"))?;
    }
    Ok(Json(show(&sv, &a.m, &a.user.login, true)))
}

fn search(st: &Store, m: &Meta, words: &[&str]) -> Option<String> {
    if words.is_empty() {
        return Some(String::new());
    }
    let name = format!("{}\n{}\n{}", m.title, m.folder, m.id).to_lowercase();
    let mut found = String::new();
    let mut content = None;
    for &word in words {
        if name.contains(word) {
            continue;
        }
        let (original, lower) = content.get_or_insert_with(|| st.text(&m.id));
        let i = lower.find(word)?;
        if found.is_empty() {
            let text = if original.len() == lower.len() {
                original.as_ref()
            } else {
                lower.as_ref()
            };
            let from = text.ceil_char_boundary(i.saturating_sub(60));
            let to = text.floor_char_boundary((i + word.len() + 90).min(text.len()));
            found = format!("…{}…", &text[from..to]);
        }
    }
    Some(found)
}

async fn list(State(sv): State<App>, user: User, uri: Uri) -> ApiResult<Json<Value>> {
    let q = Params::new(&uri);
    tokio::task::spawn_blocking(move || {
        let query = q.get("q").to_lowercase();
        let words = query.split_whitespace().collect::<Vec<_>>();
        let paged = q.has("limit");
        let mut kinds = BTreeMap::from([("page".to_string(), 0)]);
        let mut folders = BTreeMap::new();
        let mut archived = 0;
        let (mut named, mut said) = (Vec::new(), Vec::new());
        for m in sv.st.list() {
            if role(&m, &user.login) == 0 {
                continue;
            }
            let kind = if m.r#type.is_empty() {
                "page"
            } else {
                &m.r#type
            };
            if kind == "type" {
                kinds.entry(m.id.clone()).or_insert(0);
            } else if m.archived {
                archived += 1;
            } else {
                *kinds.entry(kind.to_string()).or_insert(0) += 1;
                if !m.folder.is_empty() {
                    *folders.entry(m.folder.clone()).or_insert(0) += 1;
                }
            }
            if (q.has("type") && kind != q.get("type"))
                || (!q.has("type") && paged && kind == "type")
                || (q.has("folder") && m.folder != q.get("folder"))
                || (m.archived != (q.get("archived") == "1")
                    && (words.is_empty() || q.has("archived")))
            {
                continue;
            }
            if let Some(found) = search(&sv.st, &m, &words) {
                if found.is_empty() {
                    named.push((m, found));
                } else {
                    said.push((m, found));
                }
            }
        }
        let total = named.len() + said.len();
        let (offset, limit) = if paged {
            (
                q.get("offset").parse().unwrap_or(0),
                q.get("limit").parse().unwrap_or(0),
            )
        } else {
            (0, total)
        };
        let items: Vec<_> = named
            .into_iter()
            .chain(said)
            .skip(offset)
            .take(limit)
            .map(|(m, found)| {
                let mut item = show(&sv, &m, &user.login, false);
                if !found.is_empty() {
                    item["found"] = found.into();
                }
                item
            })
            .collect();
        Json(if paged {
            json!({"items":items,"total":total,"kinds":kinds,"folders":folders,"archived":archived})
        } else {
            Value::Array(items)
        })
    })
    .await
    .map_err(ApiError::internal)
}

fn folder(value: &str) -> ApiResult<String> {
    let name = value.trim();
    if name.len() > 100 || name.chars().any(char::is_control) {
        return Err(ApiError::bad(
            "a folder is a name of one line, 100 characters at most",
        ));
    }
    Ok(name.to_owned())
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Create {
    #[serde(alias = "Title")]
    title: String,
    #[serde(alias = "Folder")]
    folder: String,
    #[serde(alias = "Type")]
    r#type: String,
}

async fn create(State(sv): State<App>, user: User, req: Request) -> ApiResult<Json<Value>> {
    let input: Create = parse(req, true, "bad JSON").await?;
    let mut m = Meta {
        title: if input.title.is_empty() {
            "Untitled".into()
        } else {
            input.title
        },
        folder: folder(&input.folder)?,
        owner: user.login.clone(),
        access: "private".into(),
        r#type: input.r#type,
        ..Meta::default()
    };
    let mut out = json!({});
    if !m.r#type.is_empty() {
        let t = sv
            .st
            .meta(&m.r#type)
            .ok()
            .filter(|t| t.r#type == "type" && t.head != 0 && role(t, &user.login) > 0)
            .ok_or_else(|| ApiError::bad(format!("unknown type {}", m.r#type)))?;
        if let Ok((files, _)) = sv.st.files(&t.id, t.head)
            && let Some(f) = files.get("SKILL.md")
            && let Ok(data) = std::fs::read_to_string(sv.st.blob_path(&f.hash))
        {
            out["instructions"] = data.into();
        }
    }
    sv.st.create(&mut m)?;
    if !m.r#type.is_empty() {
        sv.st.commit(
            &m.id,
            Commit {
                layer: format!("{}@0", m.r#type),
                by: user.login.clone(),
                actor: user.actor,
                msg: format!("Created from {}", m.r#type),
                ..Commit::default()
            },
        )?;
        m = sv.st.meta(&m.id)?;
    }
    out["artifact"] = show(&sv, &m, &user.login, false);
    Ok(Json(out))
}

#[derive(Deserialize)]
struct Patch {
    #[serde(alias = "Title")]
    title: Option<String>,
    #[serde(alias = "Access")]
    access: Option<String>,
    #[serde(alias = "Grants")]
    grants: Option<BTreeMap<String, Option<String>>>,
    #[serde(alias = "Folder")]
    folder: Option<String>,
    #[serde(alias = "Archived")]
    archived: Option<bool>,
}

async fn patch(State(sv): State<App>, a: Access<4>, req: Request) -> ApiResult<Json<Value>> {
    let change: Patch = parse(req, false, "bad JSON").await?;
    let owner_only = change.access.is_some()
        || change.grants.is_some()
        || change.folder.is_some()
        || change.archived.is_some();
    if owner_only && a.role < 5 {
        return Err(ApiError::forbidden(
            "only the owner changes sharing, or where this is kept",
        ));
    }
    let new_folder = change.folder.as_deref().map(folder).transpose()?;
    if !matches!(change.access.as_deref(), None | Some("private" | "tailnet")) {
        return Err(ApiError::bad("access is private or tailnet"));
    }
    let grants = change.grants.unwrap_or_default();
    if grants
        .values()
        .flatten()
        .any(|g| !ROLES[1..5].contains(&g.as_str()))
    {
        return Err(ApiError::bad("role is view, comment, interact or edit"));
    }
    let m = sv.st.update(&a.m.id, &a.user.login, owner_only, |m| {
        if let Some(title) = change.title {
            m.title = title;
        }
        if let Some(access) = change.access {
            m.access = access;
        }
        if let Some(folder) = new_folder {
            m.folder = folder;
        }
        if let Some(archived) = change.archived {
            m.archived = archived;
        }
        for (who, grant) in grants {
            if let Some(grant) = grant {
                m.grants.insert(who, grant);
            } else {
                m.grants.remove(&who);
            }
        }
    })?;
    Ok(Json(show(&sv, &m, &a.user.login, false)))
}

async fn delete(State(sv): State<App>, a: Access<5>) -> ApiResult<Json<Value>> {
    sv.st.delete(&a.m.id, &a.user.login)?;
    Ok(Json(json!({"deleted":true})))
}

async fn versions(State(sv): State<App>, a: Access<1>) -> Json<Vec<Value>> {
    Json(
        (1..=a.m.head)
            .rev()
            .filter_map(|n| {
                let mut version = sv.st.version(&a.m.id, n).ok()?;
                version.files.clear();
                if a.role < 4 {
                    version.actor.clear();
                }
                let mut data = json!(version);
                data["files"] = Value::Null;
                Some(data)
            })
            .collect(),
    )
}

fn clean(path: &str) -> Option<&str> {
    let path = path.strip_prefix("./").unwrap_or(path);
    safe_path(path).then_some(path)
}

#[derive(Default, Deserialize)]
struct Upload {
    title: Option<String>,
    folder: Option<String>,
    #[serde(alias = "Files")]
    files: Option<BTreeMap<String, Value>>,
}

fn copy_files(sv: &Server, cm: &mut Commit, q: &Params) -> ApiResult<()> {
    for spec in q.all("copy") {
        let bad = || ApiError::bad(format!("bad copy {spec}"));
        let (dst, src) = spec.split_once('=').ok_or_else(bad)?;
        let dst = clean(dst).ok_or_else(bad)?;
        let (refspec, path) = src.split_once(':').ok_or_else(bad)?;
        let (id, pin) = refspec
            .split_once('@')
            .map_or((refspec, None), |(id, n)| (id, Some(n)));
        let m = sv
            .st
            .meta(id)
            .ok()
            .filter(|m| role(m, &cm.by) > 0)
            .ok_or_else(bad)?;
        let n = pin.map_or(m.head, |v| v.parse().unwrap_or(0));
        let file = sv
            .st
            .files(id, n)
            .ok()
            .and_then(|(mut files, _)| files.remove(path))
            .ok_or_else(|| ApiError::bad(format!("nothing to copy at {src}")))?;
        cm.copied_from.insert(id.into());
        cm.put.insert(dst.into(), file);
    }
    Ok(())
}

fn add_files(st: &Store, cm: &mut Commit, input: Upload) -> ApiResult<()> {
    cm.title = input.title;
    cm.folder = input.folder.as_deref().map(folder).transpose()?;
    for (name, value) in input.files.unwrap_or_default() {
        let path =
            clean(&name).ok_or_else(|| ApiError::bad(format!("invalid: unsafe path {name}")))?;
        let invalid = || {
            ApiError::bad(format!(
                "invalid: {name} must be a string, {{\"base64\": ...}} or null"
            ))
        };
        let bytes = match value {
            Value::Null => {
                cm.rm.push(path.into());
                continue;
            }
            Value::String(text) => text.into_bytes(),
            Value::Object(obj) => {
                let data = obj
                    .get("base64")
                    .or_else(|| obj.get("Base64"))
                    .and_then(Value::as_str)
                    .ok_or_else(invalid)?;
                STANDARD.decode(data).map_err(|_| invalid())?
            }
            _ => return Err(invalid()),
        };
        cm.put.insert(path.into(), st.put_blob(&bytes)?);
    }
    Ok(())
}

async fn commit(State(sv): State<App>, a: Access<4>, req: Request) -> ApiResult<Json<Value>> {
    let q = Params::new(req.uri());
    let mut cm = Commit {
        base: if q.get("force") == "1" {
            -1
        } else {
            q.get("base")
                .parse()
                .map_err(|_| ApiError::bad("base (the version you last saw) is required"))?
        },
        keep: q.get("keep") != "0",
        rm: q
            .all("rm")
            .map(|p| {
                clean(p)
                    .map(String::from)
                    .ok_or_else(|| ApiError::bad(format!("unsafe path {p}")))
            })
            .collect::<ApiResult<_>>()?,
        caps: q.has("caps").then(|| {
            q.get("caps")
                .split(',')
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        }),
        msg: q.get("msg").into(),
        by: a.user.login,
        actor: a.user.actor,
        ..Commit::default()
    };
    if q.has("from") {
        let n = q
            .get("from")
            .parse::<i64>()
            .ok()
            .filter(|v| *v > 0)
            .ok_or_else(|| ApiError::bad("invalid version"))?;
        cm.keep = false;
        let selected = sv.st.version(&a.m.id, n)?;
        cm.put = selected.files;
        // Explicit caps (including an empty override) take precedence.
        cm.caps.get_or_insert(selected.caps);
    }
    copy_files(&sv, &mut cm, &q)?;
    let body = read_body(req, 64 << 20, "invalid: bad JSON body").await?;
    tokio::task::spawn_blocking(move || {
        let input = if body.iter().all(u8::is_ascii_whitespace) {
            Upload::default()
        } else {
            serde_json::from_slice(&body).map_err(|_| ApiError::bad("invalid: bad JSON body"))?
        };
        add_files(&sv.st, &mut cm, input)?;
        if !matches!(a.m.r#type.as_str(), "" | "type") {
            let (live, _) = sv.st.files(&a.m.id, a.m.head)?;
            // Unchanged editor files may appear in a full snapshot. Never
            // override those files, or drop unchanged project files on restore.
            cm.put.retain(|path, f| {
                live.get(path) != Some(f) || (!cm.keep && path.starts_with("project/"))
            });
            if let Some(path) = cm.put.keys().find(|p| !p.starts_with("project/")) {
                return Err(ApiError::bad(format!(
                    "this is a {} artifact: write only under project/ (got {path})",
                    a.m.r#type
                )));
            }
        }
        match sv.st.commit(&a.m.id, cm) {
            Ok(v) => Ok(Json(
                json!({"version":v,"url":format!("{}/a/{}",sv.url,a.m.id)}),
            )),
            Err(StoreError::Conflict(n)) => {
                let v = sv.st.version(&a.m.id, n).unwrap_or_default();
                Err(ApiError(
                    StatusCode::CONFLICT,
                    json!({"error":"conflict","head":n,"by":v.by,"actor":v.actor,"time":v.time}),
                ))
            }
            Err(err) => Err(err.into()),
        }
    })
    .await
    .map_err(ApiError::internal)?
}

async fn file(State(sv): State<App>, a: Access<1>, uri: Uri) -> ApiResult {
    let n = Params::new(&uri).version(&a.m);
    let (files, _) = sv.st.files(&a.m.id, n)?;
    let f = files.get(&a.path).ok_or_else(ApiError::missing)?;
    let body = tokio::fs::read(sv.st.blob_path(&f.hash))
        .await
        .map_err(|_| ApiError::missing())?;
    Ok((
        [
            ("content-type", "application/octet-stream"),
            ("content-disposition", "attachment"),
            ("content-security-policy", "sandbox; default-src 'none'"),
        ],
        body,
    )
        .into_response())
}

async fn view(State(sv): State<App>, a: Access<1>, uri: Uri) -> Json<Value> {
    let n = Params::new(&uri).version(&a.m);
    let pin = if n == a.m.head { 0 } else { n };
    let (_, caps) = sv.st.files(&a.m.id, n).unwrap_or_default();
    let token = sv.st.sign(&a.m.id, pin, Duration::from_secs(86400));
    Json(
        json!({"v":n, "head":a.m.head, "caps":(!caps.is_empty()).then_some(caps), "src":format!("/c/{token}/index.html")}),
    )
}

async fn site_zip(State(sv): State<App>, a: Access<1>, uri: Uri) -> ApiResult {
    let n = Params::new(&uri).version(&a.m);
    tokio::task::spawn_blocking(move || site::export(&sv.st, &a.m, n, &sv.url))
        .await
        .map_err(ApiError::internal)?
}

fn content_policy(url: &str, token: &str, typed: bool) -> String {
    let own = format!("{url}/c/{token}/");
    let inline = if typed { "" } else { "'unsafe-inline' " };
    format!(
        "sandbox allow-scripts allow-forms allow-modals allow-downloads; default-src 'none'; \
        script-src {inline}{own} {url}/_/rt.js {url}/_/shot.js https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://cdn.tailwindcss.com https://code.jquery.com; \
        style-src 'unsafe-inline' {own} {url}/_/kit.css https://fonts.googleapis.com; font-src data: {own} {url}/_/hanken.woff2 https://fonts.gstatic.com; \
        img-src data: blob: {own}; media-src data: blob: {own}; connect-src {own} {url}/_/kit.css {url}/_/hanken.woff2 https://fonts.googleapis.com https://fonts.gstatic.com; \
        frame-src https://www.youtube-nocookie.com https://player.vimeo.com; form-action 'none'; webrtc 'block'; base-uri {own}; frame-ancestors {url}"
    )
}

#[derive(Deserialize)]
struct ContentPath {
    token: String,
    #[serde(default)]
    path: String,
}

async fn content(
    State(sv): State<App>,
    Path(params): Path<ContentPath>,
    headers: HeaderMap,
) -> Response {
    let missing = || (StatusCode::NOT_FOUND, "not found\n").into_response();
    let Some((id, pin)) = sv.st.verify(&params.token) else {
        return missing();
    };
    let login = identity(&sv, &headers);
    let Ok(m) = sv.st.meta(&id) else {
        return missing();
    };
    if login.is_empty() || role(&m, login) == 0 {
        return missing();
    }
    let n = if pin == 0 { m.head } else { pin };
    let path = if params.path.is_empty() {
        "index.html"
    } else {
        &params.path
    };
    // A new, empty project is readable as an HTTP 404 from the opaque frame.
    let absent = || ([("access-control-allow-origin", "*")], missing()).into_response();
    let Ok((files, _)) = sv.st.files(&id, n) else {
        return absent();
    };
    let Some(f) = files.get(path) else {
        return absent();
    };
    let Ok(mut bytes) = tokio::fs::read(sv.st.blob_path(&f.hash)).await else {
        return absent();
    };
    let typed = !m.r#type.is_empty();
    let inert = typed && path.starts_with("project/");
    let policy = if inert {
        "sandbox; default-src 'none'; style-src 'unsafe-inline'".into()
    } else {
        content_policy(&sv.url, &params.token, typed)
    };
    let ct = mime(path);
    if !inert
        && ct.starts_with("text/html")
        && matches!(header(&headers, "sec-fetch-dest"), "document" | "iframe")
    {
        let mut page = format!(
            "<!doctype html><script src=\"{}/_/rt.js\"></script>",
            sv.url
        )
        .into_bytes();
        page.append(&mut bytes);
        bytes = page;
    }
    (
        [
            ("content-type", ct.as_str()),
            ("content-security-policy", &policy),
            ("access-control-allow-origin", "*"),
            ("cross-origin-resource-policy", "cross-origin"),
            ("cache-control", "no-store"),
        ],
        bytes,
    )
        .into_response()
}

fn chat_path(path: &str) -> bool {
    path == "_chats" || path.starts_with("_chats/")
}

fn read_doc(st: &Store, m: &Meta, user: &User, rank: usize, raw: &str) -> ApiResult {
    let path = clean(raw.strip_suffix('/').unwrap_or(raw)).ok_or_else(ApiError::missing)?;
    if rank < doc_rule(path, &user.login).0 {
        return Err(ApiError::missing());
    }
    let private_chat = chat_path(path);
    if raw.ends_with('/') {
        let mut docs = st.list_docs(&m.id, path);
        if private_chat {
            docs.retain(|d| chat::visible(&d.data, &user.login));
        }
        return Ok(Json(docs).into_response());
    }
    let doc = st.get_doc(&m.id, path).map_err(|_| ApiError::missing())?;
    if private_chat && !chat::visible(&doc.data, &user.login) {
        return Err(ApiError::missing());
    }
    Ok(Json(doc).into_response())
}

async fn chat_list(State(sv): State<App>, a: Access<4>) -> ApiResult {
    let path = a.path.strip_prefix("_chats/").unwrap_or(&a.path);
    read_doc(&sv.st, &a.m, &a.user, a.role, &format!("_chats/{path}"))
}

async fn doc_get(State(sv): State<App>, a: Access<1>) -> ApiResult {
    read_doc(&sv.st, &a.m, &a.user, a.role, &a.path)
}

// Check the entire record, including exact key spelling, after merging PATCH.
// The anchor and the author, text and agent flag of past messages are fixed.
fn check_comment(
    login: &str,
    rank: usize,
    old: Option<&Value>,
    new: Option<&Value>,
) -> Result<(), StoreError> {
    let invalid = |msg: &str| StoreError::Invalid(msg.into());
    let prev = old.unwrap_or(&Value::Null);
    let next = new.unwrap_or(&Value::Null);
    let agent = |v: &Value| v["agent"].as_str().unwrap_or("").to_owned();
    if rank < 4 && (new.is_none() || agent(prev) != agent(next) || prev["agent"] == "requested") {
        return Err(invalid(
            "only an editor sends a thread to the agent or deletes it",
        ));
    }
    if new.is_none() {
        return Ok(());
    }
    let shape = || invalid("a thread is {anchor, msgs, resolved, agent}");
    let fields = next.as_object().ok_or_else(shape)?;
    let messages = next["msgs"]
        .as_array()
        .filter(|m| !m.is_empty())
        .ok_or_else(shape)?;
    if fields
        .keys()
        .any(|k| !matches!(k.as_str(), "anchor" | "msgs" | "resolved" | "agent"))
        || !(next["anchor"].is_object() || next["anchor"].is_null())
        || !(next["resolved"].is_boolean() || next["resolved"].is_null())
        || !(next["agent"].is_null()
            || matches!(
                next["agent"].as_str(),
                Some("" | "requested" | "delivered" | "failed")
            ))
    {
        return Err(shape());
    }
    let was = prev["msgs"].as_array().map_or(&[][..], |v| v.as_slice());
    if messages.len() < was.len() || (old.is_some() && prev["anchor"] != next["anchor"]) {
        return Err(invalid("a thread only grows"));
    }
    for (i, msg) in messages.iter().enumerate() {
        let bad_message = || invalid("a message is {by, text, time, agent}");
        if msg
            .as_object()
            .ok_or_else(bad_message)?
            .iter()
            .any(|(key, value)| match key.as_str() {
                "agent" => !value.is_boolean(),
                "by" | "text" | "time" => value.as_str().is_none_or(str::is_empty),
                _ => true,
            })
        {
            return Err(bad_message());
        }
        if let Some(old) = was.get(i) {
            if msg["by"] != old["by"]
                || msg["text"] != old["text"]
                || (msg["agent"] == true) != (old["agent"] == true)
            {
                return Err(invalid("a message cannot be changed once sent"));
            }
        } else if msg["by"] != login || msg["text"].as_str().is_none_or(str::is_empty) {
            return Err(invalid("a message is signed with your own login"));
        }
    }
    Ok(())
}

async fn doc_put(State(sv): State<App>, a: Access<1>, req: Request) -> ApiResult {
    let path = clean(&a.path)
        .filter(|p| a.role >= doc_rule(p, &a.user.login).1)
        .ok_or_else(|| {
            ApiError::forbidden(format!("your role does not allow writing {}", a.path))
        })?;
    let ifv = match header(req.headers(), "if-match") {
        "" => -1,
        value => value.parse().unwrap_or(0),
    };
    let merge = req.method() == Method::PATCH;
    let data = if req.method() == Method::DELETE {
        None
    } else {
        let message = "body must be JSON under 1 MB";
        let bytes = read_body(req, MAX_DOC, message).await?;
        Some(serde_json::from_slice(&bytes).map_err(|_| ApiError::bad(message))?)
    };
    let check = |rank, old: Option<&Value>, new: Option<&Value>| {
        if chat_path(path) {
            chat::check(&a.user, old, new)
        } else if path.starts_with("_comments/") {
            check_comment(&a.user.login, rank, old, new)
        } else {
            Ok(())
        }
    };
    match sv
        .st
        .put_doc(&a.m.id, path, data, ifv, merge, &a.user.login, check)
    {
        Ok(doc) => Ok(Json(doc).into_response()),
        Err(StoreError::Conflict(v)) => Err(ApiError(
            StatusCode::CONFLICT,
            json!({"error":"conflict","v":v}),
        )),
        Err(err) => Err(err.into()),
    }
}

// Recheck access at delivery time. Replay reports current state only. An
// obsolete document or a document removed before a grant never crosses it.
fn frame(
    st: &Store,
    login: &str,
    only: &str,
    mut event: Arc<Event>,
    replay: bool,
) -> Option<String> {
    if !only.is_empty() && event.a != only {
        return None;
    }
    let m = if event.r#type == "delete" {
        Arc::make_mut(&mut event).was.take()?
    } else {
        st.meta(&event.a).ok()?
    };
    let rank = role(&m, login);
    if rank == 0 {
        return None;
    }
    if event.r#type == "doc" {
        let d = &event.data;
        let path = d["path"].as_str()?;
        if rank < doc_rule(path, login).0 || (chat_path(path) && !chat::visible(&d["data"], login))
        {
            return None;
        }
        if replay {
            match st.get_doc(&event.a, path) {
                Ok(current) if d["v"] == current.v && d["data"] == current.data => (),
                Err(StoreError::NotFound) if d["deleted"] == true => (),
                _ => return None,
            }
        }
    }
    // Never expose the old access list, including when replaying a malformed record.
    if event.was.is_some() {
        return None;
    }
    let data = serde_json::to_string(event.as_ref()).ok()?;
    let id = if event.seq > 0 {
        format!("id: {}\n", event.seq)
    } else {
        String::new()
    };
    Some(format!("{id}data: {data}\n\n"))
}

async fn events(State(sv): State<App>, user: User, uri: Uri, headers: HeaderMap) -> Response {
    let q = Params::new(&uri);
    let since = header(&headers, "last-event-id")
        .parse()
        .or_else(|_| q.get("since").parse())
        .unwrap_or(-1);
    let only = q.get("a").to_owned();
    let here = if q.has("here")
        && header(&headers, "sec-fetch-site") == "same-origin"
        && sv.st.meta(&only).is_ok_and(|m| role(&m, &user.login) > 0)
    {
        format!("{only}/{}", user.login)
    } else {
        String::new()
    };
    let (backlog, mut sub) = sv.st.subscribe(since, &here);
    let stream = async_stream::stream! {
        let mut buf = String::from(": ready\n\n");
        for event in backlog {
            if let Some(data) = frame(&sv.st, &user.login, &only, event, true) {
                buf.push_str(&data);
                if buf.len() >= 16 << 10 { yield Ok::<_,Infallible>(std::mem::take(&mut buf)); }
            }
        }
        if !buf.is_empty() { yield Ok(buf); }
        let mut tick = tokio::time::interval(Duration::from_secs(25));
        tick.tick().await;
        loop {
            tokio::select! {
                event = sub.recv() => {
                    let Some(event) = event else { break; };
                    if let Some(data) = frame(&sv.st, &user.login, &only, event, false) { yield Ok(data); }
                }
                _ = tick.tick() => yield Ok(": ping\n\n".to_owned()),
            }
        }
    };
    (
        [("content-type", "text/event-stream")],
        Body::from_stream(stream),
    )
        .into_response()
}

fn seed_types(st: &Store) -> anyhow::Result<()> {
    let mut groups = BTreeMap::new();
    for path in asset_paths("types/") {
        if let Some((id, name)) = path[6..].split_once('/') {
            groups
                .entry(id)
                .or_insert_with(Vec::new)
                .push((name, asset(path).unwrap()));
        }
    }
    for (id, entries) in groups {
        let mut put = BTreeMap::new();
        let mut layer = String::new();
        for (name, bytes) in entries {
            if name == "base" {
                layer = format!("{}@0", std::str::from_utf8(bytes)?.trim());
            } else {
                put.insert(name.to_owned(), st.put_blob(bytes)?);
            }
        }
        let m = match st.meta(id) {
            Ok(m) => m,
            Err(StoreError::NotFound) => {
                let mut title = id.to_owned();
                title[..1].make_ascii_uppercase();
                let mut m = Meta {
                    id: id.into(),
                    title,
                    owner: "canvi".into(),
                    access: "tailnet".into(),
                    r#type: "type".into(),
                    ..Meta::default()
                };
                st.create(&mut m)?;
                m
            }
            Err(err) => return Err(err.into()),
        };
        if !st
            .version(id, m.head)
            .is_ok_and(|old| old.base == layer && old.files == put)
        {
            st.commit(
                id,
                Commit {
                    base: -1,
                    put,
                    layer,
                    caps: Some(vec!["artifact".into(), "db".into(), "user".into()]),
                    by: "canvi".into(),
                    msg: "Built-in type".into(),
                    ..Commit::default()
                },
            )?;
        }
    }
    Ok(())
}

#[tokio::main]
pub async fn serve(dir: &str, addr: &str, url: &str, dev: &str) -> anyhow::Result<()> {
    let bind = addr.parse::<SocketAddr>().ok().filter(|s| s.ip().is_loopback())
        .ok_or_else(|| anyhow::anyhow!("listen on a loopback address and put 'tailscale serve' in front: identity comes from its headers"))?;
    let st = Store::open(dir)?;
    seed_types(&st)?;
    let url = url.trim_end_matches('/');
    let app = router(Arc::new(Server {
        st,
        addr: addr.into(),
        url: url.into(),
        dev: dev.into(),
        machines: chat::Machines::default(),
    }));
    let listener = tokio::net::TcpListener::bind(bind).await?;
    eprintln!("canvi: serving {url} on {addr} (data in {dir})");
    loop {
        let (socket, _) = listener.accept().await?;
        let service = TowerToHyperService::new(app.clone());
        tokio::spawn(async move {
            let _ = socket.set_nodelay(true);
            // Hyper also reads to detect disconnects during a response. A
            // socket-wide read timeout would close healthy event streams.
            let io = TokioIo::new(socket);
            let _ = hyper::server::conn::http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(10))
                .serve_connection(io, service)
                .await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::service::Service;

    async fn request(app: &Router, user: &str, method: &str, path: &str, body: Value) -> Response {
        let req = Request::builder()
            .method(method)
            .uri(path)
            .header("host", "canvi.test")
            .header("tailscale-user-login", user)
            .header("x-canvi", "1")
            .body(Body::from(body.to_string()))
            .unwrap();
        TowerToHyperService::new(app.clone())
            .call(req)
            .await
            .unwrap()
    }

    async fn json_body(res: Response) -> Value {
        assert_eq!(res.status(), StatusCode::OK);
        serde_json::from_slice(&to_bytes(res.into_body(), MAX_DOC).await.unwrap()).unwrap()
    }

    fn test_server(temp: &tempfile::TempDir) -> App {
        Arc::new(Server {
            st: Store::open(temp.path().to_str().unwrap()).unwrap(),
            addr: "127.0.0.1:8080".into(),
            url: "https://canvi.test".into(),
            dev: String::new(),
            machines: chat::Machines::default(),
        })
    }

    #[tokio::test]
    async fn chat_reserves_space_for_the_delivery_receipt_on_create_and_patch() {
        let temp = tempfile::tempdir().unwrap();
        let app = router(test_server(&temp));
        let new = json_body(request(&app, "me", "POST", "/api/a", json!({})).await).await;
        let path = format!(
            "/api/a/{}/d/_chats/s",
            new["artifact"]["id"].as_str().unwrap()
        );
        let msg = json!({"by":"me","time":"2026-12-23T08:00:00Z","text":"x".repeat(100_000)});
        let mut chat = json!({"owner":"me","host":"box","title":"Chat","agent":"requested","msgs":vec![msg;11]});
        chat["msgs"][10]["text"] = json!("");
        chat["msgs"][10]["text"] = json!("a".repeat(MAX_DOC - 1 - chat.to_string().len()));
        assert_eq!(chat.to_string().len(), MAX_DOC - 1);
        assert_eq!(
            request(&app, "me", "PUT", &path, chat.clone())
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        let mut short = chat.clone();
        short["msgs"].as_array_mut().unwrap().pop();
        assert_eq!(
            request(&app, "me", "PUT", &path, short).await.status(),
            StatusCode::OK
        );
        assert_eq!(
            request(&app, "me", "PATCH", &path, json!({"msgs":chat["msgs"]}))
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn revoked_during_upload_cannot_mutate_or_append_an_event() {
        for (method, suffix, body) in [
            ("POST", "/v?base=0", json!({"files":{"file":"no"}})),
            ("PUT", "/d/rows/a", json!({"value":1})),
            ("PATCH", "", json!({"title":"no"})),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let state = test_server(&tmp);
            state
                .st
                .create(&mut Meta {
                    id: "test".into(),
                    owner: "owner".into(),
                    grants: BTreeMap::from([("guest".into(), "edit".into())]),
                    ..Meta::default()
                })
                .unwrap();
            let app = router(state.clone());
            // Axum polls the body after extracting Access. Revoke at that exact boundary.
            let revoke = app.clone();
            let stream = async_stream::stream! {
                let res = request(&revoke, "owner", "PATCH", "/api/a/test",
                    json!({"grants":{"guest":null}})).await;
                assert_eq!(res.status(), StatusCode::OK);
                yield Ok::<_, Infallible>(Bytes::from(body.to_string()));
            };
            let req = Request::builder()
                .method(method)
                .uri(format!("/api/a/test{suffix}"))
                .header("host", "canvi.test")
                .header("tailscale-user-login", "guest")
                .header("x-canvi", "1")
                .body(Body::from_stream(stream))
                .unwrap();
            let res = TowerToHyperService::new(app).call(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "{method} {suffix}");
            let m = state.st.meta("test").unwrap();
            assert!(m.grants.is_empty() && m.title.is_empty() && m.head == 0);
            assert!(state.st.get_doc("test", "rows/a").is_err());
            assert!(state.st.subscribe(2, "").0.is_empty());
        }
    }

    #[tokio::test]
    async fn oversized_titles_never_enter_the_event_stream() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_server(&temp);
        let app = router(state.clone());
        state
            .st
            .create(&mut Meta {
                id: "test".into(),
                owner: "owner".into(),
                ..Meta::default()
            })
            .unwrap();
        for (method, path) in [
            ("POST", "/api/a"),
            ("PATCH", "/api/a/test"),
            ("POST", "/api/a/test/v?base=0"),
        ] {
            let res = request(
                &app,
                "owner",
                method,
                path,
                json!({"title":"x".repeat(65537)}),
            )
            .await;
            assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        }
        assert!(state.st.subscribe(1, "").0.is_empty());
    }

    #[tokio::test]
    async fn content_and_replay_follow_current_permissions() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_server(&temp);
        let app = router(state.clone());
        let new = json_body(request(&app, "owner", "POST", "/api/a", json!({})).await).await;
        let id = new["artifact"]["id"].as_str().unwrap();
        let api = format!("/api/a/{id}");
        let owner = |method: &str, suffix: &str, body: Value| {
            let path = format!("{api}{suffix}");
            let app = app.clone();
            let method = method.to_owned();
            async move { json_body(request(&app, "owner", &method, &path, body).await).await }
        };
        owner("POST", "/v?base=0", json!({"files":{"index.html":"hello"}})).await;
        owner("PUT", "/d/rows/a", json!({"text":"old"})).await;
        owner("PUT", "/d/rows/a", json!({"text":"current"})).await;
        owner(
            "PUT",
            "/d/users/owner/private",
            json!({"owner":"guest","text":"private"}),
        )
        .await;
        owner(
            "PUT",
            "/d/_chats/session",
            json!({"owner":"owner","host":"box","agent":"requested","title":"Chat",
            "msgs":[{"by":"owner","text":"private","time":"2026-01-01T00:00:00Z"}]}),
        )
        .await;
        owner("PATCH", "", json!({"grants":{"guest":"edit"}})).await;
        let guest = |path: String| {
            let app = app.clone();
            async move { request(&app, "guest", "GET", &path, Value::Null).await }
        };
        let view = json_body(guest(format!("{api}/view")).await).await;
        let link = view["src"].as_str().unwrap().to_owned();
        assert_eq!(guest(link.clone()).await.status(), StatusCode::OK);
        assert_eq!(
            json_body(guest(format!("{api}/chat/")).await).await,
            json!([])
        );
        for suffix in [
            "d/_chats/session",
            "chat/session",
            "chat/users/owner/private",
            "d/users/owner/private",
            "d/Users/owner/private",
            "d/_Chats/session",
        ] {
            assert_eq!(
                guest(format!("{api}/{suffix}")).await.status(),
                StatusCode::NOT_FOUND
            );
        }
        let replay = || {
            state
                .st
                .subscribe(0, "")
                .0
                .into_iter()
                .filter_map(|e| frame(&state.st, "guest", id, e, true))
                .collect::<String>()
        };
        let visible = replay();
        assert!(visible.contains("current"));
        assert!(!visible.contains("old") && !visible.contains("private"));
        owner("PATCH", "", json!({"grants":{"guest":null}})).await;
        assert_eq!(guest(link).await.status(), StatusCode::NOT_FOUND);
        assert!(replay().is_empty());
    }

    #[tokio::test]
    async fn streaming_uses_last_event_id_and_presence_never_moves_it() {
        use hyper::body::Body as _;
        let temp = tempfile::tempdir().unwrap();
        let state = test_server(&temp);
        let app = router(state.clone());
        let st = &state.st;
        let mut m = Meta {
            id: "mine".into(),
            owner: "owner".into(),
            ..Meta::default()
        };
        st.create(&mut m).unwrap();
        st.update("mine", "owner", false, |m| m.title = "before".into())
            .unwrap();
        st.update("mine", "owner", false, |m| m.title = "after".into())
            .unwrap();
        st.create(&mut Meta {
            id: "other".into(),
            owner: "owner".into(),
            ..Meta::default()
        })
        .unwrap();
        let req = Request::builder()
            .uri("/api/events?a=mine&since=0&here")
            .header("host", "canvi.test")
            .header("tailscale-user-login", "owner")
            .header("sec-fetch-site", "same-origin")
            .header("last-event-id", "2")
            .body(Body::empty())
            .unwrap();
        let res = TowerToHyperService::new(app).call(req).await.unwrap();
        assert_eq!(res.headers()["content-type"], "text/event-stream");
        let mut stream = Box::pin(res.into_body());
        let mut read = async || {
            let bytes = timeout(
                Duration::from_secs(1),
                std::future::poll_fn(|cx| stream.as_mut().poll_frame(cx)),
            )
            .await
            .unwrap()
            .unwrap()
            .unwrap();
            String::from_utf8(bytes.into_data().unwrap().to_vec()).unwrap()
        };
        let replay = read().await;
        assert!(replay.starts_with(": ready\n\nid: 3\ndata: {\"seq\":3,"));
        assert!(
            replay.contains("after") && !replay.contains("before") && !replay.contains("other")
        );
        let here = read().await;
        assert!(here.starts_with("data: ") && here.contains("\"type\":\"here\""));
        st.update("mine", "owner", false, |m| m.title = "live".into())
            .unwrap();
        let live = read().await;
        assert!(live.starts_with("id: 5\n") && live.contains("live"));
    }

    #[tokio::test]
    async fn role_thresholds_apply_to_http_writes() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_server(&temp);
        let app = router(state.clone());
        let mut m = Meta {
            id: "mine".into(),
            owner: "owner".into(),
            ..Meta::default()
        };
        for name in &ROLES[1..5] {
            m.grants.insert(name.to_string(), name.to_string());
        }
        state.st.create(&mut m).unwrap();
        for (rank, login) in ROLES.iter().enumerate().skip(1) {
            for (min, verb, suffix, body) in [
                (1, "PUT", format!("/d/users/{login}/prefs"), json!({})),
                (
                    2,
                    "PUT",
                    format!("/d/_comments/{login}"),
                    json!({"msgs":[{"by":login,"text":"test"}]}),
                ),
                (3, "PUT", "/d/rows/r".into(), json!({})),
                (4, "PATCH", String::new(), json!({"title":"updated"})),
                (4, "POST", "/v?force=1".into(), json!({})),
                (5, "PATCH", String::new(), json!({"archived":true})),
            ] {
                let path = format!("/api/a/mine{suffix}");
                let status = request(&app, login, verb, &path, body).await.status();
                assert_eq!(
                    status,
                    if rank >= min {
                        StatusCode::OK
                    } else {
                        StatusCode::FORBIDDEN
                    },
                    "{login} {verb} {path}"
                );
            }
        }
    }
}
