use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;

use desktop_core::host_link::{encode_frame, parse_and_validate_frame};
use serde_json::Value;

fn golden_vectors_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../contracts/golden-vectors/host-link-v2.json")
}

fn assert_json_semantically_equal(expected: &Value, actual: &Value, path: &str) {
    match (expected, actual) {
        (Value::Null, Value::Null) => {}
        (Value::Bool(e), Value::Bool(a)) => {
            assert_eq!(e, a, "JSON bool mismatch at {path}");
        }
        (Value::String(e), Value::String(a)) => {
            assert_eq!(e, a, "JSON string mismatch at {path}");
        }
        (Value::Number(e), Value::Number(a)) => {
            let ef = e.as_f64().expect("expected finite number");
            let af = a.as_f64().expect("actual finite number");
            assert!(
                (ef - af).abs() <= 1e-6,
                "JSON numeric mismatch at {path}: expected={e} actual={a}"
            );
        }
        (Value::Array(e), Value::Array(a)) => {
            assert_eq!(e.len(), a.len(), "JSON array length mismatch at {path}");
            for (idx, (ev, av)) in e.iter().zip(a.iter()).enumerate() {
                assert_json_semantically_equal(ev, av, &format!("{path}[{idx}]"));
            }
        }
        (Value::Object(e), Value::Object(a)) => {
            let e_keys: HashSet<&str> = e.keys().map(String::as_str).collect();
            let a_keys: HashSet<&str> = a.keys().map(String::as_str).collect();
            assert_eq!(e_keys, a_keys, "JSON object keys mismatch at {path}");
            for (k, ev) in e {
                let av = a.get(k).expect("key verified above");
                assert_json_semantically_equal(ev, av, &format!("{path}.{k}"));
            }
        }
        _ => panic!("JSON type mismatch at {path}: expected={expected} actual={actual}"),
    }
}

#[test]
fn valid_golden_vectors_parse_and_round_trip_cleanly() {
    let raw = fs::read_to_string(golden_vectors_path())
        .expect("read contracts/golden-vectors/host-link-v2.json");
    let root: Value = serde_json::from_str(&raw).expect("parse golden vector JSON");
    let valid_frames = root["validFrames"].as_array().expect("validFrames array");
    assert!(
        valid_frames.len() >= 12,
        "expected at least 12 valid golden vectors"
    );

    let mut covered_frames = HashSet::new();
    let mut covered_domains = HashSet::new();

    for entry in valid_frames {
        let id = entry["id"].as_str().expect("vector id");
        let frame_type = entry["frameType"].as_str().expect("frameType");
        let domain = entry["domain"].as_str().expect("domain");
        let expected_value = &entry["frame"];
        let frame_json = serde_json::to_string(expected_value).expect("serialize vector");

        let parsed = parse_and_validate_frame(&frame_json)
            .unwrap_or_else(|err| panic!("valid golden vector '{id}' failed to parse: {err}"));
        let reencoded = encode_frame(&parsed)
            .unwrap_or_else(|err| panic!("valid golden vector '{id}' failed to encode: {err}"));
        let actual_value: Value = serde_json::from_str(&reencoded)
            .unwrap_or_else(|err| panic!("reencoded '{id}' is invalid JSON: {err}"));

        assert_json_semantically_equal(expected_value, &actual_value, id);
        covered_frames.insert(frame_type.to_string());
        covered_domains.insert(domain.to_string());
    }

    let expected_frames: HashSet<String> = ["intent_req", "intent_res", "state_patch", "telemetry"]
        .into_iter()
        .map(String::from)
        .collect();
    let expected_domains: HashSet<String> = ["notebook", "capture", "playback", "vault"]
        .into_iter()
        .map(String::from)
        .collect();
    assert_eq!(covered_frames, expected_frames);
    assert_eq!(covered_domains, expected_domains);
}

#[test]
fn invalid_golden_vectors_are_all_rejected() {
    let raw = fs::read_to_string(golden_vectors_path())
        .expect("read contracts/golden-vectors/host-link-v2.json");
    let root: Value = serde_json::from_str(&raw).expect("parse golden vector JSON");
    let invalid_frames = root["invalidFrames"]
        .as_array()
        .expect("invalidFrames array");
    assert!(
        invalid_frames.len() >= 8,
        "expected at least 8 invalid golden vectors"
    );

    for entry in invalid_frames {
        let id = entry["id"].as_str().expect("vector id");
        let reason = entry["reason"].as_str().expect("reason");
        let frame_json = serde_json::to_string(&entry["frame"]).expect("serialize invalid vector");

        let result = parse_and_validate_frame(&frame_json);
        assert!(
            result.is_err(),
            "expected invalid golden vector '{id}' ({reason}) to be rejected, but got Ok({result:?})"
        );
    }
}

fn contains_word_phrase(haystack: &str, phrase: &str, case_insensitive: bool) -> bool {
    let h = if case_insensitive {
        haystack.to_lowercase()
    } else {
        haystack.to_string()
    };
    let p = if case_insensitive {
        phrase.to_lowercase()
    } else {
        phrase.to_string()
    };
    let mut start = 0usize;
    while let Some(rel) = h[start..].find(&p) {
        let idx = start + rel;
        let end = idx + p.len();
        let left_ok = h[..idx]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_alphanumeric() && c != '_');
        let right_ok = h[end..]
            .chars()
            .next()
            .is_none_or(|c| !c.is_alphanumeric() && c != '_');
        if left_ok && right_ok {
            return true;
        }
        start = idx + 1;
    }
    false
}

fn contains_banned_emoji(text: &str) -> bool {
    text.chars().any(|c| {
        let cp = u32::from(c);
        matches!(
            cp,
            0x1F300..=0x1FAFF
                | 0x2600..=0x27BF
                | 0x2300..=0x23FF
                | 0x2B00..=0x2BFF
                | 0x1F1E6..=0x1F1FF
                | 0x2139
                | 0x25B6
                | 0x2193
                | 0x2570
                | 0xFE0E
                | 0xFE0F
                | 0x200D
        )
    })
}

#[test]
fn router_user_messages_satisfy_canonical_ux_lexicon_rules() {
    let lexicon_path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../contracts/lexicon/ux-rules.json");
    let raw = fs::read_to_string(lexicon_path).expect("read contracts/lexicon/ux-rules.json");
    let lexicon: Value = serde_json::from_str(&raw).expect("parse ux-rules.json");
    let banned = lexicon["bannedJargon"]
        .as_array()
        .expect("bannedJargon array");

    for msg in desktop_core::router::ALL_ROUTER_USER_MESSAGES {
        assert!(!msg.trim().is_empty(), "userMessage must not be blank");
        assert!(
            !contains_banned_emoji(msg),
            "userMessage contains banned emoji: {msg}"
        );
        for rule in banned {
            let term = rule["term"].as_str().expect("term");
            let flags = rule["flags"].as_str().unwrap_or("");
            let case_insensitive = flags.contains('i');
            assert!(
                !contains_word_phrase(msg, term, case_insensitive),
                "userMessage '{msg}' violates banned UX jargon term '{term}'"
            );
        }
    }
}

#[test]
fn intent_request_debug_redacts_secrets_and_outbox_deduplicates_retries() {
    use desktop_core::{
        CredentialVault, HostLinkRouter, InMemorySecretStore, IntentOp, IntentRequest,
        NullPcmInputPort, StorageSyncEngine,
    };

    let raw_req = r#"{
        "frame": "intent_req",
        "intentId": "op_secret_dbg",
        "domain": "vault",
        "op": "vault.updateEndpoint",
        "payload": {
            "config": { "baseUrl": "https://notes.example.com/v1" },
            "writeOnlySecrets": {
                "apiKey": "live-secret-do-not-log-42",
                "cfAccessClientSecret": "cf-secret-do-not-log-99"
            }
        }
    }"#;
    let parsed = desktop_core::parse_and_validate_intent(raw_req).expect("valid intent");
    let debug_text = format!("{parsed:?}");
    assert!(!debug_text.contains("live-secret-do-not-log-42"));
    assert!(!debug_text.contains("cf-secret-do-not-log-99"));
    assert!(debug_text.contains("[REDACTED]"));

    let mut router = HostLinkRouter::new(
        StorageSyncEngine::open_in_memory().unwrap(),
        CredentialVault::new(InMemorySecretStore::new()),
        NullPcmInputPort::default(),
    );
    let save_req = IntentRequest::new(
        "op_idem_course_1",
        IntentOp::NotebookSaveCourse(desktop_core::host_link::SaveCoursePayload {
            id: None,
            title: "Calculus".to_string(),
            color_hex: "#2563EB".to_string(),
            glossary_hint: None,
        }),
    );
    let (r1, _) = router.handle_intent(save_req.clone());
    assert!(r1.is_ok());
    let (r2, patches2) = router.handle_intent(save_req);
    assert!(r2.is_ok());
    assert!(patches2.is_empty(), "idempotent replay must not re-mutate");
    assert_eq!(router.storage().list_courses().unwrap().len(), 1);
}
