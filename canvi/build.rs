use sha2::{Digest, Sha256};
use std::{env, fmt::Write, fs, path::PathBuf};
use walkdir::WalkDir;

// Match the original build fingerprint. Only the three shipped directories
// enter the binary. Unrelated files in a developer checkout never do.
fn main() {
    let mut assets = Vec::new();
    let mut hash = Sha256::new();
    for root in ["skills", "types", "web"] {
        println!("cargo:rerun-if-changed={root}");
        for entry in WalkDir::new(root)
            .sort_by_file_name()
            .into_iter()
            .filter_entry(|e| !e.file_name().to_string_lossy().starts_with(['.', '_']))
        {
            let entry = entry.expect("read embedded assets");
            if entry.file_type().is_file() {
                let path = entry
                    .path()
                    .to_str()
                    .expect("asset path")
                    .replace('\\', "/");
                hash.update(path.as_bytes());
                hash.update(fs::read(entry.path()).expect("read asset"));
                assets.push(path);
            }
        }
    }
    assets.sort();
    let mut out = format!(
        "const BUILD: &str = {:?};\nstatic ASSETS: &[(&str, &[u8])] = &[\n",
        &format!("{:x}", hash.finalize())[..16]
    );
    for path in assets {
        writeln!(
            out,
            r#"({path:?}, include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/", {path:?}))),"#
        )
        .unwrap();
    }
    out.push_str("];\n");
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("assets.rs"),
        out,
    )
    .unwrap();
}
