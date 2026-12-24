use super::*;

fn fixture() -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path().to_str().unwrap()).unwrap();
    store
        .create(&mut Meta {
            id: "board".into(),
            owner: "me".into(),
            ..Meta::default()
        })
        .unwrap();
    (dir, store)
}

#[test]
fn links_expire_and_survive_a_restart() {
    let (dir, store) = fixture();
    let path = dir.path().to_str().unwrap();
    assert!(Store::open(path).is_err());
    let expired = store.sign("board", 2, Duration::ZERO);
    assert!(store.verify(&expired).is_none());
    let link = store.sign("board", 2, Duration::from_secs(60));
    assert!(store.verify(&link.replace(".2.", ".4.")).is_none());
    drop(store);
    let reopened = Store::open(path).unwrap();
    assert_eq!(reopened.verify(&link), Some(("board".into(), 2)));
    assert_eq!(reopened.meta("board").unwrap().owner, "me");
}

#[test]
fn simultaneous_creates_have_one_winner_and_one_event() {
    let (_dir, store) = fixture();
    let start = std::sync::Barrier::new(8);
    let results = std::thread::scope(|scope| {
        let threads: Vec<_> = (0..8)
            .map(|n| {
                let (start, store) = (&start, &store);
                scope.spawn(move || {
                    start.wait();
                    store.put_doc(
                        "board",
                        "rows/a",
                        Some(json!({"n":n})),
                        0,
                        false,
                        "me",
                        |_, _, _| Ok(()),
                    )
                })
            })
            .collect();
        threads
            .into_iter()
            .map(|t| t.join().unwrap())
            .collect::<Vec<_>>()
    });
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(
        results
            .iter()
            .filter(|r| matches!(r, Err(StoreError::Conflict(1))))
            .count(),
        7
    );
    let winner = store.get_doc("board", "rows/a").unwrap();
    let rejected = store.put_doc(
        "board",
        "rows/a",
        Some(json!({"tag":"new"})),
        1,
        true,
        "me",
        |_, old, new| {
            assert_eq!(old.unwrap()["n"], new.unwrap()["n"]);
            Err(StoreError::Invalid("rejected".into()))
        },
    );
    assert!(matches!(rejected, Err(StoreError::Invalid(_))));
    assert_eq!(store.get_doc("board", "rows/a").unwrap().data, winner.data);
    let (log, _) = store.subscribe(1, "");
    assert_eq!(log.len(), 1);
    assert_eq!(log[0].data["data"], winner.data);
}

#[test]
fn document_cache_stays_private_and_invalidates_on_write() {
    let (_dir, store) = fixture();
    let write = |p: &str, word: &str| {
        store
            .put_doc(
                "board",
                p,
                Some(json!({"value":word})),
                -1,
                false,
                "me",
                |_, _, _| Ok(()),
            )
            .unwrap()
    };
    write("users/me/notes", "hidden");
    write("_chats/session", "hidden");
    write("rows/a", "First");
    let (_, first) = store.text("board");
    assert!(!first.contains("hidden"));
    assert!(first.contains("first"));
    assert!(Arc::ptr_eq(&first, &store.text("board").1));
    write("rows/a", "Second");
    let (_, second) = store.text("board");
    assert!(!second.contains("first"));
    assert!(second.contains("second"));
}

#[test]
fn two_versions_share_a_blob_and_reject_untrusted_paths() {
    let (dir, store) = fixture();
    for path in [
        "/abs",
        "trailing/",
        "left//right",
        "..",
        "./leaf",
        "a/.b",
        "a/../b",
        "a\\b",
    ] {
        assert!(!safe_path(path));
        assert!(store.doc_path("board", path).is_err());
    }
    let blob = store.put_blob(b"content").unwrap();
    assert_eq!(blob, store.put_blob(b"content").unwrap());
    assert_eq!(fs::read_dir(dir.path().join("blobs")).unwrap().count(), 1);
    let commit = |base| Commit {
        by: "me".into(),
        base,
        put: BTreeMap::from([("file.txt".into(), blob.clone())]),
        ..Commit::default()
    };
    assert!(matches!(
        store.commit("board", commit(3)),
        Err(StoreError::Conflict(0))
    ));
    store.commit("board", commit(0)).unwrap();
    store.commit("board", commit(1)).unwrap();
    assert_eq!(
        store.version("board", 1).unwrap().files,
        store.version("board", 2).unwrap().files
    );
}
