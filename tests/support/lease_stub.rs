//! The Kubernetes API for a test that needs a lifecycle but isn't about its
//! Lease (ADM-168): one Lease, in `lease.json` beside the test's fake kubectl,
//! which answers everything else (`kubectl_api.rs`).
//! A real API server costs each test 3 s of CPU. What the lifecycle does with
//! its Lease is tested on one, in `tests/kubernetes.rs`.

use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::Mutex,
    thread,
    time::Duration,
};

/// Serves until the test's process ends; the kubeconfig that leads to it.
/// While `hold-lease` exists in `folder`, no request for the Lease is answered.
pub fn serve(folder: &Path) -> PathBuf {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let kubeconfig = folder.join("lease-kubeconfig");
    write_kubeconfig(&kubeconfig, &listener);
    let folder = folder.to_owned();
    thread::spawn(move || {
        for connection in listener.incoming().flatten() {
            let folder = folder.clone();
            thread::spawn(move || answer(connection, &folder));
        }
    });
    kubeconfig
}

pub fn write_kubeconfig(path: &Path, listener: &TcpListener) {
    let server = format!("http://{}", listener.local_addr().unwrap());
    let config = json!({
        "apiVersion":"v1","kind":"Config","current-context":"test",
        "clusters":[{"name":"test","cluster":{"server":server}}],
        "users":[{"name":"test","user":{}}],
        "contexts":[{"name":"test","context":{"cluster":"test","user":"test"}}],
    });
    fs::write(path, config.to_string()).unwrap();
}

pub struct Request {
    pub method: String,
    pub path: String,
    pub accept: String,
    pub content_type: String,
    pub body: Vec<u8>,
}

pub fn read_request(connection: &TcpStream) -> Option<Request> {
    let mut stream = BufReader::new(connection);
    let mut line = String::new();
    stream.read_line(&mut line).ok()?;
    let mut words = line.split(' ');
    let mut request = Request {
        method: words.next()?.to_owned(),
        path: words.next()?.to_owned(),
        accept: "*/*".into(),
        content_type: "application/json".into(),
        body: Vec::new(),
    };
    loop {
        let mut header = String::new();
        stream.read_line(&mut header).ok()?;
        let Some((name, value)) = header.trim_end().split_once(": ") else {
            break;
        };
        match name.to_ascii_lowercase().as_str() {
            "content-length" => request.body = vec![0; value.parse().ok()?],
            "accept" => request.accept = value.to_owned(),
            "content-type" => request.content_type = value.to_owned(),
            _ => {}
        }
    }
    stream.read_exact(&mut request.body).ok()?;
    Some(request)
}

pub fn respond(mut connection: TcpStream, code: u16, document: &Value) -> Option<()> {
    let document = document.to_string();
    write!(
        connection,
        "HTTP/1.1 {code} Answer\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{document}",
        document.len()
    )
    .ok()
}

fn answer(connection: TcpStream, folder: &Path) -> Option<()> {
    static LEASE: Mutex<()> = Mutex::new(());
    let request = read_request(&connection)?;
    if !request.path.contains("/leases") {
        let (code, document) = super::kubectl_api::answer(&request, folder, &[]);
        return respond(connection, code, &document);
    }
    while folder.join("hold-lease").exists() {
        thread::sleep(Duration::from_millis(10));
    }

    let _one_at_a_time = LEASE.lock().unwrap_or_else(|p| p.into_inner());
    let path = folder.join("lease.json");
    let put = |lease: &Value| {
        let new = path.with_extension("new");
        fs::write(&new, lease.to_string()).unwrap();
        fs::rename(&new, &path).unwrap();
    };
    let failure = |code: u16, reason: &str| {
        let status = json!({"kind":"Status","apiVersion":"v1","status":"Failure","message":reason,"reason":reason,"code":code});
        (code, status)
    };
    let current: Option<Value> = fs::read(&path)
        .ok()
        .map(|lease| serde_json::from_slice(&lease).unwrap());
    let sent = || serde_json::from_slice::<Value>(&request.body).unwrap();
    let (code, document) = match (request.method.as_str(), current) {
        ("GET", Some(lease)) => (200, lease),
        ("POST", None) => {
            let mut lease = sent();
            lease["metadata"]["resourceVersion"] = "1".into();
            put(&lease);
            (201, lease)
        }
        ("POST", Some(_)) => failure(409, "AlreadyExists"),
        ("PUT", Some(current)) => {
            let mut lease = sent();
            let version = &current["metadata"]["resourceVersion"];
            if lease["metadata"]["resourceVersion"] == *version {
                let version: u64 = version.as_str().unwrap().parse().unwrap();
                lease["metadata"]["resourceVersion"] = (version + 1).to_string().into();
                put(&lease);
                (200, lease)
            } else {
                failure(409, "Conflict")
            }
        }
        _ => failure(404, "NotFound"),
    };
    respond(connection, code, &document)
}
