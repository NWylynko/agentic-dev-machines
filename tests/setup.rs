mod support;
use serde_json::Value;
use std::{
    fs,
    io::Write,
    path::Path,
    process::{Output, Stdio},
};
use support::adm_command;

fn adm(root: &Path, arguments: &[&str], input: &str) -> Output {
    let kubectl = support::cluster_addresses_kubectl(&root.join("bin"));
    let mut child = adm_command()
        .env("HOME", root)
        .env(
            "PATH",
            kubectl.parent().unwrap().display().to_string() + ":/usr/bin:/bin",
        )
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("XDG_DATA_HOME", root.join("data"))
        .args(arguments)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let _ = child.stdin.take().unwrap().write_all(input.as_bytes());
    child.wait_with_output().unwrap()
}

fn assert_ok(output: Output) -> Output {
    assert!(
        output.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

#[test]
fn setup_saves_defaults_used_by_workspace_commands_and_keeps_them_on_rerun() {
    let root = tempfile::tempdir().unwrap();
    // A config from an older adm setup still names a default model and
    // timezone; setup no longer asks for them (TASK-255, ADM-153: they are adm
    // settings' default-model-pi and default-timezone), and the next save
    // drops them.
    let config_path = root.path().join("config/adm/config.json");
    fs::create_dir_all(config_path.parent().unwrap()).unwrap();
    fs::write(
        &config_path,
        r#"{"model":"openai/example-model","timezone":"Europe/Berlin"}"#,
    )
    .unwrap();
    let asked = assert_ok(adm(
        root.path(),
        &["setup"],
        "registry.example/adm-code:v2\n\nreplicated-work\nn\n",
    ));
    let questions = String::from_utf8_lossy(&asked.stdout);
    assert!(
        !questions.contains("model") && !questions.contains("timezone"),
        "{questions}"
    );
    let configured: Value = serde_json::from_slice(&fs::read(&config_path).unwrap()).unwrap();
    assert_eq!(configured["image"], "registry.example/adm-code:v2");
    assert_eq!(
        configured["botImage"],
        "ghcr.io/nwylynko/agentic-dev-machines/adm-bot:latest"
    );
    assert_eq!(configured["storageClass"], "replicated-work");
    assert!(configured.get("model").is_none(), "{configured}");
    assert!(configured.get("timezone").is_none(), "{configured}");
    assert_eq!(configured.as_object().unwrap().len(), 3);

    let output = assert_ok(adm(root.path(), &["manifest", "configured"], ""));
    let manifest: Value = serde_json::from_slice(&output.stdout).unwrap();
    let items = manifest["items"].as_array().unwrap();
    let deployment = items
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap();
    let claim = items
        .iter()
        .find(|item| item["kind"] == "PersistentVolumeClaim")
        .unwrap();
    assert_eq!(
        deployment["spec"]["template"]["spec"]["containers"][0]["image"],
        "registry.example/adm-code:v2"
    );
    assert_eq!(claim["spec"]["storageClassName"], "replicated-work");
    let bot = assert_ok(adm(
        root.path(),
        &["manifest", "configured-bot", "--role", "bot"],
        "",
    ));
    let bot: Value = serde_json::from_slice(&bot.stdout).unwrap();
    let bot_pod = &bot["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap()["spec"]["template"]["spec"];
    assert_eq!(
        bot_pod["containers"][0]["image"],
        "ghcr.io/nwylynko/agentic-dev-machines/adm-bot:latest"
    );
    assert_eq!(bot_pod["containers"].as_array().unwrap().len(), 1);

    assert_ok(adm(root.path(), &["setup"], "\n\n\nn\n"));
    let retained: Value = serde_json::from_slice(&fs::read(&config_path).unwrap()).unwrap();
    assert_eq!(retained, configured);
    assert!(
        !root.path().join("data/adm").exists(),
        "setup must not provision a workspace or change runner state"
    );
    assert!(!root.path().join("config/systemd").exists());
}

#[test]
fn saved_setup_image_is_preserved_even_if_release_metadata_is_unavailable() {
    let root = tempfile::tempdir().unwrap();
    assert_ok(adm(
        root.path(),
        &["setup"],
        "registry.example/kept:v1\n\n\nn\n",
    ));
    let runtime = root.path().join("runtime");
    fs::create_dir_all(&runtime).unwrap();
    assert_ok(adm(
        root.path(),
        &["--project-dir", runtime.to_str().unwrap(), "setup"],
        "\n\n\nn\n",
    ));
    let configured: Value =
        serde_json::from_slice(&fs::read(root.path().join("config/adm/config.json")).unwrap())
            .unwrap();
    assert_eq!(configured["image"], "registry.example/kept:v1");
}
