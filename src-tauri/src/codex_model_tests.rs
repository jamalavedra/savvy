//! Which model answers, seen through the app's own functions and a stand-in for `codex`.

use crate::{
    run_provider_json, settings, validate_settings, CodexAppServer, ProviderRequest,
    BRIEF_OUTPUT_SCHEMA,
};
use serde_json::{json, Value};
use std::{fs, os::unix::fs::PermissionsExt, path::PathBuf, process::Command};
use uuid::Uuid;

/// Acts like Codex 0.144 to 0.180. It starts a thread on any model name and refuses the names the
/// account lacks once a question arrives. Without a name it uses the model in the customer's own
/// configuration, which `exec` ignores as Savvy asks, or the first one on offer.
const STAND_IN: &str = r#"#!/usr/bin/python3
import json, os, sys
account = json.load(open(os.path.join(os.environ["HOME"], "account.json")))
offered = account["offered"]

def reply(model):
    if model in offered: return json.dumps({"model": model}), None
    return "", f"The '{model}' model is not supported when using Codex with a ChatGPT account."

if sys.argv[1] == "exec":
    sys.stdin.read()
    named = "--model" in sys.argv
    text, error = reply(sys.argv[sys.argv.index("--model") + 1] if named else offered[0])
    if error: sys.exit("ERROR: " + error)
    sys.exit(print(text))

if account.get("app-server") == "broken": sys.exit(1)
def send(**message): print(json.dumps(message), flush=True)
threads = []
for line in sys.stdin:
    call = json.loads(line)
    method, params = call["method"], call["params"]
    if method == "model/list" and account.get("model/list") == "missing":
        send(id=call["id"], error={"code": -32600, "message": "unknown variant `model/list`"})
    elif method == "model/list":
        data = [{"model": model, "isDefault": model == offered[0]} for model in offered]
        send(id=call["id"], result={"data": data, "nextCursor": None})
    elif method == "thread/start":
        threads.append(params["model"] or account.get("configured") or offered[0])
        send(id=call["id"], result={"thread": {"id": str(len(threads) - 1)}})
    elif method == "turn/start":
        text, error = reply(threads[int(params["threadId"])])
        send(id=call["id"], result={"turn": {"id": "turn"}})
        if text: send(method="item/agentMessage/delta", params={"turnId": "turn", "delta": text})
        turn = {"id": "turn", "status": "failed" if error else "completed", "error": error and {"message": error}}
        send(method="turn/completed", params={"turn": turn})
    elif "id" in call:
        send(id=call["id"], result={})
"#;

const STAND_IN_HOME: &str = "SAVVY_TEST_CODEX_HOME";

/// Who answers a live question and a brief for a customer with this saved model, or why nobody
/// does. The app finds Codex through the home folder, so the tests run again in a new one.
fn answers(saved: Option<&str>, account: Value) -> [String; 2] {
    let home = std::env::temp_dir().join(format!("savvy-codex-home-{}", Uuid::new_v4()));
    let codex = home.join(".local/bin/codex");
    fs::create_dir_all(codex.parent().unwrap()).unwrap();
    fs::write(&codex, STAND_IN).unwrap();
    fs::set_permissions(&codex, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(home.join("account.json"), account.to_string()).unwrap();
    if let Some(model) = saved {
        let stored = json!({ "onboardingCompleted": true, "codexModel": model });
        fs::write(home.join("settings.json"), stored.to_string()).unwrap();
    }
    let output = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "codex_model_tests::ask_in_a_home_with_a_stand_in",
        ])
        .env("HOME", &home)
        .env(STAND_IN_HOME, &home)
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    let answers = fs::read(home.join("answers.json")).unwrap();
    fs::remove_dir_all(home).unwrap();
    serde_json::from_slice(&answers).unwrap()
}

/// Started by `answers`. In an ordinary test run it does nothing.
#[test]
fn ask_in_a_home_with_a_stand_in() {
    let Some(home) = std::env::var_os(STAND_IN_HOME).map(PathBuf::from) else {
        return;
    };
    let settings = settings::load(&home.join("settings.json"));
    validate_settings(&settings).unwrap();
    let (model, tier) = (&settings.codex_model, &settings.codex_service_tier);
    let live = || -> Result<Value, String> {
        let codex = CodexAppServer::start()?;
        let session_id = Uuid::new_v4();
        codex.prepare_session(session_id, model, tier)?;
        codex
            .generate(session_id, "question", model, tier, "{}", || true, || {})
            .map_err(|failure| failure.to_string())
    };
    let brief = ProviderRequest {
        schema: BRIEF_OUTPUT_SCHEMA,
        result_name: "brief",
        timeout_seconds: 30,
        reasoning_effort: "medium",
        cancellation: None,
    };
    let answers = [
        live(),
        run_provider_json("codex", "evidence", model, tier, brief),
    ]
    .map(|answer| answer.map_or_else(|error| error, |it| it["model"].as_str().unwrap().into()));
    let answers: [String; 2] = answers;
    fs::write(home.join("answers.json"), json!(answers).to_string()).unwrap();
}

#[test]
fn a_saved_retired_model_is_replaced_by_its_successor() {
    let account = json!({ "offered": ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra"] });
    for (saved, answering) in [
        ("gpt-5.6-sol", "gpt-6.2-sol"),
        ("gpt-5.6-terra", "gpt-6.1-terra"),
        ("default", "gpt-6.3-astra"),
    ] {
        assert_eq!(
            answers(Some(saved), account.clone()),
            [answering; 2],
            "{saved}"
        );
    }
}

#[test]
fn a_new_installation_gets_answers() {
    let account = json!({ "offered": ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra"] });
    assert_eq!(answers(None, account), ["gpt-6.2-sol"; 2]);
}

#[test]
fn a_model_that_codex_would_refuse_is_not_asked_for() {
    let account = json!({ "offered": ["gpt-7-sol", "gpt-7-luna"] });
    assert_eq!(answers(Some("gpt-6.2-sol"), account), ["gpt-7-sol"; 2]);
}

/// A newer Codex on the same computer can leave a model in the shared configuration that the
/// older one cannot use either.
#[test]
fn an_older_codex_answers_with_a_model_it_has() {
    let account = json!({ "offered": ["gpt-5.6-luna"], "configured": "gpt-6.3-astra" });
    assert_eq!(answers(Some("gpt-5.6-sol"), account), ["gpt-5.6-luna"; 2]);
}

#[test]
fn a_codex_that_cannot_list_its_models_still_answers() {
    let account = json!({ "offered": ["gpt-7-sol", "gpt-6.2-sol"], "model/list": "missing" });
    assert_eq!(answers(None, account), ["gpt-6.2-sol"; 2]);
    let account = json!({ "offered": ["gpt-7-sol", "gpt-6.2-sol"], "app-server": "broken" });
    assert_eq!(answers(None, account)[1], "gpt-7-sol");
}
