use super::*;
use tempfile::tempdir;

fn image(root: &Path, name: &str) -> PathBuf {
    let path = root.join(name);
    fs::write(&path, b"synthetic image").unwrap();
    path
}
fn open(state: &Authority, root: &Path) -> Snapshot {
    state.open("main", root, true).unwrap()
}
fn operation(state: &Authority, snapshot: &Snapshot, write: bool) -> Operation {
    Operation {
        authority: state.clone(),
        window: "main".into(),
        session_id: snapshot.session_id.clone(),
        image_ids: vec![snapshot.images[0].image_id.clone()],
        write,
        sidecars: true,
        destination: None,
        editor: None,
    }
}

#[test]
fn active_snapshot_orders_natural_names_and_filters_unsupported_entries() {
    let root = tempdir().unwrap();
    image(root.path(), "photo10.jpg");
    image(root.path(), "photo2.jpg");
    image(root.path(), "notes.txt");
    fs::create_dir(root.path().join("directory.jpg")).unwrap();
    let state = Authority::default();
    let opened = open(&state, root.path());
    let expected = vec!["photo2.jpg", "photo10.jpg"];
    assert_eq!(
        opened.images.iter().map(|row| row.image.file_name.as_str()).collect::<Vec<_>>(),
        expected
    );
    let refreshed = state.snapshot("main", &opened.session_id, true).unwrap();
    assert_eq!(
        refreshed.images.iter().map(|row| row.image.file_name.as_str()).collect::<Vec<_>>(),
        expected
    );
}

#[test]
fn delayed_refresh_discovery_allows_selected_photo_work_and_latest_ticket_wins() {
    let root = tempdir().unwrap();
    image(root.path(), "selected.jpg");
    let state = Authority::default();
    let first = open(&state, root.path());
    let op = operation(&state, &first, false);
    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let (resume_tx, resume_rx) = std::sync::mpsc::channel();
    let background = state.clone();
    let session_id = first.session_id.clone();
    let worker = std::thread::spawn(move || {
        let mut candidate = background.begin_refresh("main", &session_id).unwrap();
        started_tx.send(()).unwrap();
        resume_rx.recv().unwrap();
        scan(&mut candidate, None).unwrap();
        background.commit_refresh("main", candidate)
    });
    started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    // This uses the real per-use read lease while discovery is paused.
    op.run(|| Ok(fs::read(&op.paths()?[0]).unwrap())).unwrap();
    image(root.path(), "sibling.jpg");
    let latest = state.snapshot("main", &first.session_id, true).unwrap();
    assert_eq!(latest.images.len(), 2);
    assert!(latest.images.iter().any(|row| row.image_id == first.images[0].image_id));
    resume_tx.send(()).unwrap();
    assert_eq!(worker.join().unwrap().unwrap_err(), "AUTHORITY_OPEN_SUPERSEDED");
}

#[test]
fn refresh_commit_rejects_close_expiry_new_open_and_unavailable_root() {
    for scenario in ["close", "expiry", "open", "root"] {
        let root = tempdir().unwrap();
        let photo = image(root.path(), "selected.jpg");
        let state = Authority::default();
        let first = open(&state, root.path());
        let mut candidate = state.begin_refresh("main", &first.session_id).unwrap();
        scan(&mut candidate, None).unwrap();
        match scenario {
            "close" => state.close("main", &first.session_id).unwrap(),
            "expiry" => state.lock().unwrap().session.as_mut().unwrap().lifetime = Duration::ZERO,
            "open" => {
                state.begin_open("main").unwrap();
            }
            "root" => {
                fs::remove_file(photo).unwrap();
                fs::remove_dir(root.path()).unwrap();
            }
            _ => unreachable!(),
        }
        assert!(state.commit_refresh("main", candidate).is_err(), "{scenario}");
    }
}

#[test]
fn snapshot_wire_carries_session_identity_only_once() {
    let root = tempdir().unwrap();
    image(root.path(), "selected.jpg");
    let snapshot = open(&Authority::default(), root.path());
    let wire = serde_json::to_value(&snapshot).unwrap();
    assert_eq!(wire["sessionId"], snapshot.session_id);
    assert!(wire["images"][0].get("session_id").is_none());
    assert!(wire["images"][0].get("image_id").is_some());
    assert!(wire.get("index_revision").is_none());
}

#[test]
fn canceled_native_open_does_not_permanently_disable_active_session_refresh() {
    let root = tempdir().unwrap();
    image(root.path(), "selected.jpg");
    let state = Authority::default();
    let first = open(&state, root.path());
    state.begin_open("main").unwrap(); // Native picker canceled before open_at.
    assert!(state.snapshot("main", &first.session_id, true).is_ok());
}

#[test]
fn live_scan_avoids_per_entry_canonicalization_but_cached_candidates_are_verified() {
    let root = tempdir().unwrap();
    let candidates: Vec<_> =
        (0..1000).map(|index| image(root.path(), &format!("photo{index}.png"))).collect();
    for index in 0..1000 {
        image(root.path(), &format!("ignored{index}.txt"));
    }
    let state = Authority::default();
    CANONICAL_CALLS.with(|calls| calls.set(0));
    let live = open(&state, root.path());
    let live_calls = CANONICAL_CALLS.with(|calls| calls.get());
    assert_eq!(live.images.len(), 1000);
    assert!(live_calls <= 3, "ordinary live enumeration used {live_calls} canonical calls");
    CANONICAL_CALLS.with(|calls| calls.set(0));
    let cached = state.open_candidates("main", root.path(), true, Some(candidates)).unwrap();
    assert_eq!(cached.images.len(), live.images.len());
    assert!(CANONICAL_CALLS.with(|calls| calls.get()) >= 1000);
    assert_eq!(
        cached.images.iter().map(|image| &image.image).collect::<Vec<_>>(),
        live.images.iter().map(|image| &image.image).collect::<Vec<_>>()
    );
}

#[test]
fn admission_resolves_only_issued_ids_and_curation_reads_do_not_probe_photos() {
    let root = tempdir().unwrap();
    let canonical_root = dunce::canonicalize(root.path()).unwrap();
    let photo = image(&canonical_root, "photo.png");
    let state = Authority::default();
    let snapshot = open(&state, &canonical_root);
    let op = operation(&state, &snapshot, false);
    fs::remove_file(&photo).unwrap();
    CANONICAL_CALLS.with(|calls| calls.set(0));
    assert_eq!(op.paths().unwrap(), vec![photo.clone()]);
    assert_eq!(CANONICAL_CALLS.with(|calls| calls.get()), 0);
    op.run_curation_read(|paths| {
        assert_eq!(paths, vec![photo.to_string_lossy().into_owned()]);
        Ok(())
    })
    .unwrap();
    assert_eq!(CANONICAL_CALLS.with(|calls| calls.get()), 1);
    assert!(op.run::<()>(|| panic!("missing source reached photo IO")).is_err());
    let mut forged = op.clone();
    forged.image_ids[0] = "forged".into();
    assert!(forged.paths().is_err());
    assert!(forged.run_curation_read::<()>(|_| panic!("forged image reached store")).is_err());
    let mut denied = op.clone();
    denied.window = "other".into();
    assert!(denied.paths().is_err());
    state.close("main", &snapshot.session_id).unwrap();
    assert!(op.run_curation_read::<()>(|_| panic!("revoked session reached store")).is_err());
}

#[test]
fn batch_worker_checks_root_once_and_each_source_before_io() {
    let root = tempdir().unwrap();
    image(root.path(), "first.png");
    image(root.path(), "second.png");
    let state = Authority::default();
    let snapshot = open(&state, root.path());
    let mut op = operation(&state, &snapshot, false);
    op.image_ids = snapshot.images.iter().map(|image| image.image_id.clone()).collect();
    CANONICAL_CALLS.with(|calls| calls.set(0));
    op.run(|| Ok(())).unwrap();
    assert_eq!(CANONICAL_CALLS.with(|calls| calls.get()), 3);
}

#[test]
fn thumbnail_admission_identity_tracks_mutations_but_worker_still_checks_sidecars() {
    let root = tempdir().unwrap();
    let photo = image(root.path(), "photo.png");
    let state = Authority::default();
    let snapshot = open(&state, root.path());
    let op = operation(&state, &snapshot, false);
    CANONICAL_CALLS.with(|calls| calls.set(0));
    let first = op.thumbnail_identity().unwrap();
    // Root is validated once; ordinary direct-child photo uses symlink_metadata
    // directly without a redundant per-file canonicalize call.
    assert_eq!(CANONICAL_CALLS.with(|calls| calls.get()), 1);
    fs::write(&photo, b"changed bytes with a new length").unwrap();
    assert_ne!(first, op.thumbnail_identity().unwrap());
    // A directory at a sidecar name is denied by full worker validation, even
    // though admission intentionally checks only the source's identity.
    fs::create_dir(root.path().join("photo.txt")).unwrap();
    assert!(op.thumbnail_identity().is_ok());
    assert!(op
        .run::<()>(|| panic!("invalid sidecar reached thumbnail IO"))
        .unwrap_err()
        .contains("SIDECAR_DENIED"));
}

#[test]
fn session_enumerates_only_supported_files_and_uses_random_opaque_ids() {
    let root = tempdir().unwrap();
    image(root.path(), "photo.png");
    image(root.path(), "secret.txt");
    fs::create_dir(root.path().join("directory.jpg")).unwrap();
    let first = open(&Authority::default(), root.path());
    let second = open(&Authority::default(), root.path());
    assert_eq!(first.images.len(), 1);
    assert_ne!(first.session_id, second.session_id);
    assert_ne!(first.images[0].image_id, second.images[0].image_id);
    for id in [&first.session_id, &first.images[0].image_id] {
        assert!(uuid::Uuid::parse_str(id).is_ok());
        assert!(!id.contains("photo"));
    }
}

#[test]
fn cross_session_closed_and_expired_resources_fail_closed() {
    let root = tempdir().unwrap();
    image(root.path(), "photo.png");
    let state = Authority::default();
    let first = open(&state, root.path());
    let second = open(&state, root.path());
    assert!(state.image("main", &second.session_id, &first.images[0].image_id, true).is_err());
    assert!(state.image("main", &first.session_id, &first.images[0].image_id, false).is_err());
    state.close("main", &second.session_id).unwrap();
    assert!(operation(&state, &second, true).run(|| Ok(())).is_err());
    let third = open(&state, root.path());
    state.lock().unwrap().session.as_mut().unwrap().lifetime = Duration::ZERO;
    assert!(state
        .snapshot("main", &third.session_id, false)
        .unwrap_err()
        .contains("SESSION_EXPIRED"));
}

#[test]
fn refresh_preserves_unchanged_and_modified_ids_but_rename_creates_new_identity() {
    let root = tempdir().unwrap();
    let original = image(root.path(), "photo.png");
    let state = Authority::default();
    let first = open(&state, root.path());
    let old_id = &first.images[0].image_id;
    fs::write(&original, b"changed synthetic bytes").unwrap();
    let refreshed = state.snapshot("main", &first.session_id, true).unwrap();
    assert_eq!(refreshed.images[0].image_id, *old_id);
    assert_eq!(refreshed.images[0].image.size_bytes, 23);
    fs::rename(&original, root.path().join("renamed.png")).unwrap();
    let renamed = state.snapshot("main", &first.session_id, true).unwrap();
    assert_ne!(renamed.images[0].image_id, *old_id);
    assert!(state.image("main", &first.session_id, old_id, true).is_err());
    fs::remove_file(root.path().join("renamed.png")).unwrap();
    assert!(state.snapshot("main", &first.session_id, true).unwrap().images.is_empty());
}

#[test]
fn secondary_reads_shared_session_but_cannot_mutate_or_mint_grants() {
    let root = tempdir().unwrap();
    image(root.path(), "photo.png");
    let state = Authority::default();
    let snapshot = open(&state, root.path());
    assert!(state
        .image("secondary", &snapshot.session_id, &snapshot.images[0].image_id, false)
        .is_ok());
    assert!(state
        .image("secondary", &snapshot.session_id, &snapshot.images[0].image_id, true)
        .is_err());
    assert!(state
        .image("other", &snapshot.session_id, &snapshot.images[0].image_id, false)
        .is_err());
    assert!(state.grant_directory("secondary", root.path()).is_err());
    assert!(state.grant_output("secondary", &root.path().join("out.png")).is_err());
    assert!(state.grant_editor("secondary", &root.path().join("editor.exe")).is_err());
    assert!(state.open("secondary", root.path(), true).is_err());
    assert!(state.close("secondary", &snapshot.session_id).is_err());
    assert!(state.snapshot("secondary", &snapshot.session_id, true).is_err());
}

#[test]
fn destination_names_and_exact_output_grants_reject_escapes_and_wrong_kinds() {
    let root = tempdir().unwrap();
    let state = Authority::default();
    let grant = state.grant_directory("main", root.path()).unwrap();
    for name in [
        "../escape.png",
        "..\\escape.png",
        "/escape.png",
        "C:\\escape.png",
        "file.png:stream",
        "..",
        "CON.png",
        "image.png.",
        "image.png ",
        "not-image.exe",
    ] {
        assert!(state.destination("main", &grant.grant_id, Some(name), true).is_err(), "{name}");
    }
    assert_eq!(
        state.destination("main", &grant.grant_id, Some("safe.png"), true).unwrap(),
        dunce::canonicalize(root.path()).unwrap().join("safe.png")
    );
    let output = state.grant_output("main", &root.path().join("approved.png")).unwrap();
    assert!(state.destination("main", &output.grant_id, Some("different.png"), true).is_err());
    assert!(state.destination("main", &output.grant_id, None, true).is_err());
    assert!(state.destination("secondary", &grant.grant_id, None, true).is_err());
    assert!(state.editor("main", &grant.grant_id).is_err());
    assert!(state.destination("main", "forged-id", None, true).is_err());
}

#[test]
fn queued_trash_move_overwrite_and_editor_operations_revalidate_before_io() {
    let root = tempdir().unwrap();
    image(root.path(), "photo.png");
    let editor = image(root.path(), "editor.exe");
    let state = Authority::default();
    let snapshot = open(&state, root.path());
    let grant = state.grant_directory("main", root.path()).unwrap();
    let editor_grant = state.grant_editor("main", &editor).unwrap();
    for family in ["trash", "move", "overwrite", "editor"] {
        let mut op = operation(&state, &snapshot, true);
        op.image_ids[0] = "forged-image".into();
        assert!(op.run::<()>(|| panic!("unauthorized {family} reached IO")).is_err());
    }
    let mut transfer = operation(&state, &snapshot, true);
    transfer.destination = Some(("forged-grant".into(), None, true));
    assert!(transfer.run::<()>(|| panic!("unauthorized destination reached IO")).is_err());
    let mut launch = operation(&state, &snapshot, true);
    launch.editor = Some("forged-grant".into());
    assert!(launch.run::<()>(|| panic!("unauthorized editor reached process launch")).is_err());
    let mut pending = operation(&state, &snapshot, true);
    pending.destination = Some((grant.grant_id, None, true));
    pending.editor = Some(editor_grant.grant_id);
    state.close("main", &snapshot.session_id).unwrap();
    assert!(pending.run::<()>(|| panic!("closed queued operation reached IO")).is_err());
}

#[test]
fn changed_editor_is_rejected_and_grants_are_deduplicated_bounded_and_revoked() {
    let root = tempdir().unwrap();
    let editor = image(root.path(), "editor.exe");
    let state = Authority::default();
    let grant = state.grant_editor("main", &editor).unwrap();
    fs::write(&editor, b"different executable").unwrap();
    assert!(state.editor("main", &grant.grant_id).is_err());

    // Repeated grants for the same directory deduplicate to a single slot and reuse grant_id.
    let first_dir_grant = state.grant_directory("main", root.path()).unwrap();
    for _ in 0..(MAX_GRANTS + 10) {
        let repeated = state.grant_directory("main", root.path()).unwrap();
        assert_eq!(repeated.grant_id, first_dir_grant.grant_id);
    }
    assert_eq!(state.lock().unwrap().grants.len(), 2);

    // Distinct grants stay bounded to MAX_GRANTS by evicting the oldest entries cleanly.
    let mut distinct_grants = Vec::new();
    for index in 0..=MAX_GRANTS {
        let sub = root.path().join(format!("dest-{index}"));
        fs::create_dir(&sub).unwrap();
        distinct_grants.push(state.grant_directory("main", &sub).unwrap());
    }
    assert_eq!(state.lock().unwrap().grants.len(), MAX_GRANTS);
    assert!(state.destination("main", &distinct_grants[0].grant_id, None, true).is_err());
    assert!(state.destination("main", &distinct_grants[MAX_GRANTS].grant_id, None, true).is_ok());

    let snapshot = open(&state, root.path());
    assert!(state.lock().unwrap().grants.is_empty());
    let fresh = state.grant_directory("main", root.path()).unwrap();
    state.lock().unwrap().grants.get_mut(&fresh.grant_id).unwrap().lifetime = Duration::ZERO;
    assert!(state.destination("main", &fresh.grant_id, None, true).is_err());
    state.revoke_window("main");
    assert!(state.snapshot("main", &snapshot.session_id, false).is_err());
}

#[test]
fn stale_open_completion_cannot_replace_newer_session() {
    let first = tempdir().unwrap();
    image(first.path(), "one.png");
    let second = tempdir().unwrap();
    image(second.path(), "two.png");
    let state = Authority::default();
    let older = state.begin_open("main").unwrap();
    let newer = state.begin_open("main").unwrap();
    let snapshot = state.open_at("main", second.path(), true, None, newer).unwrap();
    assert!(state
        .open_at("main", first.path(), true, None, older)
        .unwrap_err()
        .contains("OPEN_SUPERSEDED"));
    assert_eq!(
        state.snapshot("main", &snapshot.session_id, false).unwrap().images[0].image.file_name,
        "two.png"
    );
    let pending = state.begin_open("main").unwrap();
    state.close("main", &snapshot.session_id).unwrap();
    assert!(state.open_at("main", first.path(), true, None, pending).is_err());
    state.queue_native_drop("main", first.path()).unwrap();
    state.queue_native_drop("main", second.path()).unwrap();
    let native_drop = state.take_drop("main").unwrap().unwrap();
    assert_eq!(native_drop.path, second.path());
    assert!(state.take_drop("main").unwrap().is_none());
    let current = open(&state, first.path());
    assert!(state.open_at("main", &native_drop.path, true, None, native_drop.generation).is_err());
    assert!(state.snapshot("main", &current.session_id, false).is_ok());
    let destination = state.grant_directory("main", first.path()).unwrap();
    assert!(state.close("main", &snapshot.session_id).is_err());
    assert!(state.snapshot("main", &current.session_id, false).is_ok());
    assert!(state.destination("main", &destination.grant_id, None, true).is_ok());
}

#[test]
fn native_dialog_requests_do_not_queue_or_leak_busy_guard() {
    let state = Authority::default();
    let guard = state.begin_native("main").unwrap();
    assert!(state.begin_native("main").is_err());
    assert!(state.begin_native("secondary").is_err());
    drop(guard);
    assert!(state.begin_native("main").is_ok());
}

#[test]
fn discarded_session_cleanup_preserves_newer_pending_native_opens() {
    let first = tempdir().unwrap();
    let second = tempdir().unwrap();
    image(first.path(), "first.png");
    image(second.path(), "second.png");
    let state = Authority::default();
    let old = open(&state, first.path());
    let pending = state.begin_open("main").unwrap();
    state.discard("main", &old.session_id).unwrap();
    assert!(state.image("main", &old.session_id, &old.images[0].image_id, false).is_err());
    let newer = state.open_at("main", second.path(), true, None, pending).unwrap();
    assert!(state.discard("main", &old.session_id).is_err());
    assert!(state.snapshot("main", &newer.session_id, false).is_ok());

    state.queue_native_drop("main", first.path()).unwrap();
    state.discard("main", &newer.session_id).unwrap();
    let drop = state.take_drop("main").unwrap().unwrap();
    let dropped = state.open_at("main", &drop.path, true, None, drop.generation).unwrap();
    let pending = state.begin_open("main").unwrap();
    state.close("main", &dropped.session_id).unwrap();
    assert!(state.open_at("main", second.path(), true, None, pending).is_err());
}

#[test]
fn cached_candidates_are_revalidated_and_single_file_refresh_preserves_identity() {
    let root = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let selected = image(root.path(), "first.png");
    image(root.path(), "sibling.png");
    let unrelated = image(outside.path(), "secret.png");
    let state = Authority::default();
    let snapshot = state
        .open_candidates(
            "main",
            &selected,
            false,
            Some(vec![unrelated, root.path().join("deleted.png"), selected.clone()]),
        )
        .unwrap();
    assert!(snapshot.needs_refresh);
    assert_eq!(snapshot.images.len(), 1);
    assert_eq!(snapshot.selected_image_id.as_ref(), Some(&snapshot.images[0].image_id));
    let refreshed = state.snapshot("main", &snapshot.session_id, true).unwrap();
    assert!(!refreshed.needs_refresh);
    assert_eq!(refreshed.images.len(), 2);
    assert!(refreshed.images.iter().any(|image| image.image_id == snapshot.images[0].image_id));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn executor_captures_authority_and_rejects_revoked_queued_work() {
    use crate::media_executor::{MediaExecutor, Priority};
    use std::sync::mpsc;
    let root = tempdir().unwrap();
    image(root.path(), "photo.png");
    let state = Authority::default();
    let snapshot = open(&state, root.path());
    let executor = MediaExecutor::new(2);
    let (started, ready) = mpsc::channel();
    let (release, wait) = mpsc::channel();
    let held_executor = executor.clone();
    let held = tokio::spawn(async move {
        held_executor
            .execute(None, Priority::ExplicitEdit, None, move || {
                started.send(()).unwrap();
                wait.recv().unwrap();
                Ok(())
            })
            .await
    });
    ready.recv().unwrap();
    let pending_executor = executor.clone();
    let op = operation(&state, &snapshot, true);
    let pending = tokio::spawn(async move {
        scope(
            op,
            pending_executor.execute(
                None,
                Priority::ExplicitEdit,
                None,
                || -> Result<(), String> { panic!("stale queued image reached decoder/write") },
            ),
        )
        .await
    });
    // Explicit edits have a single class slot: this second operation is queued.
    let deadline = Instant::now() + Duration::from_secs(5);
    while executor.stats().queue_depth == 0 {
        assert!(Instant::now() < deadline, "second edit never queued");
        tokio::task::yield_now().await;
    }
    state.close("main", &snapshot.session_id).unwrap();
    release.send(()).unwrap();
    held.await.unwrap().unwrap();
    assert!(pending.await.unwrap().is_err());
    assert!(current_operation().is_none());
    assert_eq!(
        executor.execute(None, Priority::CurrentMetadata, None, || Ok(7u8)).await.unwrap(),
        7
    );
    executor.shutdown();
}

#[cfg(unix)]
fn directory_alias(alias: &Path, target: &Path) {
    std::os::unix::fs::symlink(target, alias).unwrap();
}
#[cfg(windows)]
fn directory_alias(alias: &Path, target: &Path) {
    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(alias)
        .arg(target)
        .output()
        .unwrap();
    assert!(
        status.status.success(),
        "junction fixture creation failed: {}",
        String::from_utf8_lossy(&status.stdout)
    );
}

#[test]
fn real_directory_alias_escapes_and_retargeted_source_and_destination_are_rejected() {
    let root = tempdir().unwrap();
    let outside = tempdir().unwrap();
    image(outside.path(), "outside.png");
    image(root.path(), "inside.png");
    let alias = root.path().join("escape");
    directory_alias(&alias, outside.path());
    let entry =
        fs::read_dir(root.path()).unwrap().flatten().find(|entry| entry.path() == alias).unwrap();
    assert!(!ordinary_entry_at_path(&entry.path(), &entry.metadata().unwrap()));
    assert!(live_entry(&entry, &path_key(&dunce::canonicalize(root.path()).unwrap())).is_none());
    let state = Authority::default();
    let snapshot = state
        .open_candidates("main", root.path(), true, Some(vec![alias.join("outside.png")]))
        .unwrap();
    assert!(snapshot.images.is_empty());
    let destination = root.path().join("destination");
    fs::create_dir(&destination).unwrap();
    let grant = state.grant_directory("main", &destination).unwrap();
    fs::remove_dir(&destination).unwrap();
    directory_alias(&destination, outside.path());
    assert!(state.destination("main", &grant.grant_id, Some("write.png"), true).is_err());
    let source = root.path().join("source");
    fs::create_dir(&source).unwrap();
    image(&source, "inside.png");
    let opened = open(&state, &source);
    fs::remove_file(source.join("inside.png")).unwrap();
    fs::remove_dir(&source).unwrap();
    directory_alias(&source, outside.path());
    assert!(state.image("main", &opened.session_id, &opened.images[0].image_id, false).is_err());
    assert!(operation(&state, &opened, false)
        .run_curation_read::<()>(|_| panic!("changed root reached curation store"))
        .unwrap_err()
        .contains("ROOT_CHANGED"));
}

#[cfg(unix)]
#[test]
fn live_scan_canonicalizes_file_aliases_before_extension_and_containment_checks() {
    let root = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let target = image(root.path(), "inside.png");
    let secret = image(outside.path(), "outside.png");
    std::os::unix::fs::symlink(&target, root.path().join("alias.txt")).unwrap();
    std::os::unix::fs::symlink(&secret, root.path().join("escape.jpg")).unwrap();
    let snapshot = open(&Authority::default(), root.path());
    assert_eq!(snapshot.images.len(), 1);
    assert_eq!(snapshot.images[0].image.path, target.to_string_lossy());
}

#[cfg(windows)]
#[test]
fn live_scan_windows_file_reparse_points_use_canonical_fallback() {
    let root = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let target = image(root.path(), "inside.png");
    let secret = image(outside.path(), "outside.png");
    let alias = root.path().join("alias.txt");
    if let Err(error) = std::os::windows::fs::symlink_file(&target, &alias) {
        if error.raw_os_error() == Some(1314)
            || error.kind() == std::io::ErrorKind::PermissionDenied
        {
            println!("Windows file symlink fixture unavailable without Developer Mode or symlink privilege; junction escape tests still run");
            return;
        }
        panic!("file symlink fixture failed: {error}");
    }
    std::os::windows::fs::symlink_file(&secret, root.path().join("escape.jpg")).unwrap();
    let entry =
        fs::read_dir(root.path()).unwrap().flatten().find(|entry| entry.path() == alias).unwrap();
    assert!(!ordinary_entry_at_path(&entry.path(), &entry.metadata().unwrap()));
    let snapshot = open(&Authority::default(), root.path());
    assert_eq!(snapshot.images.len(), 1);
    assert_eq!(
        snapshot.images[0].image.path,
        dunce::canonicalize(target).unwrap().to_string_lossy()
    );
}

#[cfg(unix)]
#[test]
fn caption_xmp_and_output_file_symlink_escapes_are_rejected() {
    let root = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let photo = image(root.path(), "photo.png");
    let secret = image(outside.path(), "secret.txt");
    let state = Authority::default();
    let snapshot = open(&state, root.path());
    for name in ["photo.txt", "photo.caption", "photo.xmp", "photo.png.xmp", "photo.XMP"] {
        let alias = root.path().join(name);
        std::os::unix::fs::symlink(&secret, &alias).unwrap();
        assert!(
            state.image("main", &snapshot.session_id, &snapshot.images[0].image_id, false).is_err(),
            "{name}"
        );
        fs::remove_file(alias).unwrap();
    }
    let grant = state.grant_directory("main", root.path()).unwrap();
    std::os::unix::fs::symlink(&photo, root.path().join("output.png")).unwrap();
    assert!(state.destination("main", &grant.grant_id, Some("output.png"), true).is_err());
}

#[cfg(windows)]
#[test]
fn windows_case_slash_and_dot_aliases_resolve_consistently() {
    let root = tempdir().unwrap();
    image(root.path(), "Photo.PNG");
    let state = Authority::default();
    let first = open(&state, root.path());
    let alias = root.path().to_string_lossy().to_uppercase().replace('\\', "/") + "/.";
    let second = open(&state, Path::new(&alias));
    assert_eq!(path_key(Path::new(&first.folder_path)), path_key(Path::new(&second.folder_path)));
    assert_eq!(
        first.images[0].image.path.to_lowercase(),
        second.images[0].image.path.to_lowercase()
    );
}

#[cfg(unix)]
#[test]
fn unix_native_backslash_names_keep_distinct_album_and_image_identities() {
    let fixture = tempdir().unwrap();
    let literal_album = fixture.path().join("collection\\2026");
    let nested_album = fixture.path().join("collection").join("2026");
    fs::create_dir_all(&literal_album).unwrap();
    fs::create_dir_all(&nested_album).unwrap();
    let literal_album = dunce::canonicalize(literal_album).unwrap();
    let nested_album = dunce::canonicalize(nested_album).unwrap();
    assert_ne!(path_key(&literal_album), path_key(&nested_album));
    assert!(!contained(&literal_album, &nested_album));
    assert!(!contained(&nested_album, &literal_album));

    let literal_image = image(&literal_album, "set\\photo.png");
    let uppercase_image = image(&literal_album, "Photo.png");
    let lowercase_image = image(&literal_album, "photo.png");
    let nested_image_directory = literal_album.join("set");
    fs::create_dir(&nested_image_directory).unwrap();
    let nested_image = image(&nested_image_directory, "photo.png");
    assert_ne!(path_key(&literal_image), path_key(&nested_image));
    assert_ne!(path_key(&uppercase_image), path_key(&lowercase_image));

    let state = Authority::default();
    let opened = open(&state, &literal_album);
    assert_eq!(opened.images.len(), 3);
    for expected in [&literal_image, &uppercase_image, &lowercase_image] {
        let issued = opened
            .images
            .iter()
            .find(|record| Path::new(&record.image.path) == expected.as_path())
            .unwrap();
        assert_eq!(
            state.image("main", &opened.session_id, &issued.image_id, false).unwrap(),
            *expected
        );
        assert_eq!(
            state.image("main", &opened.session_id, &issued.image_id, true).unwrap(),
            *expected
        );
    }
    let refreshed = state.snapshot("main", &opened.session_id, true).unwrap();
    for issued in &opened.images {
        assert!(refreshed
            .images
            .iter()
            .any(|record| record.image_id == issued.image_id
                && record.image.path == issued.image.path));
    }
}

#[cfg(windows)]
#[test]
fn windows_verbatim_input_keeps_existing_path_keyed_curation_without_migration() {
    let root = tempdir().unwrap();
    let config = tempdir().unwrap();
    let original = image(root.path(), "Photo.PNG");
    let original = dunce::canonicalize(original).unwrap();
    crate::curation::write_curation_updates(
        config.path(),
        vec![crate::curation::ImageCurationUpdate {
            file_path: original.to_string_lossy().into_owned(),
            favorite: true,
            rating: 4,
        }],
        123,
    )
    .unwrap();
    let verbatim = fs::canonicalize(root.path()).unwrap();
    let state = Authority::default();
    let snapshot = open(&state, &verbatim);
    assert!(!snapshot.folder_path.starts_with("\\\\?\\"));
    let path = snapshot.images[0].image.path.clone();
    let metadata = crate::curation::read_curation_metadata_for_paths(
        config.path(),
        std::slice::from_ref(&path),
    )
    .unwrap();
    assert!(metadata[&path].favorite);
    assert_eq!(metadata[&path].rating, 4);
}

#[cfg(unix)]
#[test]
fn unix_scoped_curation_keeps_distinct_native_image_paths() {
    let root = tempdir().unwrap();
    let config = tempdir().unwrap();
    let uppercase = image(root.path(), "Photo.png");
    let lowercase = image(root.path(), "photo.png");
    let literal_backslash = image(root.path(), "set\\photo.png");
    let nested = root.path().join("set");
    fs::create_dir(&nested).unwrap();
    let nested = image(&nested, "photo.png");
    let paths = [uppercase, lowercase, literal_backslash, nested];
    let updates = paths
        .iter()
        .enumerate()
        .map(|(index, path)| crate::curation::ImageCurationUpdate {
            file_path: path.to_string_lossy().into_owned(),
            favorite: true,
            rating: index as i32 + 1,
        })
        .collect();
    crate::curation::write_curation_updates(config.path(), updates, 123).unwrap();
    for (index, path) in paths.iter().enumerate() {
        let path = path.to_string_lossy().into_owned();
        let metadata =
            crate::curation::read_curation_metadata_for_paths(config.path(), &[path.clone()])
                .unwrap();
        assert_eq!(metadata.len(), 1);
        assert_eq!(metadata[&path].rating, index as u8 + 1);
    }
}

#[cfg(windows)]
#[test]
fn windows_file_symlinks_cannot_escape_caption_xmp_or_output_grants() {
    let root = tempdir().unwrap();
    let outside = tempdir().unwrap();
    image(root.path(), "photo.png");
    let secret = image(outside.path(), "secret.txt");
    let state = Authority::default();
    let snapshot = open(&state, root.path());
    for name in
        ["photo.txt", "photo.caption", "photo.xmp", "photo.png.xmp", "photo.XMP", "output.png"]
    {
        let alias = root.path().join(name);
        if let Err(error) = std::os::windows::fs::symlink_file(&secret, &alias) {
            if error.raw_os_error() == Some(1314)
                || error.kind() == std::io::ErrorKind::PermissionDenied
            {
                println!("Windows file symlink fixture unavailable without Developer Mode or symlink privilege; junction escape tests still run");
                return;
            }
            panic!("file symlink fixture failed: {error}");
        }
        if name == "output.png" {
            let grant = state.grant_directory("main", root.path()).unwrap();
            assert!(state.destination("main", &grant.grant_id, Some(name), true).is_err());
        } else {
            assert!(
                state
                    .image("main", &snapshot.session_id, &snapshot.images[0].image_id, false)
                    .is_err(),
                "{name}"
            );
        }
        fs::remove_file(alias).unwrap();
    }
}

#[test]
fn registered_command_surface_has_no_legacy_privileged_path_or_plugin_reveal_bypass() {
    let lib = include_str!("../lib.rs");
    let handler = lib.split(".invoke_handler(").nth(1).unwrap();
    for raw in [
        "commands::is_dir,",
        "commands::scan_folder,",
        "commands::read_folder_index,",
        "commands::refresh_folder_index,",
        "commands::read_curation_metadata,",
        "commands::copy_image_to_folder,",
        "commands::move_image_to_folder,",
    ] {
        assert!(!handler.contains(raw), "{raw}");
    }
    let main_cap = include_str!("../../capabilities/main.json");
    let secondary_cap = include_str!("../../capabilities/secondary.json");
    let tauri_conf = include_str!("../../tauri.conf.json");

    assert!(!main_cap.contains("opener:allow-reveal-item-in-dir"));
    assert!(!main_cap.contains("dialog:default"));
    assert!(main_cap.contains("dialog:allow-confirm"));

    for forbidden_in_secondary in
        ["opener:", "dialog:", "updater:", "process:", "core:webview:allow-create-webview-window"]
    {
        assert!(
            !secondary_cap.contains(forbidden_in_secondary),
            "secondary capability must not grant {forbidden_in_secondary}"
        );
    }

    assert!(
        !tauri_conf.contains("\"**\""),
        "tauri.conf.json must not contain wildcard asset scope"
    );
    assert!(tauri_conf.contains("lightframe-media:"));
    for command in [
        "get_image_metadata",
        "get_image_caption",
        "get_embedded_comfy_metadata",
        "get_preview_image",
        "get_image_tile",
        "get_thumbnail",
        "get_exif_metadata",
        "move_to_trash",
        "restore_last_trashed_image",
        "transfer_images_to_folder",
        "save_rotated_image",
        "save_cropped_copy",
        "save_scaled_copy",
        "overwrite_with_crop",
        "copy_image_to_clipboard",
        "open_in_external_application",
        "reveal_image",
        "reveal_folder",
        "watch_folder",
    ] {
        assert!(handler.contains(&format!("authority::commands::{command},")), "{command}");
    }
}

#[test]
fn output_grants_are_consumed_after_write_and_non_sidecar_ops_skip_sidecar_checks() {
    let root = tempdir().unwrap();
    image(root.path(), "photo.png");
    let state = Authority::default();
    let snapshot = open(&state, root.path());

    // Consuming one-shot output grants allows > MAX_GRANTS exports in a session.
    for index in 0..=MAX_GRANTS {
        let name = format!("export-{index}.json");
        let grant = state.grant_output("main", &root.path().join(&name)).unwrap();
        state.write_approved_output("main", &grant.grant_id, &name, b"{}").unwrap();
        assert!(state.destination("main", &grant.grant_id, Some(&name), false).is_err());
    }

    // Non-sidecar operations skip sidecar checks, while sidecar operations still enforce them.
    fs::create_dir(root.path().join("photo.txt")).unwrap();
    let mut non_sidecar = operation(&state, &snapshot, false);
    non_sidecar.sidecars = false;
    assert!(non_sidecar.run(|| Ok(())).is_ok());
    let sidecar_op = operation(&state, &snapshot, false);
    assert!(sidecar_op.run(|| Ok(())).unwrap_err().contains("SIDECAR_DENIED"));

    // populate pre-filters unsupported extensions before canonicalization.
    CANONICAL_CALLS.with(|calls| calls.set(0));
    let _ = state
        .open_candidates(
            "main",
            root.path(),
            true,
            Some(vec![root.path().join("ignored.txt"), root.path().join("photo.png")]),
        )
        .unwrap();
    // root canonical + directory canonical + validate_root + 1 supported candidate (not ignored.txt)
    assert!(CANONICAL_CALLS.with(|calls| calls.get()) <= 4);
}

#[test]
fn apply_delta_handles_add_modify_remove_and_rename_with_identity_invariants() {
    let root = tempdir().unwrap();
    let alpha = image(root.path(), "alpha.png");
    let state = Authority::default();
    let opened = open(&state, root.path());
    assert_eq!(opened.images.len(), 1);
    let alpha_id = opened.images[0].image_id.clone();

    // 1. Add beta.png -> mints new opaque id.
    let beta = image(root.path(), "beta.png");
    let after_add = state
        .apply_delta(
            "main",
            &opened.session_id,
            &[FolderDeltaChange {
                kind: FolderDeltaChangeKind::Added,
                path: beta.to_string_lossy().into_owned(),
                old_path: None,
            }],
        )
        .unwrap();
    assert_eq!(after_add.images.len(), 2);
    assert_eq!(after_add.images[0].image.file_name, "alpha.png");
    assert_eq!(after_add.images[0].image_id, alpha_id);
    let beta_id = after_add.images[1].image_id.clone();
    assert_ne!(beta_id, alpha_id);
    assert!(uuid::Uuid::parse_str(&beta_id).is_ok());

    // 2. Modify alpha.png -> preserves image_id and updates size_bytes from disk.
    fs::write(&alpha, b"updated synthetic image bytes").unwrap();
    let after_modify = state
        .apply_delta(
            "main",
            &opened.session_id,
            &[FolderDeltaChange {
                kind: FolderDeltaChangeKind::Modified,
                path: alpha.to_string_lossy().into_owned(),
                old_path: None,
            }],
        )
        .unwrap();
    assert_eq!(after_modify.images.len(), 2);
    assert_eq!(after_modify.images[0].image_id, alpha_id);
    assert_eq!(after_modify.images[0].image.size_bytes, 29);

    // 3. Rename beta.png -> gamma.png mints a fresh image_id and revokes beta_id.
    let gamma = root.path().join("gamma.png");
    fs::rename(&beta, &gamma).unwrap();
    let after_rename = state
        .apply_delta(
            "main",
            &opened.session_id,
            &[FolderDeltaChange {
                kind: FolderDeltaChangeKind::Renamed,
                path: gamma.to_string_lossy().into_owned(),
                old_path: Some(beta.to_string_lossy().into_owned()),
            }],
        )
        .unwrap();
    assert_eq!(after_rename.images.len(), 2);
    assert_eq!(after_rename.images[1].image.file_name, "gamma.png");
    let gamma_id = after_rename.images[1].image_id.clone();
    assert_ne!(gamma_id, beta_id);
    assert!(state.image("main", &opened.session_id, &beta_id, false).is_err());
    assert!(state.image("main", &opened.session_id, &gamma_id, false).is_ok());

    // 4. Remove alpha.png -> ignored if still on disk, removed once deleted.
    let still_present = state
        .apply_delta(
            "main",
            &opened.session_id,
            &[FolderDeltaChange {
                kind: FolderDeltaChangeKind::Removed,
                path: alpha.to_string_lossy().into_owned(),
                old_path: None,
            }],
        )
        .unwrap();
    assert_eq!(still_present.images.len(), 2);

    fs::remove_file(&alpha).unwrap();
    let after_remove = state
        .apply_delta(
            "main",
            &opened.session_id,
            &[FolderDeltaChange {
                kind: FolderDeltaChangeKind::Removed,
                path: alpha.to_string_lossy().into_owned(),
                old_path: None,
            }],
        )
        .unwrap();
    assert_eq!(after_remove.images.len(), 1);
    assert_eq!(after_remove.images[0].image.file_name, "gamma.png");
    assert!(state.image("main", &opened.session_id, &alpha_id, false).is_err());
}

#[test]
fn apply_delta_rejects_secondary_window_out_of_root_traversal_and_directory_alias_escapes() {
    let root = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let inside = image(root.path(), "inside.png");
    let external = image(outside.path(), "secret.png");
    let subdir = root.path().join("nested");
    fs::create_dir(&subdir).unwrap();
    let nested = image(&subdir, "nested.png");
    let alias = root.path().join("escape");
    directory_alias(&alias, outside.path());

    let state = Authority::default();
    let opened = open(&state, root.path());

    // Secondary window is denied.
    assert!(state
        .apply_delta(
            "secondary",
            &opened.session_id,
            &[FolderDeltaChange {
                kind: FolderDeltaChangeKind::Modified,
                path: inside.to_string_lossy().into_owned(),
                old_path: None,
            }],
        )
        .unwrap_err()
        .contains("WINDOW_DENIED"));

    // Out-of-root, traversal, nested subdirectory, and junction alias paths are all rejected.
    let traversal = root.path().join("..").join("secret.png");
    let escaped_via_alias = alias.join("secret.png");
    for bad_path in [&external, &nested, &traversal, &escaped_via_alias] {
        for kind in [
            FolderDeltaChangeKind::Added,
            FolderDeltaChangeKind::Modified,
            FolderDeltaChangeKind::Removed,
        ] {
            let err = state
                .apply_delta(
                    "main",
                    &opened.session_id,
                    &[FolderDeltaChange {
                        kind,
                        path: bad_path.to_string_lossy().into_owned(),
                        old_path: None,
                    }],
                )
                .unwrap_err();
            assert!(
                err.contains("PATH_DENIED"),
                "expected PATH_DENIED for {bad_path:?} ({kind:?}), got {err}"
            );
        }
    }

    // Original session state remains untouched.
    let current = state.snapshot("main", &opened.session_id, false).unwrap();
    assert_eq!(current.images.len(), 1);
    assert_eq!(current.images[0].image.file_name, "inside.png");
}

#[test]
fn undo_delete_stack_is_bounded_and_cleared_on_session_replace_or_close() {
    let root = tempdir().unwrap();
    image(root.path(), "keep.jpg");
    let state = Authority::default();
    let first = open(&state, root.path());

    for index in 0..(MAX_DELETED_UNDO_ENTRIES + 4) {
        let path = root.path().join(format!("deleted-{index}.jpg"));
        state.record_deleted_image("main", &first.session_id, path).unwrap();
    }

    {
        let registry = state.lock().unwrap();
        let stack = &registry.session.as_ref().unwrap().deleted_undo_stack;
        assert_eq!(stack.len(), MAX_DELETED_UNDO_ENTRIES);
        assert_eq!(stack.first().unwrap().original_path.file_name().unwrap(), "deleted-4.jpg");
        assert_eq!(
            stack.last().unwrap().original_path.file_name().unwrap(),
            format!("deleted-{}.jpg", MAX_DELETED_UNDO_ENTRIES + 3).as_str()
        );
    }

    // Replacing the session clears the previous undo stack.
    let second = open(&state, root.path());
    assert!(state.restore_last_deleted("main", &second.session_id).unwrap().is_none());
    // Stale session id fails closed.
    assert!(state.restore_last_deleted("main", &first.session_id).is_err());

    // Closing the session clears the undo stack as well.
    state
        .record_deleted_image("main", &second.session_id, root.path().join("deleted-after.jpg"))
        .unwrap();
    state.close("main", &second.session_id).unwrap();
    assert!(state.restore_last_deleted("main", &second.session_id).is_err());
}

#[test]
fn undo_delete_refuses_overwrite_when_file_already_exists_at_original_path() {
    let root = tempdir().unwrap();
    let existing = image(root.path(), "existing.jpg");
    let state = Authority::default();
    let opened = open(&state, root.path());

    state.record_deleted_image("main", &opened.session_id, existing.clone()).unwrap();
    let err = state.restore_last_deleted("main", &opened.session_id).unwrap_err();
    assert!(err.contains("already exists"), "unexpected error: {err}");
    assert_eq!(fs::read(&existing).unwrap(), b"synthetic image");
}

#[test]
fn undo_delete_returns_none_when_empty_and_enforces_main_window() {
    let root = tempdir().unwrap();
    image(root.path(), "photo.jpg");
    let state = Authority::default();
    let opened = open(&state, root.path());

    assert!(state.restore_last_deleted("main", &opened.session_id).unwrap().is_none());
    assert!(state
        .restore_last_deleted("secondary", &opened.session_id)
        .unwrap_err()
        .contains("WINDOW_DENIED"));
    assert!(state
        .record_deleted_image("secondary", &opened.session_id, root.path().join("photo.jpg"))
        .unwrap_err()
        .contains("WINDOW_DENIED"));
}

#[cfg(any(windows, target_os = "linux"))]
#[test]
fn undo_delete_select_matching_trash_item_prefers_newest_matching_entry() {
    let root = tempdir().unwrap();
    let other_root = tempdir().unwrap();
    let target = root.path().join("photo.jpg");
    let items = vec![
        trash::TrashItem {
            id: "old".into(),
            name: "photo.jpg".into(),
            original_parent: root.path().to_path_buf(),
            time_deleted: 100,
        },
        trash::TrashItem {
            id: "other-dir".into(),
            name: "photo.jpg".into(),
            original_parent: other_root.path().to_path_buf(),
            time_deleted: 500,
        },
        trash::TrashItem {
            id: "newest".into(),
            name: "photo.jpg".into(),
            original_parent: root.path().to_path_buf(),
            time_deleted: 300,
        },
        trash::TrashItem {
            id: "other-name".into(),
            name: "other.jpg".into(),
            original_parent: root.path().to_path_buf(),
            time_deleted: 400,
        },
    ];

    let matched = select_matching_trash_item(items, &target).expect("expected matching item");
    assert_eq!(matched.id, std::ffi::OsString::from("newest"));
}

#[test]
fn search_folder_captions_matches_bounded_sidecars_and_skips_oversized_or_empty() {
    let root = tempdir().unwrap();
    let alpha = image(root.path(), "alpha.png");
    let beta = image(root.path(), "beta.png");
    let gamma = image(root.path(), "gamma.png");

    fs::write(alpha.with_extension("txt"), "Golden Hour portrait, 85mm lens").unwrap();
    fs::write(beta.with_extension("txt"), "A".repeat((MAX_CAPTION_FILE_BYTES as usize) + 64))
        .unwrap();
    fs::write(gamma.with_extension("txt"), "Night cityscape neon").unwrap();

    let state = Authority::default();
    let opened = open(&state, root.path());

    // Empty / whitespace query returns empty without error.
    assert!(state.search_folder_captions("main", &opened.session_id, "   ").unwrap().is_empty());

    // Case-insensitive substring match hits alpha only.
    let hits = state.search_folder_captions("main", &opened.session_id, "golden hour").unwrap();
    assert_eq!(hits.len(), 1);
    assert!(hits[0].ends_with("alpha.png"));

    // Oversized > 16 KiB sidecar is skipped even if query matches its repeated content.
    let skipped = state.search_folder_captions("main", &opened.session_id, "aaaa").unwrap();
    assert!(skipped.is_empty());

    // Non-matching query returns empty.
    assert!(state
        .search_folder_captions("main", &opened.session_id, "waterfall")
        .unwrap()
        .is_empty());
}

#[test]
fn search_folder_captions_skips_directory_and_symlink_sidecars() {
    let root = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let dir_img = image(root.path(), "dir_sidecar.png");
    let sym_img = image(root.path(), "sym_sidecar.png");

    // Directory named like a .txt sidecar must be skipped safely.
    fs::create_dir(dir_img.with_extension("txt")).unwrap();

    // Symlink pointing outside root must be skipped safely when symlink creation is permitted.
    let secret = outside.path().join("secret.txt");
    fs::write(&secret, "top_secret_caption_token").unwrap();
    #[cfg(unix)]
    let _ = std::os::unix::fs::symlink(&secret, sym_img.with_extension("txt"));
    #[cfg(windows)]
    let _ = std::os::windows::fs::symlink_file(&secret, sym_img.with_extension("txt"));

    let state = Authority::default();
    let opened = open(&state, root.path());

    let hits = state
        .search_folder_captions("main", &opened.session_id, "top_secret_caption_token")
        .unwrap();
    assert!(hits.is_empty());
}

#[test]
fn resolve_session_image_paths_validates_session_and_returns_valid_paths() {
    let root = tempdir().unwrap();
    let alpha = image(root.path(), "alpha.png");
    let beta = image(root.path(), "beta.png");

    let state = Authority::default();
    let opened = open(&state, root.path());
    assert_eq!(opened.images.len(), 2);

    // Non-main window and foreign session IDs are rejected.
    assert!(state.resolve_session_image_paths("secondary", &opened.session_id, None).is_err());
    assert!(state.resolve_session_image_paths("main", "foreign-session-id", None).is_err());

    // Resolving all session images returns both valid paths.
    let all_paths = state.resolve_session_image_paths("main", &opened.session_id, None).unwrap();
    assert_eq!(all_paths.len(), 2);
    assert!(all_paths.iter().any(|p| path_key(p) == path_key(&canonical(&alpha).unwrap())));
    assert!(all_paths.iter().any(|p| path_key(p) == path_key(&canonical(&beta).unwrap())));

    // Resolving a requested subset returns only valid matching IDs and skips unknown IDs.
    let first_id = opened.images[0].image_id.clone();
    let subset = state
        .resolve_session_image_paths(
            "main",
            &opened.session_id,
            Some(&[first_id, "unknown-id".to_string()]),
        )
        .unwrap();
    assert_eq!(subset.len(), 1);

    // Closing the session rejects further bulk resolution.
    state.close("main", &opened.session_id).unwrap();
    assert!(state.resolve_session_image_paths("main", &opened.session_id, None).is_err());
}

#[test]
fn session_image_resolves_single_record_for_secondary_and_fails_closed() {
    let root = tempdir().unwrap();
    image(root.path(), "alpha.png");
    image(root.path(), "beta.png");

    let state = Authority::default();
    let opened = open(&state, root.path());
    let target = &opened.images[1];

    // Secondary window can fetch a single synchronized image without enumerating all entries.
    let single = state.session_image("secondary", &opened.session_id, &target.image_id).unwrap();
    assert_eq!(single.image_id, target.image_id);
    assert_eq!(single.image.path, target.image.path);

    // Unknown window or unknown image ID fails closed.
    assert_eq!(
        state.session_image("other", &opened.session_id, &target.image_id).unwrap_err(),
        "AUTHORITY_WINDOW_DENIED"
    );
    assert_eq!(
        state.session_image("secondary", &opened.session_id, "missing-id").unwrap_err(),
        "AUTHORITY_IMAGE_DENIED"
    );

    // Closed session fails closed.
    state.close("main", &opened.session_id).unwrap();
    assert_eq!(
        state.session_image("secondary", &opened.session_id, &target.image_id).unwrap_err(),
        "AUTHORITY_SESSION_EXPIRED"
    );
}

#[cfg(windows)]
#[test]
fn path_key_normalizes_windows_verbatim_disk_and_unc_prefixes_while_preserving_volumes() {
    let standard = Path::new(r"C:\Photos\LongFolder\Image.PNG");
    let verbatim = Path::new(r"\\?\C:\Photos\LongFolder\Image.PNG");
    assert_eq!(path_key(standard), path_key(verbatim));

    let root = Path::new(r"C:\Photos\LongFolder");
    let long_file = format!(r"\\?\C:\Photos\LongFolder\{}.png", "x".repeat(260));
    assert!(long_file.len() >= 260);
    assert!(contained(root, Path::new(&long_file)));

    let unc = Path::new(r"\\MediaServer\Share\Album\Photo.jpg");
    let verbatim_unc = Path::new(r"\\?\UNC\MediaServer\Share\Album\Photo.jpg");
    assert_eq!(path_key(unc), path_key(verbatim_unc));
    assert!(contained(Path::new(r"\\mediaserver\share\album"), verbatim_unc));

    // Device volume GUID paths must stay distinct from disk/UNC paths.
    let volume = Path::new(r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\Photo.jpg");
    assert_ne!(
        path_key(volume),
        path_key(Path::new(r"Volume{01234567-89ab-cdef-0123-456789abcdef}\Photo.jpg"))
    );
}

#[test]
fn begin_revoke_window_does_not_block_on_active_operation_lease_and_rejects_new_operations() {
    use std::sync::mpsc;

    let root = tempdir().unwrap();
    image(root.path(), "alpha.png");

    let state = Authority::default();
    let opened = open(&state, root.path());
    let pending_open_gen = state.begin_open("main").unwrap();

    // Hold an operation.read() lease on a background thread (simulating a long codec decode).
    let (lease_acquired_tx, lease_acquired_rx) = mpsc::channel();
    let (release_lease_tx, release_lease_rx) = mpsc::channel();
    let worker_state = state.clone();
    let worker = std::thread::spawn(move || {
        let _guard = worker_state.operation.read().unwrap();
        lease_acquired_tx.send(()).unwrap();
        release_lease_rx.recv().unwrap();
    });
    lease_acquired_rx.recv_timeout(Duration::from_secs(2)).unwrap();

    // begin_revoke_window must return immediately even while operation.read() is held,
    // and must immediately reject new operations and superseded opens.
    state.begin_revoke_window("main");
    assert_eq!(
        state.snapshot("main", &opened.session_id, false).unwrap_err(),
        "AUTHORITY_SESSION_EXPIRED"
    );
    assert_eq!(
        state.open_at("main", root.path(), true, None, pending_open_gen).unwrap_err(),
        "AUTHORITY_OPEN_SUPERSEDED"
    );

    // Background drain completes once the in-flight lease releases.
    let (drained_tx, drained_rx) = mpsc::channel();
    let drain_state = state.clone();
    let drain_thread = std::thread::spawn(move || {
        drain_state.drain_operations();
        drained_tx.send(()).unwrap();
    });
    assert!(drained_rx.recv_timeout(Duration::from_millis(50)).is_err());

    release_lease_tx.send(()).unwrap();
    worker.join().unwrap();
    drained_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    drain_thread.join().unwrap();
}

#[test]
fn cloud_reparse_tag_filter_allows_onedrive_placeholders_and_blocks_symlinks_and_junctions() {
    // OneDrive Files On-Demand cloud placeholder tags (IO_REPARSE_TAG_CLOUD..CLOUD_F) and legacy tag.
    for variant in 0u32..=0xF {
        let tag = IO_REPARSE_TAG_CLOUD | (variant << 12);
        assert!(is_allowed_cloud_reparse_tag(tag), "expected cloud tag {tag:#x} to be allowed");
    }
    assert!(is_allowed_cloud_reparse_tag(IO_REPARSE_TAG_ONEDRIVE));

    // Symlinks, junctions/mount points, arbitrary name-surrogate tags, and unknown tags are rejected.
    assert!(!is_allowed_cloud_reparse_tag(IO_REPARSE_TAG_SYMLINK));
    assert!(!is_allowed_cloud_reparse_tag(IO_REPARSE_TAG_MOUNT_POINT));
    assert!(!is_allowed_cloud_reparse_tag(0xA000_001D)); // IO_REPARSE_TAG_LX_SYMLINK
    assert!(!is_allowed_cloud_reparse_tag(0x8000_001B)); // IO_REPARSE_TAG_APPEXECLINK
    assert!(!is_allowed_cloud_reparse_tag(0x0000_0000));
}

#[test]
fn search_folder_captions_supports_caption_extension_and_utf16_bom_encodings() {
    let root = tempdir().unwrap();
    let alpha = image(root.path(), "alpha.png");
    let beta = image(root.path(), "beta.png");
    let gamma = image(root.path(), "gamma.png");
    let delta = image(root.path(), "delta.png");

    // 1. `.caption` sidecar (UTF-8)
    fs::write(alpha.with_extension("caption"), "Sunset mountain panorama").unwrap();

    // 2. UTF-16 LE BOM `.txt` sidecar
    let mut utf16_le = vec![0xFFu8, 0xFEu8];
    for unit in "Cyberpunk alley rain".encode_utf16() {
        utf16_le.extend_from_slice(&unit.to_le_bytes());
    }
    fs::write(beta.with_extension("txt"), utf16_le).unwrap();

    // 3. UTF-16 BE BOM `.caption` sidecar
    let mut utf16_be = vec![0xFEu8, 0xFFu8];
    for unit in "Alpine lake reflection".encode_utf16() {
        utf16_be.extend_from_slice(&unit.to_be_bytes());
    }
    fs::write(gamma.with_extension("caption"), utf16_be).unwrap();

    // 4. UTF-8 BOM `.txt` sidecar
    let mut utf8_bom = vec![0xEFu8, 0xBBu8, 0xBFu8];
    utf8_bom.extend_from_slice(b"Desert dunes twilight");
    fs::write(delta.with_extension("txt"), utf8_bom).unwrap();

    let state = Authority::default();
    let opened = open(&state, root.path());

    let cap_hits = state.search_folder_captions("main", &opened.session_id, "panorama").unwrap();
    assert_eq!(cap_hits.len(), 1);
    assert!(cap_hits[0].ends_with("alpha.png"));

    let le_hits = state.search_folder_captions("main", &opened.session_id, "cyberpunk").unwrap();
    assert_eq!(le_hits.len(), 1);
    assert!(le_hits[0].ends_with("beta.png"));

    let be_hits = state.search_folder_captions("main", &opened.session_id, "alpine lake").unwrap();
    assert_eq!(be_hits.len(), 1);
    assert!(be_hits[0].ends_with("gamma.png"));

    let bom_hits =
        state.search_folder_captions("main", &opened.session_id, "desert dunes").unwrap();
    assert_eq!(bom_hits.len(), 1);
    assert!(bom_hits[0].ends_with("delta.png"));

    // Over-length query is rejected cleanly.
    let huge_query = "a".repeat(MAX_CAPTION_QUERY_BYTES + 1);
    assert_eq!(
        state.search_folder_captions("main", &opened.session_id, &huge_query).unwrap_err(),
        "AUTHORITY_QUERY_TOO_LONG"
    );
}

#[test]
fn undo_delete_preserves_entry_on_collision_or_failure_and_holds_operation_read_lease() {
    let root = tempdir().unwrap();
    let canonical_root = dunce::canonicalize(root.path()).unwrap();
    let target = image(&canonical_root, "shot.jpg");
    let state = Authority::default();
    let opened = open(&state, &canonical_root);

    state.record_deleted_image("main", &opened.session_id, target.clone()).unwrap();

    // 1. Destination collision must fail WITHOUT popping the undo entry.
    let collision_err = state
        .restore_last_deleted_with("main", &opened.session_id, |_| {
            panic!("restore callback must not run when destination collides");
        })
        .unwrap_err();
    assert!(collision_err.contains("already exists"), "unexpected error: {collision_err}");
    assert_eq!(state.lock().unwrap().session.as_ref().unwrap().deleted_undo_stack.len(), 1);

    // 2. Remove colliding file; simulate a transient Recycle Bin failure -> undo entry stays intact.
    fs::remove_file(&target).unwrap();
    let transient_err = state
        .restore_last_deleted_with("main", &opened.session_id, |_| {
            Err("transient recycle bin failure".to_string())
        })
        .unwrap_err();
    assert!(transient_err.contains("transient"), "unexpected error: {transient_err}");
    assert_eq!(state.lock().unwrap().session.as_ref().unwrap().deleted_undo_stack.len(), 1);

    // 3. Successful restore runs INSIDE Authority.operation.read() lease, pops undo entry,
    //    and re-registers the restored image in the active session snapshot.
    let state_for_check = state.clone();
    let restored = state
        .restore_last_deleted_with("main", &opened.session_id, |restore_path| {
            assert!(
                state_for_check.operation.try_write().is_err(),
                "restore I/O must run inside Authority.operation.read() lease"
            );
            fs::write(restore_path, b"restored synthetic image").map_err(|e| e.to_string())
        })
        .unwrap()
        .expect("expected restored image snapshot");

    assert_eq!(path_key(Path::new(&restored.restored_path)), path_key(&target));
    assert!(state.lock().unwrap().session.as_ref().unwrap().deleted_undo_stack.is_empty());
    assert_eq!(restored.snapshot.images.len(), 1);
    assert_eq!(restored.snapshot.images[0].image.file_name, "shot.jpg");
}

#[test]
fn run_validated_checks_root_sources_and_destination_once_without_redundant_canonicalize() {
    let root = tempdir().unwrap();
    let dest = tempdir().unwrap();
    image(root.path(), "first.png");
    image(root.path(), "second.png");
    let state = Authority::default();
    let snapshot = open(&state, root.path());
    let dest_grant = state.grant_directory("main", dest.path()).unwrap();

    let mut op = operation(&state, &snapshot, true);
    op.image_ids = snapshot.images.iter().map(|image| image.image_id.clone()).collect();
    op.destination = Some((dest_grant.grant_id, None, true));

    CANONICAL_CALLS.with(|calls| calls.set(0));
    let (count, resolved_dest) = op
        .run_validated(|validated| Ok((validated.paths.len(), validated.destination.unwrap())))
        .unwrap();
    assert_eq!(count, 2);
    assert_eq!(path_key(&resolved_dest), path_key(&dunce::canonicalize(dest.path()).unwrap()));
    // 1 root + 2 source images + 1 destination directory = 4 canonicalize calls total.
    assert_eq!(CANONICAL_CALLS.with(|calls| calls.get()), 4);
}

#[test]
fn ipc_batch_limits_reject_oversized_delta_and_image_batches() {
    let root = tempdir().unwrap();
    image(root.path(), "photo.png");
    let state = Authority::default();
    let opened = open(&state, root.path());

    let oversized_changes = vec![
        FolderDeltaChange {
            kind: FolderDeltaChangeKind::Added,
            path: root.path().join("photo.png").to_string_lossy().into_owned(),
            old_path: None,
        };
        MAX_DELTA_CHANGES + 1
    ];
    assert_eq!(
        state.apply_delta("main", &opened.session_id, &oversized_changes).unwrap_err(),
        "AUTHORITY_BATCH_LIMIT"
    );

    let oversized_ids = vec![opened.images[0].image_id.clone(); MAX_IPC_IMAGE_BATCH + 1];
    assert_eq!(
        state.resolve_images("main", &opened.session_id, &oversized_ids, false).unwrap_err(),
        "AUTHORITY_BATCH_LIMIT"
    );
}

#[test]
fn output_grants_are_not_deduplicated_and_consume_independently() {
    let root = tempdir().unwrap();
    let state = Authority::default();

    // Two overlapping single-use output grants for the exact same target must
    // get distinct grant_ids so consuming one never revokes the other.
    let first = state.grant_output("main", &root.path().join("export.png")).unwrap();
    let second = state.grant_output("main", &root.path().join("export.png")).unwrap();
    assert_ne!(first.grant_id, second.grant_id);
    assert!(state.destination("main", &first.grant_id, Some("export.png"), true).is_ok());
    assert!(state.destination("main", &second.grant_id, Some("export.png"), true).is_ok());

    state.consume_output_grant("main", &first.grant_id);
    assert_eq!(
        state.destination("main", &first.grant_id, Some("export.png"), true).unwrap_err(),
        "AUTHORITY_GRANT_DENIED"
    );
    assert!(state.destination("main", &second.grant_id, Some("export.png"), true).is_ok());
    state.consume_output_grant("main", &second.grant_id);
    assert_eq!(
        state.destination("main", &second.grant_id, Some("export.png"), true).unwrap_err(),
        "AUTHORITY_GRANT_DENIED"
    );

    // Differing filename case (important on Windows) must also mint distinct
    // grant_ids and preserve each grant's exact approved filename.
    let upper = state.grant_output("main", &root.path().join("Out.PNG")).unwrap();
    let lower = state.grant_output("main", &root.path().join("out.png")).unwrap();
    assert_ne!(upper.grant_id, lower.grant_id);
    assert!(state.destination("main", &upper.grant_id, Some("Out.PNG"), true).is_ok());
    assert!(state.destination("main", &lower.grant_id, Some("out.png"), true).is_ok());

    state.consume_output_grant("main", &upper.grant_id);
    assert_eq!(
        state.destination("main", &upper.grant_id, Some("Out.PNG"), true).unwrap_err(),
        "AUTHORITY_GRANT_DENIED"
    );
    assert!(state.destination("main", &lower.grant_id, Some("out.png"), true).is_ok());
}
