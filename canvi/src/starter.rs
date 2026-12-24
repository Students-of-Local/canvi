// Browser and CLI use the same editable source. Templates are conveniences.
// Any directory containing index.html can still be published directly.
pub const TEMPLATES: &[(&str, &[&str])] = &[
    ("blank", &[]),
    (
        "experiment",
        &[
            "attachment.js",
            "equations.js",
            "procedure.js",
            "simulate.js",
        ],
    ),
    ("cells", &[]),
    ("mechanics", &[]),
    ("stability", &[]),
    ("research", &["attachment.js"]),
    ("math", &["equations.js"]),
    ("animation", &["record.txt"]),
    ("video", &["record.txt", "webm.js"]),
    ("sound", &["sound.js"]),
];

pub fn html(key: &str) -> Option<String> {
    let (_, helpers) = TEMPLATES.iter().find(|(name, _)| *name == key)?;
    let read = |path: &str| std::str::from_utf8(crate::asset(&format!("web/do/{path}"))?).ok();
    let mut parts = Vec::new();
    if key != "blank" {
        parts.push(read("head.txt")?.to_owned());
    }
    for path in *helpers {
        let part = read(path)?;
        parts.push(if path.ends_with(".js") {
            format!("<script>\n{part}\n</script>")
        } else {
            part.to_owned()
        });
    }
    parts.push(read(&format!("{key}.txt"))?.to_owned());
    Some(parts.join("\n"))
}
