mod cli;
mod server;
mod starter;
mod store;

include!(concat!(env!("OUT_DIR"), "/assets.rs"));

fn asset(path: &str) -> Option<&'static [u8]> {
    ASSETS
        .binary_search_by_key(&path, |(p, _)| *p)
        .ok()
        .map(|i| ASSETS[i].1)
}

fn asset_paths(prefix: &str) -> Vec<&'static str> {
    ASSETS
        .iter()
        .map(|&(p, _)| p)
        .filter(|p| p.starts_with(prefix))
        .collect()
}

fn main() {
    if let Err(err) = cli::run() {
        eprintln!("canvi: {err:#}");
        std::process::exit(1);
    }
}
