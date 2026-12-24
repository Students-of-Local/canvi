use super::*;
use crate::store::{MAX_FILE, MAX_FILES};
use base64::{Engine, engine::general_purpose::STANDARD};
use regex::Regex;
use walkdir::WalkDir;

const BATCH_SIZE: usize = 24 << 20;

#[derive(Deserialize)]
struct Published {
    version: VersionSummary,
    url: String,
}

type Seen = BTreeMap<String, i64>;

fn seen_versions() -> Seen {
    fs::read(home(".cache/canvi/seen.json"))
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or_default()
}

// Keep cursors and the session cache private and never expose partial writes.
pub(super) fn private_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().context("missing state directory")?;
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(parent)?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    tmp.write_all(bytes)?;
    tmp.persist(path)?;
    Ok(())
}

fn source_files(a: &Args) -> Result<BTreeMap<String, PathBuf>> {
    let src = Path::new(a.arg(0)?);
    let mut files = BTreeMap::new();
    if src.metadata()?.is_dir() {
        let walk = WalkDir::new(src).into_iter().filter_entry(|entry| {
            entry.depth() == 0 || !entry.file_name().to_string_lossy().starts_with('.')
        });
        for entry in walk {
            let entry = entry?;
            if entry.file_type().is_file() {
                let dest = entry
                    .path()
                    .strip_prefix(src)?
                    .to_str()
                    .context("non-UTF-8 file name")?
                    .replace(std::path::MAIN_SEPARATOR, "/");
                files.insert(dest, entry.into_path());
            }
        }
    } else {
        let dest = if src.extension().is_some_and(|ext| ext == "html") {
            "index.html"
        } else {
            src.file_name()
                .and_then(|name| name.to_str())
                .context("missing file name")?
        };
        files.insert(dest.to_owned(), src.to_owned());
    }
    for pair in a.all("file") {
        let (dest, path) = pair
            .split_once('=')
            .with_context(|| format!("--file wants dest=src, got {pair:?}"))?;
        files.insert(checked_path(dest)?.to_owned(), path.into());
    }
    ensure!(
        !files.is_empty() || a.has("copy") || a.has("rm"),
        "nothing to publish in {}",
        src.display()
    );
    ensure!(files.len() <= MAX_FILES, "too many files");
    for (dest, path) in &files {
        checked_path(dest)?;
        let info = path
            .metadata()
            .with_context(|| path.display().to_string())?;
        ensure!(
            info.is_file() && info.len() <= MAX_FILE as u64,
            "expected a file at most {MAX_FILE} bytes: {}",
            path.display()
        );
    }
    Ok(files)
}

fn title(a: &Args, files: &BTreeMap<String, PathBuf>) -> Result<String> {
    if !a.first("title").is_empty() {
        return Ok(a.first("title").to_owned());
    }
    if let Some(index) = files.get("index.html") {
        let bytes = fs::read(index)?;
        if let Some(m) =
            Regex::new("(?is)<title[^>]*>(.*?)</title>")?.captures(&String::from_utf8_lossy(&bytes))
        {
            let title = m[1].trim();
            if !title.is_empty() {
                return Ok(title.to_owned());
            }
        }
    }
    let src = a.arg(0)?;
    Ok(Path::new(src)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(src)
        .to_owned())
}

impl Client {
    fn seen_key(&self, id: &str) -> String {
        format!("{}|{id}|{}", self.url, self.thread)
    }

    pub(super) fn remember(&self, id: &str, version: i64) -> Result<()> {
        if version > 0 {
            let mut seen = seen_versions();
            seen.insert(self.seen_key(id), version);
            private_write(&home(".cache/canvi/seen.json"), &serde_json::to_vec(&seen)?)?;
        }
        Ok(())
    }

    pub(super) fn publish(&self, a: &Args) -> Result<()> {
        let files = source_files(a)?;
        let mut id = a.first("id").to_owned();
        if id.is_empty() {
            id = self
                .create(&title(a, &files)?, "", a.first("folder"))?
                .artifact
                .meta
                .id;
        }
        let mut query = Vec::new();
        for key in ["msg", "rm", "copy", "caps"] {
            for &value in a.all(key) {
                query.push((key, value));
            }
        }
        if a.has("replace") {
            query.push(("keep", "0"));
        }
        if a.has("force") {
            query.push(("force", "1"));
        }
        let base = seen_versions()
            .get(&self.seen_key(&id))
            .copied()
            .unwrap_or_default();
        let files = files.into_iter().map(|(dest, path)| {
            let bytes = fs::read(&path).with_context(|| path.display().to_string())?;
            Ok((dest, bytes))
        });
        self.commit(&id, base, query, files, Some(a))
    }

    pub(super) fn restore(&self, id: &str, version: &str) -> Result<()> {
        ensure!(
            version.parse::<i64>().is_ok_and(|v| v > 0),
            "bad version {version:?}"
        );
        let msg = format!("Restored v{version}");
        let query = vec![("from", version), ("force", "1"), ("msg", msg.as_str())];
        self.commit(id, 0, query, std::iter::empty(), None)
    }

    // Bound memory and upload sizes independently of the size of the folder.
    // Each later batch must commit against exactly the previous batch's head.
    fn commit(
        &self,
        id: &str,
        mut base: i64,
        mut query: Vec<(&str, &str)>,
        files: impl Iterator<Item = Result<(String, Vec<u8>)>>,
        mut publish: Option<&Args>,
    ) -> Result<()> {
        ensure!(valid_name(id), "invalid artifact id");
        let mut files = files.peekable();
        loop {
            let mut batch = serde_json::Map::new();
            let mut size = 0;
            while let Some(next) = files.peek() {
                if next
                    .as_ref()
                    .is_ok_and(|(_, data)| size + data.len() > BATCH_SIZE)
                    && !batch.is_empty()
                {
                    break;
                }
                let (name, data) = files.next().unwrap()?;
                ensure!(data.len() <= MAX_FILE, "{name}: file too large");
                size += data.len();
                batch.insert(name, json!({"base64": STANDARD.encode(data)}));
            }
            let mut body = json!({"files": batch});
            // Apply metadata once, with the same base check as the first manifest.
            if let Some(args) = publish.take().filter(|a| !a.first("id").is_empty()) {
                for key in ["title", "folder"] {
                    if !args.first(key).is_empty() {
                        body[key] = json!(args.first(key));
                    }
                }
            }
            let request = self
                .request(Method::POST, &format!("/api/a/{id}/v"))
                .query(&query)
                .query(&[("base", base)])
                .json(&body);
            let out: Published = match response(request) {
                Ok(published) => published,
                Err(e) => {
                    if let Some(body) = conflict(&e) {
                        bail!(
                            "not published: {id} is at v{} (changed by {}), and you last saw v{base}.\n\
                               Read the live version (canvi get {id} --dir DIR), merge your change into it, and publish again.\n\
                               Pass --force only if the person said to discard that version.",
                            body["head"],
                            plain(field(body, "by"))
                        );
                    }
                    return Err(e);
                }
            };
            base = out.version.n;
            self.remember(id, base)?;
            if files.peek().is_none() {
                println!("id: {id}\nversion: {base}\nurl: {}", plain(&out.url));
                return Ok(());
            }
            query.retain(|&(key, _)| key == "msg");
        }
    }

    fn fetch_file(&self, id: &str, path: &str, version: &str) -> Result<Vec<u8>> {
        let path = checked_path(path)?;
        bytes(
            self.request(Method::GET, &format!("/api/a/{id}/f/{path}"))
                .query(&[("v", version)]),
        )
    }

    pub(super) fn edit(&self, id: &str, a: &Args) -> Result<()> {
        let path = checked_path(a.arg(1)?)?;
        let view: View = self.get(&format!("/api/a/{id}"))?;
        let head = view.meta.head;
        let data = String::from_utf8(self.fetch_file(id, path, &head.to_string())?)?;
        let old = a.first("old");
        let count = data.matches(old).count();
        ensure!(
            !old.is_empty() && count > 0 && (count == 1 || a.has("all")),
            "not edited: --old occurs {count} times in {path} (it must occur once, or pass --all)"
        );
        let updated = data.replace(old, a.first("new"));
        let mut query = vec![("msg", a.first("msg"))];
        if a.has("force") {
            query.push(("force", "1"));
        }
        self.commit(
            id,
            head,
            query,
            std::iter::once(Ok((path.to_owned(), updated.into_bytes()))),
            None,
        )
    }

    pub(super) fn pull(&self, id: &str, a: &Args) -> Result<()> {
        let mut request = self.request(Method::GET, &format!("/api/a/{id}"));
        if a.has("v") {
            request = request.query(&[("v", a.first("v"))]);
        }
        let view: View = response(request)?;
        let m = view.meta;
        let head = m.head.to_string();
        let v = head.as_str();
        if a.has("v") {
            ensure!(
                a.first("v").parse::<i64>().ok() == Some(m.head),
                "server did not return the requested version"
            );
        } else {
            self.remember(id, m.head)?;
        }
        if let Some(path) = a.pos.get(1) {
            io::stdout().write_all(&self.fetch_file(id, path, v)?)?;
        } else if !a.first("dir").is_empty() {
            let dir = a.first("dir");
            let root = export::open_root(Path::new(dir))?;
            for name in view.files.keys() {
                let path = checked_path(name)?;
                export::write_file(&root, path, &self.fetch_file(id, path, v)?)?;
            }
            println!("pulled {} files of v{v} into {dir}", view.files.len());
        } else {
            let caps = view.caps.unwrap_or_default().join(",");
            println!(
                "id: {id}\ntitle: {}\ntype: {}\nversion: {head}\nrole: {}\naccess: {}\ncaps: {}\nurl: {}",
                plain(&m.title),
                plain(&m.r#type),
                plain(&view.role),
                plain(&m.access),
                plain(&caps),
                plain(&view.url)
            );
            for (path, file) in view.files {
                println!("file: {} ({} bytes)", plain(&path), file.size);
            }
        }
        Ok(())
    }
}
