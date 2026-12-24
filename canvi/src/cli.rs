//! The CLI talks to the same HTTP API as the browser. Only the local setup
//! commands, backup script and server can run without a configured URL.
mod export;
mod node;
mod publish;

use std::{
    collections::BTreeMap,
    env, fmt, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use reqwest::{
    Method,
    blocking::{Client as Http, RequestBuilder},
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use url::{Host, Url};

use crate::{
    asset,
    store::{Doc, File, Meta, new_id, safe_path, valid_name},
};

const USAGE: &str = r#"
canvi: publish pages to the tailnet canvas, and work with them

  publish <file|dir> [--id ID] [--title T] [--folder F] [--msg M] [--caps db,user,artifact]
          [--file dest=src]... [--copy dest=ID[@N]:path]... [--rm path]... [--replace] [--force]
  edit <id> <path> --old TEXT --new TEXT [--all]     change text in one file
  do [starter]                                    list Do templates or print editable HTML
  new <type> --title T [--folder F]                 create from a type (see: canvi ls --types)
  get <id> [path] [--v N] [--dir DIR]               show, print one file, or pull all files
  ls [--q WORDS] [--folder F] [--archived] [--types]   list, or find by name and by what a page says
  mv <id> <folder>      archive <id> [--undo]       file in a folder ("" for none), or put away
  log <id>      restore <id> <n>      rm <id> --yes
  share <id> [--access private|tailnet] [--grant login=role]... [--revoke login]...
  doc ls|get|set|update|rm <id> <path> [json] [--if N]
  doc load <id> <collection> <file.json>            write many: {"docId": {...}, ...}
  site export <id> --dir DIR                        download a static site ready for any static host
  site github <id> --repo OWNER/REPO [--branch gh-pages] [--cname DOMAIN]
  backup [copy|list] [MACHINE...]                   copy the canvas backup to your tailnet machines
  backup restore MACHINE BACKUP                     restore beside the live data, never over it
  chat ls|reply <id> <session> [text]               read a machine chat, or answer it from its agent
  comment ls|add|reply|resolve|send <id> [thread] [text] [--on "quoted text"]
  events [--a ID] [--since N]                       stream the event log as JSON lines
  node [--project DIR]                            deliver comments and machine-chat prompts here
  skill [deploy]                                    print how an agent should use canvi, or set it up
  doctor                                            check this machine's wiring
  serve [--data DIR] [--addr 127.0.0.1:7070] [--url URL] [--dev-user NAME]

The server address comes from CANVI_URL or ~/.config/canvi/url.
"#;

#[derive(Default)]
struct Args<'a> {
    pos: Vec<&'a str>,
    flags: BTreeMap<&'a str, Vec<&'a str>>,
}

impl<'a> Args<'a> {
    fn parse(args: &'a [String]) -> Self {
        let mut out = Self::default();
        let mut args = args.iter().map(String::as_str);
        while let Some(arg) = args.next() {
            let Some(flag) = arg.strip_prefix("--").filter(|s| !s.is_empty()) else {
                out.pos.push(arg);
                continue;
            };
            let (key, value) = match flag.split_once('=') {
                Some(pair) => pair,
                None => match flag {
                    "force" | "replace" | "all" | "yes" | "types" | "archived" | "undo" => {
                        (flag, "")
                    }
                    _ => (flag, args.next().unwrap_or_default()),
                },
            };
            out.flags.entry(key).or_default().push(value);
        }
        out
    }

    fn arg(&self, index: usize) -> Result<&'a str> {
        self.pos
            .get(index)
            .copied()
            .with_context(|| format!("missing argument\n{USAGE}"))
    }

    fn has(&self, key: &str) -> bool {
        self.flags.contains_key(key)
    }

    fn all(&self, key: &str) -> &[&'a str] {
        self.flags.get(key).map_or(&[], Vec::as_slice)
    }

    fn first(&self, key: &str) -> &'a str {
        self.all(key).first().copied().unwrap_or_default()
    }

    fn or<'b>(&'b self, key: &str, fallback: &'b str) -> &'b str {
        match self.first(key) {
            "" => fallback,
            value => value,
        }
    }
}

fn home(path: &str) -> PathBuf {
    dirs::home_dir().unwrap_or_default().join(path)
}

fn setting(key: &str) -> String {
    env::var(key).unwrap_or_default()
}

// Other people can supply these strings. Never let them control a terminal.
fn plain(text: &str) -> String {
    text.chars()
        .map(|c| if c.is_control() { '?' } else { c })
        .collect()
}

fn checked_path(path: &str) -> Result<&str> {
    let path = path.strip_prefix("./").unwrap_or(path);
    ensure!(safe_path(path), "unsafe file name: {path:?}");
    Ok(path)
}

#[derive(Deserialize)]
struct View {
    #[serde(flatten)]
    meta: Meta,
    #[serde(default)]
    role: String,
    #[serde(default)]
    url: String,
    caps: Option<Vec<String>>,
    #[serde(default)]
    files: BTreeMap<String, File>,
    #[serde(default)]
    found: String,
}

#[derive(Deserialize)]
struct Created {
    artifact: View,
    #[serde(default)]
    instructions: String,
}

// History omits the manifest (files: null) and may redact the actor. Commit
// responses include the manifest, but the CLI needs only these fields.
#[derive(Deserialize)]
struct VersionSummary {
    n: i64,
    time: String,
    by: String,
    #[serde(default)]
    actor: BTreeMap<String, String>,
    #[serde(default)]
    msg: String,
}

#[derive(Default, Deserialize)]
struct Identity {
    login: String,
    #[serde(default)]
    url: String,
}

#[derive(Debug)]
struct ApiError {
    status: u16,
    body: Value,
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} (HTTP {})",
            plain(self.body["error"].as_str().unwrap_or("request failed")),
            self.status
        )
    }
}

impl std::error::Error for ApiError {}

fn conflict(error: &anyhow::Error) -> Option<&Value> {
    error
        .downcast_ref::<ApiError>()
        .filter(|e| e.status == 409)
        .map(|e| &e.body)
}

#[derive(Clone)]
struct Client {
    http: Http,
    url: String,
    host: String,
    thread: String,
}

fn valid_url(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    url.scheme() == "https"
        || url.scheme() == "http"
            && match url.host() {
                Some(Host::Domain("localhost")) => true,
                Some(Host::Ipv4(ip)) => ip.is_loopback(),
                Some(Host::Ipv6(ip)) => ip.is_loopback(),
                _ => false,
            }
}

impl Client {
    fn new() -> Result<Self> {
        let mut url = setting("CANVI_URL");
        if url.is_empty() {
            url = fs::read_to_string(home(".config/canvi/url"))
                .unwrap_or_default()
                .trim()
                .to_owned();
        }
        ensure!(
            !url.is_empty(),
            "no server: set CANVI_URL or write the address to ~/.config/canvi/url"
        );
        ensure!(
            valid_url(&url),
            "refusing server address: the server address must be https, or http on this machine"
        );
        // No redirect may forward the actor header or uploaded files to another host.
        Ok(Self {
            http: Http::builder()
                .timeout(None)
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            url: url.trim_end_matches('/').to_owned(),
            host: hostname::get()?.to_string_lossy().into_owned(),
            thread: setting("T3CODE_THREAD_ID"),
        })
    }

    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        let actor = json!({"host": self.host, "thread": self.thread});
        let mut request = self
            .http
            .request(method, format!("{}{path}", self.url))
            .header("X-Canvi", "1")
            .header("X-Canvi-Actor", actor.to_string());
        let user = setting("CANVI_USER");
        if !user.is_empty() {
            request = request.header("X-Dev-User", user);
        }
        request
    }

    fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        response(self.request(Method::GET, path))
    }

    fn put_doc(&self, path: &str, value: &Value, version: i64) -> Result<()> {
        bytes(
            self.request(Method::PUT, path)
                .header("If-Match", version)
                .json(value),
        )?;
        Ok(())
    }

    fn create(&self, title: &str, kind: &str, folder: &str) -> Result<Created> {
        response(self.request(Method::POST, "/api/a").json(&json!({
            "title": title, "type": kind, "folder": folder,
        })))
    }
}

fn read_reply(reply: reqwest::blocking::Response) -> Result<Vec<u8>> {
    const MAX_REPLY: u64 = 64 << 20;
    let mut buf = Vec::new();
    reply.take(MAX_REPLY + 1).read_to_end(&mut buf)?;
    ensure!(
        buf.len() as u64 <= MAX_REPLY,
        "the server's answer is larger than anything Canvi sends"
    );
    Ok(buf)
}

fn checked_response(request: RequestBuilder) -> Result<reqwest::blocking::Response> {
    let reply = request.timeout(Duration::from_secs(300)).send()?;
    let status = reply.status();
    if !status.is_success() {
        let buf = read_reply(reply)?;
        let body = serde_json::from_slice(&buf)
            .unwrap_or_else(|_| json!({"error": String::from_utf8_lossy(&buf).trim()}));
        return Err(ApiError {
            status: status.as_u16(),
            body,
        }
        .into());
    }
    Ok(reply)
}

fn bytes(request: RequestBuilder) -> Result<Vec<u8>> {
    read_reply(checked_response(request)?)
}

fn response<T: DeserializeOwned>(request: RequestBuilder) -> Result<T> {
    Ok(serde_json::from_slice(&bytes(request)?)?)
}

pub fn run() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let cmd = args.first().map_or("", String::as_str);
    let a = Args::parse(args.get(1..).unwrap_or_default());
    match cmd {
        "serve" => {
            let addr = a.or("addr", "127.0.0.1:7070");
            let dir = home(".local/share/canvi");
            crate::server::serve(
                a.or("data", &dir.to_string_lossy()),
                addr,
                a.or("url", &format!("http://{addr}")),
                a.first("dev-user"),
            )?;
        }
        "do" => {
            ensure!(a.pos.len() <= 1, "usage: canvi do [starter]");
            if let Some(name) = a.pos.first() {
                let html = crate::starter::html(name)
                    .context("unknown starter, use canvi do to list templates")?;
                io::stdout().write_all(html.as_bytes())?;
            } else {
                for (name, _) in crate::starter::TEMPLATES {
                    println!("{name}");
                }
            }
        }
        "skill" => {
            let name = if a.pos.first() == Some(&"deploy") {
                "canvi-deploy"
            } else {
                "canvi"
            };
            io::stdout().write_all(
                asset(&format!("skills/{name}/SKILL.md")).context("missing bundled skill")?,
            )?;
        }
        "backup" => {
            let mut child = Command::new("bash")
                .args(["-s", "--"])
                .args(a.pos)
                .stdin(Stdio::piped())
                .spawn()?;
            child.stdin.take().unwrap().write_all(
                asset("skills/canvi-backup/backup.sh").context("missing backup script")?,
            )?;
            let status = child.wait()?;
            ensure!(status.success(), "backup failed: {status}");
        }
        "publish" => Client::new()?.publish(&a)?,
        "new" => {
            let c = Client::new()?;
            let created = c.create(a.first("title"), a.arg(0)?, a.first("folder"))?;
            let meta = created.artifact.meta;
            c.remember(&meta.id, meta.head)?;
            print!(
                "id: {}\nversion: {}\nurl: {}\n\n{}",
                meta.id, meta.head, created.artifact.url, created.instructions
            );
        }
        "ls" => Client::new()?.list(&a)?,
        "events" => Client::new()?.events(&a)?,
        "node" => Client::new()?.node(a.or("project", &setting("CANVI_PROJECT")))?,
        "doctor" => Client::new()?.doctor(),
        "edit" | "get" | "mv" | "archive" | "log" | "restore" | "rm" | "share" | "doc"
        | "comment" | "chat" | "site" => {
            let id = a.arg(usize::from(matches!(
                cmd,
                "doc" | "comment" | "chat" | "site"
            )))?;
            ensure!(valid_name(id), "invalid artifact id");
            if cmd == "rm" && !a.has("yes") {
                bail!("deleting is permanent; pass --yes");
            }
            Client::new()?.artifact(cmd, id, &a)?;
        }
        _ => print!("{}", USAGE.trim_start()),
    }
    Ok(())
}

impl Client {
    fn artifact(&self, cmd: &str, id: &str, a: &Args) -> Result<()> {
        let path = format!("/api/a/{id}");
        match cmd {
            "get" => self.pull(id, a)?,
            "edit" => self.edit(id, a)?,
            "restore" => self.restore(id, a.arg(1)?)?,
            "mv" | "archive" => {
                let body = if cmd == "mv" {
                    json!({"folder": a.pos[1..].join(" ")})
                } else {
                    json!({"archived": !a.has("undo")})
                };
                let view: View = response(self.request(Method::PATCH, &path).json(&body))?;
                println!(
                    "id: {id}\nfolder: {}\narchived: {}",
                    plain(&view.meta.folder),
                    view.meta.archived
                );
            }
            "log" => {
                for v in self.get::<Vec<VersionSummary>>(&format!("{path}/v"))? {
                    let time = v.time.get(..16).unwrap_or(&v.time).replace('T', " ");
                    let host = v.actor.get("host").map_or("", String::as_str);
                    println!(
                        "v{:<4} {}  {:<24} {} {}",
                        v.n,
                        plain(&time),
                        plain(&v.by),
                        plain(host),
                        plain(&v.msg)
                    );
                }
            }
            "rm" => {
                bytes(self.request(Method::DELETE, &path))?;
                println!("deleted {id}");
            }
            "share" => self.share(&path, a)?,
            "doc" => self.doc(&path, a)?,
            "comment" | "chat" => self.conversation(&path, cmd, a)?,
            "site" => self.site(id, a)?,
            _ => unreachable!(),
        }
        Ok(())
    }

    fn list(&self, a: &Args) -> Result<()> {
        let mut request = self.request(Method::GET, "/api/a");
        for key in ["q", "folder"] {
            for value in a.all(key) {
                request = request.query(&[(key, value)]);
            }
        }
        if a.has("archived") {
            request = request.query(&[("archived", "1")]);
        }
        for view in response::<Vec<View>>(request)? {
            let m = view.meta;
            if (m.r#type == "type") != a.has("types") {
                continue;
            }
            let date = m.updated.get(..10).unwrap_or(&m.updated);
            print!(
                "{:<14} v{:<4} {:<8} {:<10} {}",
                plain(&m.id),
                m.head,
                plain(&m.r#type),
                plain(date),
                plain(&m.title)
            );
            if !m.folder.is_empty() {
                print!("  [{}]", plain(&m.folder));
            }
            if m.archived {
                print!("  (archived)");
            }
            if !view.found.is_empty() {
                print!("\n               {}", plain(&view.found));
            }
            println!();
        }
        Ok(())
    }

    fn share(&self, path: &str, a: &Args) -> Result<()> {
        let mut change = json!({});
        if !a.first("access").is_empty() {
            change["access"] = json!(a.first("access"));
        }
        for grant in a.all("grant") {
            let (login, role) = grant.split_once('=').context("--grant needs login=role")?;
            change["grants"][login] = json!(role);
        }
        for login in a.all("revoke") {
            change["grants"][*login] = Value::Null;
        }
        let view: View = if change == json!({}) {
            self.get(path)?
        } else {
            response(self.request(Method::PATCH, path).json(&change))?
        };
        println!(
            "access: {}\nowner: {}",
            plain(&view.meta.access),
            plain(&view.meta.owner)
        );
        for (who, role) in view.meta.grants {
            println!("grant: {}={}", plain(&who), plain(&role));
        }
        Ok(())
    }

    fn doc(&self, base: &str, a: &Args) -> Result<()> {
        let op = a.arg(0)?;
        let path = checked_path(a.arg(2)?)?;
        let mut url = format!("{base}/d/{path}");
        let method = match op {
            "get" => Method::GET,
            "ls" => {
                url.push('/');
                Method::GET
            }
            "rm" => Method::DELETE,
            "set" => Method::PUT,
            "update" => Method::PATCH,
            "load" => {
                let file = a.pos.get(3).context("doc load needs a JSON file")?;
                let docs: BTreeMap<String, Value> = serde_json::from_slice(&fs::read(file)?)?;
                for (id, data) in &docs {
                    checked_path(&format!("{path}/{id}"))?;
                    bytes(self.request(Method::PUT, &format!("{url}/{id}")).json(data))?;
                }
                println!("loaded {}", docs.len());
                return Ok(());
            }
            _ => bail!("doc: unknown operation {op:?}"),
        };
        let mut request = self.request(method, &url);
        if matches!(op, "set" | "update") {
            request = request.body(
                a.pos
                    .get(3)
                    .with_context(|| format!("doc {op} needs JSON"))?
                    .to_string(),
            );
        }
        let pin = a.first("if");
        if !pin.is_empty() {
            request = request.header("If-Match", pin);
        }
        match bytes(request) {
            Ok(data) => println!("{}", String::from_utf8(data)?.trim()),
            Err(e) => {
                if let Some(body) = conflict(&e) {
                    bail!(
                        "not written: {path} is at version {}, not {pin}. Read it again and redo the change.",
                        body["v"]
                    );
                }
                return Err(e);
            }
        }
        Ok(())
    }

    // Keep earlier messages byte-for-byte equivalent as JSON values, including
    // timestamps and the difference between a missing and a false agent flag.
    fn conversation(&self, base: &str, cmd: &str, a: &Args) -> Result<()> {
        let chat = cmd == "chat";
        let op = a.arg(0)?;
        let base = format!("{base}/d/_{cmd}s/");
        if op == "ls" {
            for doc in self.get::<Vec<Doc>>(&base)? {
                let data = &doc.data;
                if chat {
                    println!(
                        "session {} [{}] {} · {}",
                        plain(&doc.id),
                        plain(field(data, "agent")),
                        plain(field(data, "host")),
                        plain(field(data, "title"))
                    );
                } else {
                    let state = if data["resolved"] == true {
                        "resolved"
                    } else {
                        "open"
                    };
                    let anchor = data["anchor"]["text"].as_str().unwrap_or("<nil>");
                    println!("thread {} [{state}] on {:?}", plain(&doc.id), plain(anchor));
                }
                for m in messages(data)? {
                    let who = if !chat {
                        field(m, "by")
                    } else if m["agent"] == true {
                        "agent"
                    } else {
                        "you"
                    };
                    println!("  {}: {}", plain(who), plain(field(m, "text")));
                }
            }
            return Ok(());
        }
        let message = |text: &str| -> Result<Value> {
            let me: Identity = self.get("/api/me")?;
            let mut msg = json!({"by":me.login, "time":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true), "text":text});
            if chat || !self.thread.is_empty() {
                msg["agent"] = json!(true);
            }
            Ok(msg)
        };
        if !chat && op == "add" {
            let mut data = json!({"msgs":[message(a.arg(2)?)?], "resolved":false});
            if !a.first("on").is_empty() {
                data["anchor"] = json!({"text":a.first("on")});
            }
            let id = new_id();
            self.put_doc(&format!("{base}{id}"), &data, 0)?;
            println!("thread {id}");
            return Ok(());
        }
        ensure!(
            op == "reply" || !chat && matches!(op, "resolve" | "send"),
            "{cmd}: unknown operation {op:?}"
        );
        let id = checked_path(a.arg(2)?)?;
        let path = format!("{base}{id}");
        let mut doc: Doc = self.get(&path)?;
        match op {
            "reply" => {
                let text = a
                    .pos
                    .get(3)
                    .copied()
                    .filter(|s| !s.is_empty())
                    .with_context(|| format!("{cmd} reply needs text"))?;
                doc.data["msgs"]
                    .as_array_mut()
                    .context("invalid conversation")?
                    .push(message(text)?);
                if chat {
                    doc.data["agent"] = json!("delivered");
                    doc.data.as_object_mut().unwrap().remove("error");
                }
            }
            "resolve" => doc.data["resolved"] = json!(true),
            "send" => doc.data["agent"] = json!("requested"),
            _ => unreachable!(),
        }
        self.put_doc(&path, &doc.data, doc.v)?;
        println!("ok {id}");
        Ok(())
    }
}

fn field<'a>(value: &'a Value, name: &str) -> &'a str {
    value[name].as_str().unwrap_or_default()
}

fn messages(value: &Value) -> Result<&Vec<Value>> {
    value["msgs"].as_array().context("invalid conversation")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flags_keep_repeated_values_and_empty_arguments() {
        let args = [
            "--file=a=x",
            "page",
            "--file",
            "b=y",
            "--replace",
            "--folder",
            "",
        ]
        .map(String::from);
        let parsed = Args::parse(&args);
        assert_eq!(parsed.pos, ["page"]);
        assert_eq!(parsed.all("file"), ["a=x", "b=y"]);
        assert!(parsed.has("replace"));
        assert_eq!(parsed.all("folder"), [""]);
    }

    #[test]
    fn cleartext_is_local_only() {
        for url in [
            "http://localhost:7070",
            "http://127.0.0.2",
            "http://[::1]",
            "https://canvas.example",
        ] {
            assert!(valid_url(url), "{url}");
        }
        for url in [
            "http://canvas.example",
            "http://localhost.example",
            "http://localhost@canvas.example",
            "file:///local",
        ] {
            assert!(!valid_url(url), "{url}");
        }
    }

    #[test]
    fn history_and_manifests_allow_redacted_or_missing_metadata() -> Result<()> {
        let history: VersionSummary = serde_json::from_value(json!({
            "n": 2, "by": "author", "time": "2026-01-01T00:00:00Z", "files": null
        }))?;
        assert_eq!(history.n, 2);
        assert!(history.actor.is_empty());
        let view: View =
            serde_json::from_value(json!({"id":"page", "files":{"../escaped.txt":{}}}))?;
        assert_eq!(view.meta.id, "page");
        assert!(checked_path(view.files.keys().next().unwrap()).is_err());
        Ok(())
    }
}
