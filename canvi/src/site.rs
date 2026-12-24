// A plain site contains the original files. Typed sites contain only public
// project content and a read-only renderer, never the editor or private docs.
use std::io::{Seek, Write};

use axum::{body::Body, response::Response};
use chrono::{Datelike, Timelike, Utc};
use serde_json::json;
use tokio_util::io::ReaderStream;
use zip::{ZipWriter, write::SimpleFileOptions};

use super::{ApiError, ApiResult};
use crate::{
    asset,
    store::{Meta, Store, safe_path},
};

pub(super) fn export(st: &Store, m: &Meta, n: i64, url: &str) -> ApiResult<Response> {
    let (files, _) = st.files(&m.id, n)?;
    let plain = match m.r#type.as_str() {
        "" | "page" => true,
        "doc" | "sheet" => false,
        _ => {
            return Err(ApiError::bad(
                "static export supports pages, documents and sheets; save this kind as PNG or PDF",
            ));
        }
    };
    // A version can contain hundreds of 16 MiB files. Keep the completed ZIP
    // on an anonymous file and stream it out with backpressure.
    let mut zip = ZipWriter::new(tempfile::tempfile().map_err(ApiError::internal)?);
    let source = format!("{url}/a/{}", m.id);
    zip.set_comment(format!("{} version {n}, exported from {source}", m.title));
    let now = Utc::now();
    let modified = zip::DateTime::from_date_and_time(
        now.year() as u16,
        now.month() as u8,
        now.day() as u8,
        now.hour() as u8,
        now.minute() as u8,
        now.second() as u8,
    )
    .unwrap_or_default();
    let options = SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .last_modified_time(modified);
    let mut add = |path: &str, bytes: &[u8]| -> ApiResult<()> {
        if !safe_path(path) {
            return Err(ApiError::bad(format!("unsafe export path {path}")));
        }
        zip.start_file(path, options).map_err(ApiError::internal)?;
        zip.write_all(bytes).map_err(ApiError::internal)
    };

    for (path, file) in &files {
        if plain || (path.starts_with("project/") && path != "project/doc.html") {
            let bytes = std::fs::read(st.blob_path(&file.hash)).map_err(ApiError::internal)?;
            add(path, &bytes)?;
        }
    }
    if !plain {
        let kit = String::from_utf8_lossy(asset("web/kit.css").unwrap())
            .replace("/_/hanken.woff2", "hanken.woff2");
        add("site.css", kit.as_bytes())?;
        add("hanken.woff2", asset("web/hanken.woff2").unwrap())?;
        let title = html_escape::encode_double_quoted_attribute(&m.title);
        let link = html_escape::encode_double_quoted_attribute(&source);
        // Replace only the slots in the template, never text inside the title
        // or the document itself.
        let render = |template: &str, body: &str| {
            let slots = regex::Regex::new(r"\{\{(TITLE|SOURCE|BODY)\}\}").unwrap();
            slots
                .replace_all(template, |m: &regex::Captures| match &m[1] {
                    "TITLE" => title.as_ref(),
                    "SOURCE" => link.as_ref(),
                    _ => body,
                })
                .into_owned()
        };
        let page = if m.r#type == "doc" {
            let body = files
                .get("project/doc.html")
                .map(|f| std::fs::read(st.blob_path(&f.hash)))
                .transpose()
                .map_err(ApiError::internal)?
                .unwrap_or_default();
            add("embed.js", include_bytes!("site-embed.js"))?;
            render(
                include_str!("site-doc.html"),
                &String::from_utf8_lossy(&body),
            )
        } else {
            let mut state = json!({"title": m.title, "source": source});
            if let Ok(meta) = st.get_doc(&m.id, "meta/sheet") {
                state["meta"] = meta.data;
            }
            let mut rows = st.list_docs(&m.id, "rows");
            rows.sort_by(|a, b| {
                let x = a.data["pos"].as_f64().unwrap_or(0.0);
                let y = b.data["pos"].as_f64().unwrap_or(0.0);
                x.partial_cmp(&y)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| a.id.cmp(&b.id))
            });
            state["rows"] = rows
                .into_iter()
                .map(|d| json!({"id": d.id, "data": d.data}))
                .collect();
            add(
                "data.js",
                format!("window.CANVI_STATIC={state}\n").as_bytes(),
            )?;
            add("app.js", asset("types/sheet/app.js").unwrap())?;
            render(include_str!("site-sheet.html"), "")
        };
        add("index.html", page.as_bytes())?;
    }
    let mut file = zip.finish().map_err(ApiError::internal)?;
    file.rewind().map_err(ApiError::internal)?;
    let stream = ReaderStream::new(tokio::fs::File::from_std(file));
    Response::builder()
        .header("content-type", "application/zip")
        .header(
            "content-disposition",
            format!("attachment; filename=\"canvi-{}-v{n}.zip\"", m.id),
        )
        .body(Body::from_stream(stream))
        .map_err(ApiError::internal)
}
