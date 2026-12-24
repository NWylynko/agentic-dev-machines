//! The Kubernetes API for `adm failover-serve` in a test whose cluster is a
//! fake kubectl (ADM-168): the lifecycle under test still runs that kubectl, so
//! the sweep has to see and change the same objects. Each request becomes the
//! kubectl command that does the same. The sweep itself is tested on a real API
//! server, in `tests/kubernetes.rs`.

use super::lease_stub::{self, Request};
use serde_json::{Value, json};
use std::{
    io::Write,
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Command, Output},
    thread,
};

/// Serves `folder`'s kubectl until the test's process ends; the kubeconfig that
/// leads to it. `environment` is for each kubectl.
pub fn serve(folder: &Path, environment: &[(&'static str, &'static str)]) -> PathBuf {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let kubeconfig = folder.join(format!("failover-kubeconfig-{port}"));
    lease_stub::write_kubeconfig(&kubeconfig, &listener);
    let (folder, environment) = (folder.to_owned(), environment.to_vec());
    thread::spawn(move || {
        for connection in listener.incoming().flatten() {
            let (folder, environment) = (folder.clone(), environment.clone());
            thread::spawn(move || answer(connection, &folder, &environment));
        }
    });
    kubeconfig
}

fn command(request: &Request) -> Vec<String> {
    let (path, query) = request.path.split_once('?').unwrap_or((&request.path, ""));
    let selector = query
        .split('&')
        .find_map(|pair| pair.strip_prefix("labelSelector="))
        .map(|selector| selector.replace("%2F", "/").replace("%3D", "="));
    let mut parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    // `api/v1` or `apis/GROUP/VERSION`, and then what it is about.
    let group = parts.remove(0) == "apis";
    let group = if group { parts.remove(0) } else { "" };
    parts.remove(0);
    let namespace = (parts.len() > 2 && parts[0] == "namespaces").then(|| {
        let namespace = parts[1];
        parts.drain(..2);
        namespace
    });
    let (plural, name) = (parts[0], parts.get(1).copied());
    let kind = match plural {
        "cohorts" | "workloads" => format!("{plural}.{group}"),
        "persistentvolumes" => "pv".into(),
        _ if name.is_some() => plural.trim_end_matches('s').into(),
        _ => plural.into(),
    };
    let words = |line: &str| line.split(' ').map(str::to_owned).collect::<Vec<_>>();
    let place = namespace.map_or(vec![], |namespace| words(&format!("-n {namespace}")));
    match (request.method.as_str(), name) {
        ("GET", None) => {
            let mut command = words(&format!("get {kind}"));
            if ["pods", "workloads"].contains(&plural) {
                command.push("--all-namespaces".into());
            }
            if let Some(selector) = selector {
                command.extend(["-l".into(), selector]);
            }
            command.extend(words("-o json"));
            command
        }
        ("GET", Some(name)) => [
            words(&format!("get {kind} {name}")),
            place,
            words("--ignore-not-found -o json"),
        ]
        .concat(),
        ("PATCH", Some(name)) => [
            words(&format!("patch {kind} {name}")),
            place,
            words("--type=merge -p"),
            vec![String::from_utf8(request.body.clone()).unwrap()],
        ]
        .concat(),
        ("DELETE", Some(name)) => {
            let options: Value = serde_json::from_slice(&request.body).unwrap();
            assert!(options["preconditions"]["uid"].is_string(), "{options}");
            [
                words(&format!("delete {kind} {name}")),
                place,
                words("--grace-period=0 --force --wait=false --ignore-not-found"),
            ]
            .concat()
        }
        _ => panic!("{} {}", request.method, request.path),
    }
}

/// What the API server sends where kubectl printed this.
fn document(request: &Request, command: &[String], output: Output) -> (u16, Value) {
    let failure = |code: u16, reason: &str, message: &str| {
        let status = json!({"kind":"Status","apiVersion":"v1","metadata":{},"status":"Failure","message":message,"reason":reason,"code":code});
        (code, status)
    };
    let error = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() {
        return if error.contains("(NotFound)") || error.contains("have a resource type") {
            failure(404, "NotFound", &error)
        } else if error.contains("(Conflict)") {
            failure(409, "Conflict", &error)
        } else {
            failure(500, "InternalError", &error)
        };
    }
    if request.method == "DELETE" {
        let status = json!({"kind":"Status","apiVersion":"v1","metadata":{},"status":"Success"});
        return (200, status);
    }
    if request.method == "PATCH" {
        return (200, json!({"metadata":{"name":command[2]}}));
    }
    if output.stdout.trim_ascii().is_empty() {
        return failure(404, "NotFound", "not found");
    }
    let mut document: Value = serde_json::from_slice(&output.stdout).unwrap();
    if let Some(items) = document["items"].as_array_mut() {
        for item in items {
            let name = item["metadata"]["name"].clone();
            let uid = &mut item["metadata"]["uid"];
            if uid.is_null() {
                *uid = name;
            }
        }
        document["metadata"] = json!({});
    }
    (200, document)
}

fn answer(
    mut connection: TcpStream,
    folder: &Path,
    environment: &[(&'static str, &'static str)],
) -> Option<()> {
    let request = lease_stub::read_request(&connection)?;
    let command = command(&request);
    let output = Command::new(folder.join("kubectl"))
        .args(&command)
        .envs(environment.iter().copied())
        .output()
        .unwrap();
    let (code, document) = document(&request, &command, output);
    let document = document.to_string();
    write!(
        connection,
        "HTTP/1.1 {code} Answer\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{document}",
        document.len()
    )
    .ok()
}
