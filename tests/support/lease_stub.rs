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

/// Which of the cluster's own addresses, which workspaces are kept from
/// (ADM-161), the lifecycle asks for; and whether it follows them.
fn cluster_address(request: &Request) -> Option<(&'static str, bool)> {
    let (path, query) = request.path.split_once('?')?;
    let kind = match path {
        "/api/v1/nodes" => "Node",
        "/apis/networking.k8s.io/v1/servicecidrs" => "ServiceCIDR",
        "/apis/discovery.k8s.io/v1/namespaces/default/endpointslices" => "EndpointSlice",
        "/api/v1/namespaces/default/services" => "Service",
        _ => return None,
    };
    Some((kind, query.contains("watch=true")))
}

/// Those in the test's `cluster-network.json`, and in a list also the nodes of
/// its `nodes.json`. No fake kubectl, since every lifecycle asks for them and
/// follows them all the time.
fn cluster_addresses(
    mut connection: TcpStream,
    folder: &Path,
    kind: &str,
    watch: bool,
) -> Option<()> {
    let items = || {
        let text = fs::read_to_string(folder.join("cluster-network.json"));
        let text = text.as_deref().unwrap_or(super::CLUSTER_ADDRESSES);
        let mut objects: Value = serde_json::from_str(text).unwrap();
        let mut items = objects["items"].take();
        let items = items.as_array_mut().unwrap();
        items.retain(|item| item["kind"] == kind);
        std::mem::take(items)
    };
    if !watch {
        let mut items = items();
        if kind == "Node" {
            if folder.join("nodes-unreadable").exists() {
                let failure = json!({"kind":"Status","apiVersion":"v1","status":"Failure","message":"injected node list failure","reason":"InternalError","code":500});
                return respond(connection, 500, &failure);
            }
            // The nodes whose state the test's fake kubectl tells.
            if let Ok(nodes) = fs::read(folder.join("nodes.json")) {
                let mut nodes: Value = serde_json::from_slice(&nodes).unwrap();
                items.append(nodes["items"].as_array_mut().unwrap());
            }
        }
        let list = json!({"metadata":{"resourceVersion":"1"},"items":items});
        return respond(connection, 200, &list);
    }
    // Ends with its connection, which `close` says it does. Real watches
    // start at the list's version; here a change right between the two is
    // seen because the first look is always news.
    write!(
        connection,
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n"
    )
    .ok()?;
    connection
        .set_read_timeout(Some(Duration::from_millis(50)))
        .ok()?;
    let mut seen = None;
    loop {
        let now = items();
        if seen.as_ref() != Some(&now) {
            let event = json!({"type":"MODIFIED","object":{"metadata":{"name":"changed"}}});
            writeln!(connection, "{event}").ok()?;
            seen = Some(now);
        }
        // The lifecycle that asked has ended.
        if matches!(connection.read(&mut [0]), Ok(0)) {
            return None;
        }
    }
}

fn answer(connection: TcpStream, folder: &Path) -> Option<()> {
    static LEASE: Mutex<()> = Mutex::new(());
    let request = read_request(&connection)?;
    if let Some((kind, watch)) = cluster_address(&request) {
        return cluster_addresses(connection, folder, kind, watch);
    }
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
