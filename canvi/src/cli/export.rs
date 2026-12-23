use super::*;
use cap_std::{ambient_authority, fs::Dir};
use regex::Regex;
use std::io::Cursor;
use zip::ZipArchive;

pub(super) fn open_root(path: &Path) -> Result<Dir> {
    fs::create_dir_all(path)?;
    Ok(Dir::open_ambient_dir(path, ambient_authority())?)
}

// Both manifests and ZIP entries come from the server. Anchor every operation
// to the opened directory, including traversal through existing subdirectories.
pub(super) fn write_file(root: &Dir, name: &str, data: &[u8]) -> Result<()> {
    let name = checked_path(name)?;
    if let Some((parent, _)) = name.rsplit_once('/') {
        root.create_dir_all(parent)?;
    }
    if let Ok(meta) = root.symlink_metadata(name) {
        ensure!(meta.is_file(), "unsafe destination: {name:?}");
    }
    // Replace an existing file by name so a hard link cannot redirect writes.
    let tmp = format!(".canvi-{}", new_id());
    let mut file = root.open_with(
        &tmp,
        cap_std::fs::OpenOptions::new().write(true).create_new(true),
    )?;
    let result = file.write_all(data).and_then(|_| {
        drop(file);
        root.rename(&tmp, root, name)
    });
    if result.is_err() {
        let _ = root.remove_file(&tmp);
    }
    Ok(result?)
}

fn command(cmd: &mut Command) -> Result<String> {
    let output = cmd.output()?;
    ensure!(
        output.status.success(),
        "{}: {}",
        output.status,
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn gh(args: &[&str]) -> Result<String> {
    command(Command::new("gh").args(args))
}

fn git(dir: &Path, args: &[&str]) -> Result<String> {
    command(
        Command::new("git")
            .current_dir(dir)
            .args([
                "-c",
                "credential.helper=",
                "-c",
                "credential.helper=!gh auth git-credential",
            ])
            .args(args),
    )
    .with_context(|| format!("git {}", args[0]))
}

impl Client {
    pub(super) fn site(&self, id: &str, a: &Args) -> Result<()> {
        match a.arg(0)? {
            "export" => {
                let dir = a.first("dir");
                ensure!(!dir.is_empty(), "site export needs --dir DIR");
                let path = Path::new(dir);
                ensure!(
                    !path.try_exists()? || fs::read_dir(path)?.next().is_none(),
                    "site export needs an empty folder, not {dir}"
                );
                self.export_zip(id, path, a.first("v"))?;
                println!("Static site exported to {dir}");
            }
            "github" => self.github_pages(id, a)?,
            op => bail!("site: unknown operation {op:?}"),
        }
        Ok(())
    }

    fn export_zip(&self, id: &str, dir: &Path, version: &str) -> Result<()> {
        let mut request = self.request(Method::GET, &format!("/api/a/{id}/site.zip"));
        if !version.is_empty() {
            ensure!(
                version.parse::<i64>().is_ok_and(|v| v > 0),
                "bad version {version:?}"
            );
            request = request.query(&[("v", version)]);
        }
        let mut zip = ZipArchive::new(Cursor::new(bytes(request)?))?;
        let root = open_root(dir)?;
        for index in 0..zip.len() {
            let mut file = zip.by_index(index)?;
            let name = checked_path(file.name().trim_end_matches('/'))?.to_owned();
            if file.is_dir() {
                continue;
            }
            let mut buf = Vec::new();
            Read::by_ref(&mut file)
                .take((64 << 20) + 1)
                .read_to_end(&mut buf)?;
            ensure!(buf.len() <= 64 << 20, "file too large in export: {name:?}");
            write_file(&root, &name, &buf)?;
        }
        Ok(())
    }

    fn github_pages(&self, id: &str, a: &Args) -> Result<()> {
        let repo = a.first("repo");
        let branch = a.or("branch", "gh-pages");
        let cname = a.first("cname");
        ensure!(
            Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9_.-]+$")?.is_match(repo)
                && !matches!(repo.split_once('/').map(|(_, name)| name), Some("." | "..")),
            "--repo must be OWNER/REPO"
        );
        ensure!(
            valid_name(branch) && !branch.contains(':'),
            "the branch must be one plain name"
        );
        if !cname.is_empty() {
            ensure!(
                cname.len() <= 253
                    && Regex::new(r"^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")?.is_match(cname),
                "bad custom domain {cname:?}"
            );
        }
        let default = gh(&[
            "repo",
            "view",
            repo,
            "--json",
            "defaultBranchRef",
            "--jq",
            ".defaultBranchRef.name",
        ])
        .with_context(|| format!("cannot use {repo} with gh"))?;
        ensure!(
            branch != default,
            "refusing to replace the repository's default branch"
        );

        // Start with an empty working tree. Attach the existing Pages commit as
        // parent without checking out any of its files or following its links.
        let work = tempfile::Builder::new().prefix("canvi-pages-").tempdir()?;
        let git = |args: &[&str]| git(work.path(), args);
        git(&["init", "-q", "--initial-branch", branch])?;
        git(&[
            "remote",
            "add",
            "origin",
            &format!("https://github.com/{repo}.git"),
        ])?;
        if git(&["fetch", "--depth=1", "origin", branch]).is_ok() {
            git(&["reset", "--soft", "FETCH_HEAD"])?;
        }
        self.export_zip(id, work.path(), a.first("v"))?;
        if !cname.is_empty() {
            fs::write(work.path().join("CNAME"), format!("{cname}\n"))?;
        }
        let login = gh(&["api", "user", "--jq", ".login"]).unwrap_or_else(|_| "canvi".into());
        let email = gh(&[
            "api",
            "user",
            "--jq",
            r#""\(.id)+\(.login)@users.noreply.github.com""#,
        ])
        .unwrap_or_else(|_| "canvi@localhost".into());
        git(&["config", "user.name", &login])?;
        git(&["config", "user.email", &email])?;
        git(&["add", "-A"])?;
        if git(&["diff", "--cached", "--quiet"]).is_ok() {
            println!("No changes to publish on {repo}/{branch}.");
        } else {
            let view: View = self.get(&format!("/api/a/{id}"))?;
            let message = format!("Publish {} · Canvi v{}", view.meta.title, view.meta.head);
            git(&["commit", "-q", "-m", &message])?;
            git(&["push", "origin", branch]).context("git push refused (nothing was forced)")?;
        }

        let pages = format!("repos/{repo}/pages");
        let enable = |method: &str| {
            gh(&[
                "api",
                &pages,
                "-X",
                method,
                "-f",
                &format!("source[branch]={branch}"),
                "-f",
                "source[path]=/",
            ])
        };
        enable("POST")
            .or_else(|_| enable("PUT"))
            .context("could not enable GitHub Pages")?;
        let result: Value =
            serde_json::from_str(&gh(&["api", &pages]).unwrap_or_default()).unwrap_or_default();
        let fallback = format!("https://github.com/{repo}/actions?query=pages+deployment");
        let site = result["html_url"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(&fallback);
        let _ = gh(&["repo", "edit", repo, "--homepage", site]);
        println!(
            "Published to GitHub Pages: {site}\nRepository: https://github.com/{repo}\nBranch: {branch}"
        );
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn downloads_are_rooted_and_do_not_modify_link_targets() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().join("download");
        let root = open_root(&dir)?;
        let outside = tmp.path().join("outside");
        fs::write(&outside, "unchanged")?;
        symlink(&outside, dir.join("link"))?;
        symlink(tmp.path(), dir.join("escape"))?;
        fs::hard_link(&outside, dir.join("shared"))?;
        for path in ["../outside", ".git/config", "link", "escape/outside"] {
            assert!(write_file(&root, path, b"unexpected").is_err(), "{path}");
        }
        write_file(&root, "shared", b"new")?;
        write_file(&root, "./assets/icon", b"safe")?;
        assert_eq!(fs::read(dir.join("shared"))?, b"new");
        assert_eq!(fs::read(dir.join("assets/icon"))?, b"safe");
        assert_eq!(fs::read(outside)?, b"unchanged");
        Ok(())
    }
}
