mod support;
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
    net::TcpListener,
    os::unix::fs::PermissionsExt,
};
use support::{FakeHttpServer, adm_command, held_port};

#[test]
fn disconnected_lifecycle_guides_the_operator_through_control_plane_setup() {
    let root = tempfile::tempdir().unwrap();
    let kubectl = root.path().join("kubectl");
    fs::write(
        &kubectl,
        r#"#!/usr/bin/python3
import json,sys
if sys.argv[1:3]==['get','nodes']:
 print(json.dumps({'items':[{'metadata':{'name':'node-a'},'status':{'conditions':[{'type':'Ready','status':'True'}]}}]}))
elif sys.argv[1:3]==['get','storageclass']:
 print(json.dumps({'metadata':{'name':'adm-replicated'},'provisioner':'driver.longhorn.io'}))
else: sys.exit(2)
"#,
    )
    .unwrap();
    fs::set_permissions(&kubectl, fs::Permissions::from_mode(0o755)).unwrap();
    let url = format!("http://127.0.0.1:{}", held_port());
    let invoke = |arguments: &[&str]| {
        adm_command()
            .env("XDG_CONFIG_HOME", root.path().join("config"))
            .args(["--state-dir"])
            .arg(root.path().join("state"))
            .args(["--project-dir"])
            .arg(root.path().join("release"))
            .args(["--kubectl"])
            .arg(&kubectl)
            .args(["--lifecycle-url", &url, "--lifecycle-namespace", "adm-test"])
            .args(arguments)
            .output()
            .unwrap()
    };
    let output = invoke(&["list"]);
    assert!(!output.status.success());
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(error.contains("Connection refused"), "{error}");
    assert!(error.contains("adm doctor"), "{error}");

    let output = invoke(&["doctor", "--json"]);
    assert!(output.status.success());
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["cluster"][0]["ready"], true);
    assert_eq!(report["storage"]["status"], "available");
    assert_eq!(report["lifecycle"]["status"], "unavailable");
    assert_eq!(report["lifecycle"]["url"], url);
    let action = report["lifecycle"]["action"].as_str().unwrap();
    assert!(action.contains("adm-test"), "{action}");
    assert!(
        action.contains("deploy/lifecycle/control-plane.yaml"),
        "{action}"
    );
    assert!(action.contains("ADM_LIFECYCLE_TOKEN_FILE"), "{action}");
    assert!(
        action.contains("installation.md#in-cluster-lifecycle-owner"),
        "{action}"
    );

    let output = invoke(&["doctor"]);
    assert!(output.status.success());
    let report = String::from_utf8_lossy(&output.stdout);
    assert!(report.contains(action), "{report}");
    let output = invoke(&["start", "agent"]);
    assert!(!output.status.success());
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(error.contains("adm doctor"), "{error}");
    assert!(error.contains("lifecycle"), "{error}");
    assert!(!root.path().join("state/workspaces.sqlite").exists());
}

#[test]
fn lifecycle_authentication_failure_explains_the_required_client_token() {
    let root = tempfile::tempdir().unwrap();
    let server = FakeHttpServer::start(|listener| {
        let (mut stream, request) = listener.accept();
        assert!(request.starts_with("GET /v1/workspaces "), "{request}");
        let body = r#"{"error":{"code":"UNAUTHORIZED","message":"valid lifecycle bearer token required"}}"#;
        write!(stream, "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
    });
    let url = server.url();
    let output = adm_command()
        .env("XDG_CONFIG_HOME", root.path().join("config"))
        .args(["--state-dir"])
        .arg(root.path().join("state"))
        .args(["--lifecycle-url", &url, "list"])
        .output()
        .unwrap();
    server.finish(&output);
    assert!(!output.status.success());
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(error.contains("401"), "{error}");
    assert!(
        error.contains("valid lifecycle bearer token required"),
        "{error}"
    );
    assert!(error.contains("ADM_LIFECYCLE_TOKEN_FILE"), "{error}");
    assert!(error.contains("same token"), "{error}");
}

/// ADM-236: the test waited forever for a request that never came.
#[test]
fn a_command_that_never_reaches_its_fake_server_fails_the_test_with_its_output() {
    let root = tempfile::tempdir().unwrap();
    let server = FakeHttpServer::start(|listener| drop(listener.accept()));
    let output = adm_command()
        .env("XDG_CONFIG_HOME", root.path().join("config"))
        .args(["list", "--no-such-option"])
        .output()
        .unwrap();
    let failure = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| server.finish(&output)))
        .unwrap_err();
    let failure = failure.downcast_ref::<String>().unwrap();
    assert!(failure.contains("never sent the request"), "{failure}");
    assert!(failure.contains("--no-such-option"), "{failure}");
}

#[test]
fn doctor_reports_missing_storage_and_preserves_lifecycle_failure_causes() {
    let root = tempfile::tempdir().unwrap();
    let kubectl = root.path().join("kubectl");
    fs::write(&kubectl, r#"#!/usr/bin/python3
import json,os,sys
args=sys.argv[1:]
open(os.environ['ADM_DOCTOR_LOG'],'a').write(' '.join(args)+'\n')
if args[:2]==['get','nodes'] and os.environ.get('ADM_DOCTOR_FAIL_NODES'):
 print('Error from server: context unavailable',file=sys.stderr);sys.exit(1)
elif args[:2]==['get','nodes']:
 print(json.dumps({'items':[{'metadata':{'name':'node-a'},'status':{'conditions':[{'type':'Ready','status':'True'}]}}]}))
elif args[:2]==['get','storageclass']:
 name=args[2]
 if name=='adm-replicated':
  print('Error from server (NotFound): storageclasses.storage.k8s.io "adm-replicated" not found',file=sys.stderr);sys.exit(1)
 print(json.dumps({'metadata':{'name':name},'provisioner':'rancher.io/local-path' if name=='local-path' else 'driver.longhorn.io'}))
else: sys.exit(2)
"#).unwrap();
    fs::set_permissions(&kubectl, fs::Permissions::from_mode(0o755)).unwrap();
    let empty_path = root.path().join("empty-bin");
    fs::create_dir(&empty_path).unwrap();
    for (
        storage_class,
        expected_status,
        healthy_lifecycle,
        failed_cluster,
        configured_class,
        healthy_tools,
        missing_lifecycle_status,
    ) in [
        (None, "unavailable", false, false, None, false, false),
        (
            Some("local-path"),
            "node-local",
            false,
            false,
            None,
            false,
            false,
        ),
        (
            Some("replicated-test"),
            "available",
            false,
            false,
            None,
            false,
            false,
        ),
        (
            Some("replicated-test"),
            "available",
            true,
            false,
            None,
            false,
            false,
        ),
        (
            None,
            "available",
            true,
            true,
            Some("configured-test"),
            false,
            false,
        ),
        (
            Some("replicated-test"),
            "available",
            true,
            false,
            Some("configured-test"),
            false,
            false,
        ),
        (
            Some("replicated-test"),
            "available",
            true,
            false,
            None,
            true,
            false,
        ),
        (
            Some("replicated-test"),
            "available",
            true,
            false,
            None,
            false,
            true,
        ),
    ] {
        fs::create_dir_all(root.path().join("config/adm")).unwrap();
        let config_path = root.path().join("config/adm/config.json");
        if let Some(name) = configured_class {
            fs::write(&config_path, json!({"storageClass":name}).to_string()).unwrap();
        } else if config_path.exists() {
            fs::remove_file(&config_path).unwrap();
        }
        let server = FakeHttpServer::start(move |listener| {
            // Two doctor runs of five requests: health, providers, Infisical,
            // the GitHub login and the workspaces, whose health and caches it
            // checks (TASK-176, ADM-82).
            for _ in 0..10 {
                let (mut stream, headers) = listener.accept();
                if headers.starts_with("GET /v1/provider-auth/providers ") {
                    let body = "[]";
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                    continue;
                }
                if headers.starts_with("GET /v1/workspaces ") {
                    // Bots, so doctor looks for no caches in them.
                    let body = json!([
                        {"id":"1","name":"fine","role":"bot","phase":"ready","runtime_status":{"ready":true,"podPhase":"Running"}},
                        {"id":"2","name":"crashing","role":"bot","phase":"ready","runtime_status":{"ready":false,"podPhase":"Running","containerReason":"CrashLoopBackOff"}},
                        {"id":"3","name":"broken","role":"bot","phase":"failed","last_error":"no node has room","runtime_status":null},
                        {"id":"4","name":"resting","role":"coding","phase":"stopped","idle_stop":true,"runtime_status":{"ready":false,"podPhase":"Stopped"}},
                        {"id":"5","name":"gone","role":"bot","phase":"deleted","runtime_status":null},
                    ]);
                    let body = body.to_string();
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                    continue;
                }
                if headers.starts_with("GET /v1/repos/status ") {
                    let body = r#"{"github":{"status":"rejected","account":"octocat"}}"#;
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                    continue;
                }
                if headers.starts_with("GET /v1/infisical/status ") {
                    let body = r#"{"infisical":{"status":"not_configured"}}"#;
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                    continue;
                }
                assert!(headers.starts_with("GET /health "), "{headers}");
                let (status, body) = if missing_lifecycle_status {
                    ("200 OK", json!({}).to_string())
                } else if healthy_lifecycle {
                    (
                        "200 OK",
                        json!({"status":"ok","service":"adm-lifecycle"}).to_string(),
                    )
                } else {
                    ("503 Service Unavailable", json!({"error":{"code":"STORE_UNAVAILABLE","message":"session storage is temporarily unavailable"}}).to_string())
                };
                write!(stream,"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body).unwrap();
            }
        });
        let url = server.url();
        let invoke = |json_output: bool| {
            let mut command = adm_command();
            command
                .env("XDG_CONFIG_HOME", root.path().join("config"))
                .env("ADM_DOCTOR_LOG", root.path().join("kubectl.log"))
                .arg("--state-dir")
                .arg(root.path().join("state"))
                .arg("--kubectl")
                .arg(&kubectl)
                .args(["--lifecycle-url", &url, "doctor"]);
            if !healthy_tools {
                command.env("PATH", &empty_path);
            }
            if failed_cluster {
                command.env("ADM_DOCTOR_FAIL_NODES", "1");
            }
            if let Some(name) = storage_class {
                command.args(["--storage-class", name]);
            }
            if json_output {
                command.arg("--json");
            }
            command.output().unwrap()
        };
        let output = invoke(true);
        if !output.status.success() {
            panic!("doctor failed: {}", String::from_utf8_lossy(&output.stderr));
        }
        let report: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(report["storage"]["status"], expected_status);
        assert_eq!(
            report["storage"]["name"],
            storage_class
                .or(configured_class)
                .unwrap_or("adm-replicated")
        );
        if failed_cluster {
            assert_eq!(report["cluster"], Value::Null);
            assert!(
                report["clusterError"]
                    .as_str()
                    .unwrap()
                    .contains("context unavailable")
            );
        } else {
            assert_eq!(report["cluster"][0]["ready"], true);
        }
        if missing_lifecycle_status {
            assert_eq!(report["lifecycle"]["status"], Value::Null);
        } else if healthy_lifecycle {
            assert_eq!(report["lifecycle"]["status"], "ok");
        } else {
            assert_eq!(report["lifecycle"]["status"], "unavailable");
            assert!(
                report["lifecycle"]["error"]
                    .as_str()
                    .unwrap()
                    .contains("session storage is temporarily unavailable")
            );
        }
        if healthy_tools {
            assert_eq!(report["tools"][0][1], true);
            assert_eq!(report["tools"][1][1], true);
        } else {
            assert!(
                report["tools"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|tool| tool[1] == false)
            );
        }
        if expected_status == "unavailable" {
            assert!(
                report["storage"]["error"]
                    .as_str()
                    .unwrap()
                    .contains("adm-replicated")
            );
        }
        assert!(
            !root.path().join("state/workspaces.sqlite").exists(),
            "diagnostics must not allocate a workspace store"
        );
        let output = invoke(false);
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let human = String::from_utf8_lossy(&output.stdout);
        for label in [
            "Tools:",
            "node:",
            "Cluster:",
            "Storage:",
            "Lifecycle service:",
            "Workspaces:",
            // Stopped and deleted ones are as they should be (ADM-82).
            "warning: 2 of 4 not running",
            "crashing (2): its Pod is not ready (Running): CrashLoopBackOff",
            "broken (3): no node has room",
            "GitHub: login rejected",
            "Infisical:",
            "State:",
        ] {
            assert!(human.contains(label), "missing {label:?}: {human}");
        }
        if healthy_tools {
            assert!(human.contains("node: available"), "{human}");
            assert!(human.contains("git: available"), "{human}");
        }
        if failed_cluster {
            assert!(human.contains("context unavailable"), "{human}");
            assert!(human.contains("Check kubectl access"), "{human}");
        } else {
            assert!(human.contains("node-a: ready"), "{human}");
        }
        if !healthy_lifecycle {
            assert!(
                human.contains("session storage is temporarily unavailable"),
                "{human}"
            );
        }
        if expected_status == "unavailable" {
            assert!(
                human.contains("Next:") && human.contains("adm-replicated"),
                "{human}"
            );
        } else if expected_status == "node-local" {
            assert!(
                human.contains("Warning:") && human.contains("cannot recover a volume"),
                "{human}"
            );
        } else {
            assert!(
                human.contains("Note:") && human.contains("does not prove replication"),
                "{human}"
            );
        }
        if healthy_lifecycle && !missing_lifecycle_status {
            assert!(human.contains("Lifecycle service:\n  ok"), "{human}");
        }
        if missing_lifecycle_status {
            assert!(human.contains("Lifecycle service:\n  unknown"), "{human}");
            assert!(
                !human.contains("Lifecycle service:\n  available"),
                "{human}"
            );
        }
        let kubectl_calls = fs::read_to_string(root.path().join("kubectl.log")).unwrap();
        // Read-only: every call is a get.
        assert!(
            kubectl_calls
                .lines()
                .all(|call| call.starts_with("get ") || call.starts_with("-n adm-system get ")),
            "{kubectl_calls}"
        );
        server.finish(&output);
    }
}

#[test]
fn doctor_reports_an_expired_unrefreshable_provider_login() {
    let root = tempfile::tempdir().unwrap();
    let kubectl = root.path().join("kubectl");
    fs::write(
        &kubectl,
        r#"#!/usr/bin/python3
import json,sys
if sys.argv[1:3]==['get','nodes']:
 print(json.dumps({'items':[{'metadata':{'name':'node-a'},'status':{'conditions':[{'type':'Ready','status':'True'}]}}]}))
elif sys.argv[1:3]==['get','storageclass']:
 print(json.dumps({'metadata':{'name':'adm-replicated'},'provisioner':'driver.longhorn.io'}))
else: sys.exit(2)
"#,
    )
    .unwrap();
    fs::set_permissions(&kubectl, fs::Permissions::from_mode(0o755)).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let mut requests = Vec::new();
        for _ in 0..12 {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 8192];
            let received = stream.read(&mut request).unwrap();
            let headers = String::from_utf8_lossy(&request[..received]).into_owned();
            requests.push(headers.clone());
            let (status, body) = if headers.starts_with("GET /health ") {
                (
                    "200 OK",
                    json!({"status":"ok","service":"adm-lifecycle","release":"sha-new"})
                        .to_string(),
                )
            } else if headers.starts_with("GET /v1/provider-auth/providers ") {
                (
                    "200 OK",
                    json!([{
                        "provider": "xai",
                        "name": "xAI",
                        "status": "login_expired",
                        "authenticated": "oauth",
                        "cause": "xAI OAuth token refresh failed (HTTP 400): invalid_grant"
                    }])
                    .to_string(),
                )
            } else if headers.starts_with("GET /v1/workspaces ") {
                ("200 OK", json!([]).to_string())
            } else {
                (
                    "404 Not Found",
                    json!({"error":{"message":"unexpected doctor request"}}).to_string(),
                )
            };
            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
        requests
    });
    let invoke = |arguments: &[&str]| {
        adm_command()
            .env("XDG_CONFIG_HOME", root.path().join("config"))
            .args(["--state-dir"])
            .arg(root.path().join("state"))
            .args(["--kubectl"])
            .arg(&kubectl)
            .args(["--lifecycle-url", &url, "--lifecycle-namespace", "adm-test"])
            .args(arguments)
            .output()
            .unwrap()
    };
    let output = invoke(&["doctor"]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report = String::from_utf8(output.stdout).unwrap();
    assert!(report.contains("xai: login expired"), "{report}");
    assert!(report.contains("adm login xai"), "{report}");
    let json_output = invoke(&["doctor", "--json"]);
    assert!(json_output.status.success());
    let json_report: Value = serde_json::from_slice(&json_output.stdout).unwrap();
    let providers = json_report["providers"]
        .as_array()
        .unwrap_or_else(|| panic!("providers missing: {json_report}"));
    assert_eq!(providers[0]["provider"], "xai");
    assert_eq!(providers[0]["status"], "login_expired");

    let list = invoke(&["list"]);
    assert!(
        list.status.success(),
        "{}",
        String::from_utf8_lossy(&list.stderr)
    );
    let list = String::from_utf8(list.stdout).unwrap();
    assert!(list.contains("xai: login expired"), "{list}");
    assert!(list.contains("adm login xai"), "{list}");
    drop(server);
}

/// ADM-182: an external MCP replica on another release than the lifecycle
/// gets every token check turned away; doctor names it with both releases.
#[test]
fn doctor_shows_an_external_mcp_replica_on_another_release_than_the_lifecycle() {
    let root = tempfile::tempdir().unwrap();
    let kubectl = root.path().join("kubectl");
    fs::write(
        &kubectl,
        r#"#!/usr/bin/python3
import json,sys
args=sys.argv[1:]
def pod(name,node,release,ready):
 env=[{'name':'ADM_RELEASE','value':release}] if release else []
 return {'metadata':{'name':name},'spec':{'nodeName':node,'containers':[{'name':'external-mcp','env':env}]},'status':{'phase':'Running','conditions':[{'type':'PodScheduled','status':'True'},{'type':'Ready','status':'True' if ready else 'False'}]}}
if args[:2]==['get','nodes']:
 print(json.dumps({'items':[{'metadata':{'name':'node-a'},'status':{'conditions':[{'type':'Ready','status':'True'}]}}]}))
elif args[:2]==['get','storageclass']:
 print(json.dumps({'metadata':{'name':'adm-replicated'},'provisioner':'driver.longhorn.io'}))
elif args[:4]==['-n','adm-system','get','configmap'] and args[4]=='adm-external-mcp':
 print(json.dumps({'data':{'url':'https://adm.example.com/mcp'}}))
elif args[:4]==['-n','adm-system','get','pods'] and 'app.kubernetes.io/name=adm-external-mcp' in args:
 pending={'metadata':{'name':'adm-external-mcp-new-2'},'spec':{'containers':[{'name':'external-mcp','env':[{'name':'ADM_RELEASE','value':'sha-new'}]}]},'status':{'phase':'Pending','conditions':[{'type':'PodScheduled','status':'False','message':'0/3 nodes are available: 3 Insufficient memory.'}]}}
 gone=dict(pod('adm-external-mcp-gone','node-c','sha-older',False)); gone['metadata']={'name':'adm-external-mcp-gone','deletionTimestamp':'2026-12-15T22:00:00Z'}
 print(json.dumps({'items':[pod('adm-external-mcp-new-1','node-a','sha-new',True),pod('adm-external-mcp-old','node-b','sha-old',False),pending,gone]}))
else: sys.exit(2)
"#,
    )
    .unwrap();
    fs::set_permissions(&kubectl, fs::Permissions::from_mode(0o755)).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut request = [0u8; 8192];
            let received = stream.read(&mut request).unwrap();
            let headers = String::from_utf8_lossy(&request[..received]).into_owned();
            let body = if headers.starts_with("GET /health ") {
                json!({"status":"ok","service":"adm-lifecycle","release":"sha-new"})
            } else if headers.starts_with("GET /v1/infisical/status ") {
                json!({"infisical":{"status":"not_configured"}})
            } else {
                json!([])
            }
            .to_string();
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
    });
    let invoke = |arguments: &[&str]| {
        adm_command()
            .env("XDG_CONFIG_HOME", root.path().join("config"))
            .args(["--state-dir"])
            .arg(root.path().join("state"))
            .args(["--kubectl"])
            .arg(&kubectl)
            .args(["--lifecycle-url", &url])
            .args(arguments)
            .output()
            .unwrap()
    };
    let output = invoke(&["doctor"]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report = String::from_utf8(output.stdout).unwrap();
    for expected in [
        "External MCP:",
        "serving https://adm.example.com/mcp",
        "lifecycle release: sha-new",
        "adm-external-mcp-new-1 on node-a: release sha-new, ready",
        "adm-external-mcp-old on node-b: release sha-old, not ready",
        "Warning: adm-external-mcp-old runs adm sha-old, but the lifecycle runs sha-new",
        "Warning: adm-external-mcp-new-2 is not ready (Pending): not scheduled: 0/3 nodes are available: 3 Insufficient memory.",
    ] {
        assert!(report.contains(expected), "{expected:?} missing:\n{report}");
    }
    assert!(!report.contains("adm-external-mcp-gone"), "{report}");
    let json_output = invoke(&["doctor", "--json"]);
    assert!(json_output.status.success());
    let external: Value =
        serde_json::from_slice::<Value>(&json_output.stdout).unwrap()["externalMcp"].clone();
    assert_eq!(external["status"], "warning", "{external}");
    assert_eq!(external["lifecycleRelease"], "sha-new");
    assert_eq!(
        external["replicas"]
            .as_array()
            .unwrap()
            .iter()
            .map(|replica| (
                replica["name"].clone(),
                replica["release"].clone(),
                replica["ready"].clone()
            ))
            .collect::<Vec<_>>(),
        vec![
            (
                json!("adm-external-mcp-new-1"),
                json!("sha-new"),
                json!(true)
            ),
            (
                json!("adm-external-mcp-old"),
                json!("sha-old"),
                json!(false)
            ),
            (
                json!("adm-external-mcp-new-2"),
                json!("sha-new"),
                json!(false)
            ),
        ]
    );
}

/// TASK-87: the operator sees each node's real disk use, warnings before
/// Longhorn refuses new workspaces (85%) and before k3s evicts Pods (95%),
/// the biggest workspaces, and drift in the Longhorn settings ADM applies.
#[test]
fn doctor_reports_node_disk_against_longhorn_and_eviction_lines_and_longhorn_drift() {
    let root = tempfile::tempdir().unwrap();
    let kubectl = root.path().join("kubectl");
    fs::write(
        &kubectl,
        r#"#!/usr/bin/python3
import json,sys
G=2**30
a=sys.argv[1:]
node=lambda n,used: {'metadata':{'name':n},'status':{'diskStatus':{'d':{'storageMaximum':100*G,'storageAvailable':(100-used)*G}}}}
if a[:2]==['get','nodes']:
 print(json.dumps({'items':[{'metadata':{'name':n},'status':{'conditions':[{'type':'Ready','status':'True'}]}} for n in ['k1','k2','k3']]}))
elif a[:3]==['get','storageclass','adm-scratch']:
 print(json.dumps({'metadata':{'name':'adm-scratch'},'provisioner':'driver.longhorn.io','parameters':{'numberOfReplicas':'1','dataLocality':'strict-local','fsType':'ext4','dataEngine':'v1'}}))
elif a[:2]==['get','storageclass']:
 print(json.dumps({'metadata':{'name':a[2]},'provisioner':'driver.longhorn.io'}))
elif a[:2]==['get','nodes.longhorn.io']:
 print(json.dumps({'items':[node('k1',50),node('k2',86),node('k3',91)]}))
elif a[:2]==['get','volumes.longhorn.io']:
 v=lambda ns,size: {'status':{'kubernetesStatus':{'namespace':ns,'pvcName':'work'},'actualSize':size}}
 print(json.dumps({'items':[v('adm-bbbb',1*G),v('adm-aaaa',3*G),v('adm-aaaa',1*G),v('outline',2*G)]}))
elif a[:2]==['get','settings.longhorn.io']:
 s=lambda n,v: {'metadata':{'name':n},'value':v}
 print(json.dumps({'items':[s('storage-minimal-available-percentage','25'),s('storage-over-provisioning-percentage','2500'),s('remove-snapshots-during-filesystem-trim','true')]}))
elif a[:2]==['get','recurringjobs.longhorn.io']:
 print('Error from server (NotFound): recurringjobs.longhorn.io "adm-filesystem-trim" not found',file=sys.stderr); sys.exit(1)
elif a[:2]==['get','--raw'] and a[2].endswith('/proxy/stats/summary'):
 print(json.dumps({'node':{'runtime':{'imageFs':{'usedBytes':30*G}}}}))
else: print('unexpected '+repr(a),file=sys.stderr); sys.exit(2)
"#,
    )
    .unwrap();
    fs::set_permissions(&kubectl, fs::Permissions::from_mode(0o755)).unwrap();
    let url = format!("http://127.0.0.1:{}", held_port());
    let invoke = |arguments: &[&str]| {
        adm_command()
            .env("XDG_CONFIG_HOME", root.path().join("config"))
            .args(["--state-dir"])
            .arg(root.path().join("state"))
            .args(["--kubectl"])
            .arg(&kubectl)
            .args(["--lifecycle-url", &url, "--lifecycle-namespace", "adm-test"])
            .args(arguments)
            .output()
            .unwrap()
    };
    let output = invoke(&["doctor", "--json"]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    let disk = &report["disk"];
    let levels: Vec<_> = disk["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|node| {
            (
                node["node"].as_str().unwrap(),
                node["usedPercent"].as_u64().unwrap(),
                node["level"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        levels,
        [("k1", 50, "ok"), ("k2", 86, "warning"), ("k3", 91, "error")]
    );
    assert_eq!(disk["nodes"][0]["imagesBytes"], json!(30u64 << 30));

    let output = invoke(&["doctor"]);
    assert!(output.status.success());
    let text = String::from_utf8_lossy(&output.stdout);
    for expected in [
        "Disk:",
        "k1: 50% used (50.0Gi of 100.0Gi), images 30.0Gi",
        "Warning: k2 is 86% used: Longhorn refuses new workspaces above 85% and the kubelet is deleting unused images.",
        "Error: k3 is 91% used: k3s evicts Pods at 95%.",
        "Biggest workspaces: adm-aaaa 4.0Gi, adm-bbbb 1.0Gi",
        "Warning: Longhorn setting storage-minimal-available-percentage is 25, ADM sets 15",
        "Warning: Longhorn RecurringJob adm-filesystem-trim is missing",
        "Next: run `adm update` to reapply ADM's Longhorn settings",
    ] {
        assert!(text.contains(expected), "missing {expected:?} in:\n{text}");
    }
    assert!(
        !text.contains("outline"),
        "only ADM workspaces are named: {text}"
    );
}

/// `adm doctor`'s Failover section, text and JSON, for a cluster with these
/// nodes, Deployments and failover Pods. A null fails that kubectl call.
fn failover_doctor(nodes: usize, deployments: Value, pods: Value) -> (String, Value) {
    let root = tempfile::tempdir().unwrap();
    let kubectl = root.path().join("kubectl");
    let nodes = (0..nodes)
        .map(|index| json!({"metadata":{"name":format!("node-{index}")},"status":{"conditions":[{"type":"Ready","status":"True"}]}}))
        .collect::<Vec<_>>();
    for (file, answer) in [
        ("nodes", json!({ "items": nodes })),
        ("deployments", deployments),
        ("pods", pods),
    ] {
        fs::write(root.path().join(file), answer.to_string()).unwrap();
    }
    fs::write(
        &kubectl,
        r#"#!/usr/bin/python3
import json,os,sys
args=sys.argv[1:]
def answer(name):
 value=json.load(open(os.path.join(os.path.dirname(__file__),name)))
 if value is None: sys.exit('Error from server (Forbidden): '+name+' is forbidden')
 if value!='': print(json.dumps(value))
if args[:2]==['get','nodes']: answer('nodes')
elif args[:5]==['-n','adm-system','get','deployments','adm-failover']: answer('deployments')
elif args[:4]==['-n','adm-system','get','pods'] and 'app.kubernetes.io/name=adm-failover' in args: answer('pods')
else: sys.exit(2)
"#,
    )
    .unwrap();
    fs::set_permissions(&kubectl, fs::Permissions::from_mode(0o755)).unwrap();
    // Read through kubectl alone: it still works while the lifecycle is down.
    let url = format!("http://127.0.0.1:{}", held_port());
    let invoke = |arguments: &[&str]| {
        let output = adm_command()
            .env("XDG_CONFIG_HOME", root.path().join("config"))
            .args(["--state-dir"])
            .arg(root.path().join("state"))
            .args(["--kubectl"])
            .arg(&kubectl)
            .args(["--lifecycle-url", &url])
            .args(arguments)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    };
    let text = invoke(&["doctor"]);
    let section = text
        .split_once("Failover:\n")
        .unwrap_or_else(|| panic!("no Failover section:\n{text}"))
        .1
        .lines()
        .take_while(|line| line.starts_with("  "))
        .map(|line| format!("{}\n", line.trim_start()))
        .collect();
    let report: Value = serde_json::from_str(&invoke(&["doctor", "--json"])).unwrap();
    (section, report["failover"].clone())
}

fn failover_pod_spec(container: &str, release: &str) -> Value {
    json!({"containers":[{
        "name":container,
        "image":format!("registry.test/adm-control@{release}"),
        "env":[{"name":"ADM_RELEASE","value":release}],
    }]})
}

fn failover_deployments() -> Value {
    json!({"items":[
        {"metadata":{"name":"adm-failover"},"spec":{"replicas":2,"template":{"spec":failover_pod_spec("failover", "sha-new")}}},
        {"metadata":{"name":"adm-lifecycle"},"spec":{"replicas":1,"template":{"spec":failover_pod_spec("lifecycle", "sha-new")}}},
    ]})
}

fn running_failover_pod(name: &str, node: &str, release: &str) -> Value {
    let mut spec = failover_pod_spec("failover", release);
    spec["nodeName"] = json!(node);
    json!({"metadata":{"name":name},"spec":spec,"status":{"phase":"Running","conditions":[
        {"type":"PodScheduled","status":"True"},{"type":"Ready","status":"True"},
    ]}})
}

fn unscheduled_failover_pod(name: &str) -> Value {
    json!({"metadata":{"name":name},"spec":failover_pod_spec("failover", "sha-new"),"status":{"phase":"Pending","conditions":[
        {"type":"PodScheduled","status":"False","message":"no node fits: 1 node(s) didn't match pod anti-affinity rules."},
    ]}})
}

#[test]
fn doctor_says_in_one_line_that_failover_is_healthy() {
    let mut leaving = running_failover_pod("adm-failover-leaving", "node-2", "sha-old");
    leaving["metadata"]["deletionTimestamp"] = json!("2026-12-22T19:00:00Z");
    let (section, report) = failover_doctor(
        3,
        failover_deployments(),
        json!({"items":[
            running_failover_pod("adm-failover-a", "node-0", "sha-new"),
            running_failover_pod("adm-failover-b", "node-1", "sha-new"),
            leaving,
        ]}),
    );
    assert_eq!(
        section,
        "2 of 2 replicas ready, on the lifecycle's release\n"
    );
    assert_eq!(report["status"], "ok", "{report}");
    assert_eq!(report["wanted"], 2);
    assert_eq!(report["ready"], 2);
    assert_eq!(report["lifecycleRelease"], "sha-new");
    assert_eq!(report["replicas"].as_array().unwrap().len(), 2, "{report}");
    assert_eq!(report["replicas"][0]["release"], "sha-new");
}

#[test]
fn doctor_warns_when_no_failover_replica_is_ready_and_says_why() {
    let mut pod = running_failover_pod("adm-failover-a", "node-0", "sha-new");
    pod["status"] = json!({"phase":"Pending","conditions":[
        {"type":"PodScheduled","status":"True"},{"type":"Ready","status":"False"},
    ],"containerStatuses":[{"name":"failover","state":{"waiting":{"reason":"ImagePullBackOff","message":"Back-off pulling image"}}}]});
    let (section, report) = failover_doctor(3, failover_deployments(), json!({ "items": [pod] }));
    for expected in [
        "0 of 2 replicas ready\n",
        "Warning: adm-failover-a is not ready (Pending): ImagePullBackOff: Back-off pulling image\n",
        "Warning: no replica is ready, so workspaces won't be moved off a dead node: see kubectl -n adm-system describe pods -l app.kubernetes.io/name=adm-failover\n",
    ] {
        assert!(
            section.contains(expected),
            "{expected:?} missing:\n{section}"
        );
    }
    assert_eq!(report["status"], "warning", "{report}");
    assert_eq!(report["ready"], 0);

    // No Pod at all: only the Deployment can say why.
    let (section, _) = failover_doctor(3, failover_deployments(), json!({"items":[]}));
    assert!(
        section.contains("see kubectl -n adm-system describe deployment adm-failover\n"),
        "{section}"
    );
    // One ready Pod and no second one, such as over a quota: not healthy.
    let (section, report) = failover_doctor(
        3,
        failover_deployments(),
        json!({"items":[running_failover_pod("adm-failover-a", "node-0", "sha-new")]}),
    );
    assert!(
        section.contains("Warning: only 1 of 2 replicas exist: "),
        "{section}"
    );
    assert_eq!(report["status"], "warning", "{report}");
    // Not installed: kubectl prints nothing with --ignore-not-found.
    let (section, report) = failover_doctor(3, json!(""), json!({"items":[]}));
    assert!(
        section.contains("Warning: adm-failover is not installed in namespace adm-system"),
        "{section}"
    );
    assert_eq!(report["status"], "warning", "{report}");
}

#[test]
fn doctor_names_a_failover_replica_on_another_release_than_the_lifecycle() {
    // From before its Pods named their release: known by its image.
    let mut unnamed = running_failover_pod("adm-failover-older", "node-1", "sha-older");
    unnamed["spec"]["containers"][0]["env"] = json!([]);
    let (section, report) = failover_doctor(
        3,
        failover_deployments(),
        json!({"items":[running_failover_pod("adm-failover-old", "node-0", "sha-old"), unnamed]}),
    );
    for expected in [
        "2 of 2 replicas ready\n",
        "Warning: adm-failover-old runs adm sha-old, but the lifecycle runs adm sha-new. Run adm update",
        "Warning: adm-failover-older runs image registry.test/adm-control@sha-older, but the lifecycle runs adm sha-new. Run adm update",
    ] {
        assert!(
            section.contains(expected),
            "{expected:?} missing:\n{section}"
        );
    }
    assert_eq!(report["status"], "warning", "{report}");
    assert_eq!(report["replicas"][0]["release"], "sha-old");

    // Right after the update that adds the name, an unnamed Pod can still run
    // the lifecycle's image; that is not another release.
    let mut same = running_failover_pod("adm-failover-a", "node-0", "sha-new");
    same["spec"]["containers"][0]["env"] = json!([]);
    let (_, report) = failover_doctor(
        3,
        failover_deployments(),
        json!({"items":[same, running_failover_pod("adm-failover-b", "node-1", "sha-new")]}),
    );
    assert_eq!(report["status"], "ok", "{report}");
}

#[test]
fn doctor_expects_a_pending_second_failover_replica_on_a_single_node_only() {
    let pods = json!({"items":[
        running_failover_pod("adm-failover-a", "node-0", "sha-new"),
        unscheduled_failover_pod("adm-failover-b"),
    ]});
    let (section, report) = failover_doctor(1, failover_deployments(), pods.clone());
    assert_eq!(
        section,
        "1 of 2 replicas ready, on the lifecycle's release\n\
         Note: adm-failover-b stays Pending: replicas never share a node, and this cluster has one\n"
    );
    assert_eq!(report["status"], "ok", "{report}");

    // With more nodes, the same Pod has no such excuse.
    let (section, report) = failover_doctor(3, failover_deployments(), pods);
    assert!(
        section.contains(
            "Warning: adm-failover-b is not ready (Pending): not scheduled: no node fits"
        ),
        "{section}"
    );
    assert_eq!(report["status"], "warning", "{report}");
    // Nor when it is the only one, even on one node.
    let (_, report) = failover_doctor(
        1,
        failover_deployments(),
        json!({"items":[unscheduled_failover_pod("adm-failover-b")]}),
    );
    assert_eq!(report["status"], "warning", "{report}");
}

#[test]
fn doctor_never_calls_failover_healthy_when_it_could_not_check() {
    let pods = json!({"items":[running_failover_pod("adm-failover-a", "node-0", "sha-new")]});
    for (deployments, pods, denied) in [
        (Value::Null, pods, "deployments"),
        (failover_deployments(), Value::Null, "pods"),
    ] {
        let (section, report) = failover_doctor(3, deployments, pods);
        assert!(section.starts_with("couldn't check: "), "{section}");
        assert!(
            section.contains(&format!("{denied} is forbidden")),
            "{section}"
        );
        assert_eq!(report["status"], "unavailable", "{report}");
    }
}

/// ADM-393 (piece 5e): `adm doctor` warns when `agy` is signed in and no
/// `adm-agy-gateway` replica is ready, reports ok when one is ready, and prints
/// nothing when `agy` is not signed in.
#[test]
fn doctor_reports_agy_gateway_only_when_agy_is_signed_in() {
    let run = |providers: Value, deployment: Value, pods: Value| -> (String, Value) {
        let root = tempfile::tempdir().unwrap();
        let kubectl = root.path().join("kubectl");
        for (file, answer) in [("deployment", deployment), ("pods", pods)] {
            fs::write(root.path().join(file), answer.to_string()).unwrap();
        }
        fs::write(
            &kubectl,
            r#"#!/usr/bin/python3
import json,os,sys
args=sys.argv[1:]
def answer(name):
 value=json.load(open(os.path.join(os.path.dirname(__file__),name)))
 if value is None: sys.exit('Error from server (Forbidden): '+name+' is forbidden')
 if value!='': print(json.dumps(value))
if args[:2]==['get','nodes']:
 print(json.dumps({'items':[{'metadata':{'name':'node-a'},'status':{'conditions':[{'type':'Ready','status':'True'}]}}]}))
elif args[:2]==['get','storageclass']:
 print(json.dumps({'metadata':{'name':'adm-replicated'},'provisioner':'driver.longhorn.io'}))
elif args[:5]==['-n','adm-system','get','deployment','adm-agy-gateway']:
 answer('deployment')
elif args[:4]==['-n','adm-system','get','pods'] and 'app.kubernetes.io/name=adm-agy-gateway' in args:
 answer('pods')
else: sys.exit(2)
"#,
        )
        .unwrap();
        fs::set_permissions(&kubectl, fs::Permissions::from_mode(0o755)).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let providers_body = providers.to_string();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let mut request = [0u8; 8192];
                let Ok(received) = stream.read(&mut request) else {
                    continue;
                };
                if received == 0 {
                    continue;
                }
                let headers = String::from_utf8_lossy(&request[..received]).into_owned();
                let body = if headers.starts_with("GET /health ") {
                    json!({"status":"ok","service":"adm-lifecycle","release":"sha-new"}).to_string()
                } else if headers.starts_with("GET /v1/provider-auth/providers ") {
                    providers_body.clone()
                } else if headers.starts_with("GET /v1/infisical/status ") {
                    json!({"infisical":{"status":"not_configured"}}).to_string()
                } else {
                    json!([]).to_string()
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        let invoke = |arguments: &[&str]| {
            let output = adm_command()
                .env("XDG_CONFIG_HOME", root.path().join("config"))
                .args(["--state-dir"])
                .arg(root.path().join("state"))
                .args(["--kubectl"])
                .arg(&kubectl)
                .args(["--lifecycle-url", &url])
                .args(arguments)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8(output.stdout).unwrap()
        };
        let text = invoke(&["doctor"]);
        let report: Value = serde_json::from_str(&invoke(&["doctor", "--json"])).unwrap();
        (text, report["agyGateway"].clone())
    };

    let signed_in =
        json!([{"provider":"agy","name":"Google Antigravity","status":"authenticated"}]);
    let signed_out =
        json!([{"provider":"agy","name":"Google Antigravity","status":"unauthenticated"}]);
    let gateway_dep = json!({"metadata":{"name":"adm-agy-gateway"},"spec":{"replicas":2}});
    let ready_pod = |name: &str| json!({"metadata":{"name":name},"spec":{"nodeName":"node-a"},"status":{"phase":"Running","conditions":[{"type":"PodScheduled","status":"True"},{"type":"Ready","status":"True"}]}});
    let unready_pod = json!({"metadata":{"name":"adm-agy-gateway-a"},"spec":{"nodeName":"node-a"},"status":{"phase":"Pending","conditions":[{"type":"PodScheduled","status":"True"},{"type":"Ready","status":"False"}],"containerStatuses":[{"name":"agy-gateway","state":{"waiting":{"reason":"ImagePullBackOff","message":"Back-off pulling image"}}}]}});

    // 1. Not signed in: prints nothing about the gateway (even when gateway has no pods).
    let (text, report) = run(signed_out, json!(""), json!({"items":[]}));
    assert!(
        !text.contains("Agy gateway"),
        "unexpected gateway section when signed out:\n{text}"
    );
    assert_eq!(report["status"], "not_signed_in", "{report}");

    // 2. Signed in, Deployment missing: warns.
    let (text, report) = run(signed_in.clone(), json!(""), json!({"items":[]}));
    assert!(
        text.contains("Agy gateway:\n")
            && text.contains("Warning: adm-agy-gateway is not installed in namespace adm-system"),
        "{text}"
    );
    assert_eq!(report["status"], "warning", "{report}");
    assert_eq!(report["ready"], 0);

    // 3. Signed in, 0 replicas ready: warns and names the pod reason.
    let (text, report) = run(
        signed_in.clone(),
        gateway_dep.clone(),
        json!({"items":[unready_pod]}),
    );
    assert!(
        text.contains("Agy gateway:\n  0 of 2 replicas ready\n")
            && text.contains("Warning: adm-agy-gateway-a is not ready (Pending): ImagePullBackOff: Back-off pulling image")
            && text.contains("Warning: no replica is ready, so agy workspaces can't reach Google"),
        "{text}"
    );
    assert_eq!(report["status"], "warning", "{report}");
    assert_eq!(report["ready"], 0);

    // 4. Signed in, 1 or 2 replicas ready: ok, no warning.
    let (text, report) = run(
        signed_in.clone(),
        gateway_dep.clone(),
        json!({"items":[ready_pod("adm-agy-gateway-a")]}),
    );
    assert!(
        text.contains("Agy gateway:\n  1 of 2 replicas ready\n")
            && !text.contains("Warning: no replica is ready, so agy workspaces"),
        "{text}"
    );
    assert_eq!(report["status"], "ok", "{report}");
    assert_eq!(report["ready"], 1);

    // 5. Signed in, kubectl fails: unavailable, never calls it ok.
    let (text, report) = run(signed_in, Value::Null, json!({"items":[]}));
    assert!(
        text.contains("Agy gateway:\n  couldn't check: ")
            && text.contains("deployment is forbidden"),
        "{text}"
    );
    assert_eq!(report["status"], "unavailable", "{report}");
}
