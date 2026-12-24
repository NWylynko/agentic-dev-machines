//! Stands between a lifecycle and its real API server, and loses or delays the
//! writes of the lifecycle's Lease a test names (ADM-168). Plain HTTP on the
//! lifecycle's side.

use super::{api_server::ApiServer, lease_stub};
use std::{
    fs,
    io::Write,
    net::{TcpListener, TcpStream},
    path::PathBuf,
    sync::{Arc, Condvar, Mutex, MutexGuard},
    thread,
    time::Duration,
};

#[derive(Clone, Copy, PartialEq)]
pub enum Fault {
    None,
    /// The next write is applied, and its answer never comes.
    LoseAnswer,
    /// The next write waits until `deliver`, or until the write after it has
    /// arrived, which then goes second.
    Overtake,
    /// Every write from now on waits until `deliver`.
    HoldAll,
}

struct State {
    fault: Fault,
    /// Writes that waited or wait; the status of each one that was delivered.
    held: usize,
    second_arrived: bool,
    delivering: bool,
    delivered: Vec<u16>,
    overtaken: Option<u16>,
}

pub struct ApiProxy {
    state: Arc<(Mutex<State>, Condvar)>,
    pub kubeconfig: PathBuf,
}

fn lock(state: &(Mutex<State>, Condvar)) -> MutexGuard<'_, State> {
    state.0.lock().unwrap_or_else(|p| p.into_inner())
}

impl ApiProxy {
    pub fn start(api: &ApiServer) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let kubeconfig = api.kubeconfig().with_file_name("proxy-kubeconfig");
        lease_stub::write_kubeconfig(&kubeconfig, &listener);
        let state = Arc::new((
            Mutex::new(State {
                fault: Fault::None,
                held: 0,
                second_arrived: false,
                delivering: false,
                delivered: Vec::new(),
                overtaken: None,
            }),
            Condvar::new(),
        ));
        let certificate = fs::read(api.certificate()).unwrap();
        let client = reqwest::blocking::Client::builder()
            .add_root_certificate(reqwest::Certificate::from_pem(&certificate).unwrap())
            .no_proxy()
            .timeout(Duration::from_secs(60))
            .build()
            .unwrap();
        let (server, shared) = (api.url(), state.clone());
        thread::spawn(move || {
            for connection in listener.incoming().flatten() {
                let (server, state, client) = (server.clone(), shared.clone(), client.clone());
                thread::spawn(move || pass_on(connection, &server, &client, &state));
            }
        });
        Self { state, kubeconfig }
    }

    pub fn set(&self, fault: Fault) {
        lock(&self.state).fault = fault;
    }

    /// Writes held back so far.
    pub fn held(&self) -> usize {
        lock(&self.state).held
    }

    /// What the API server said to the write that a late one went before.
    pub fn overtaken(&self) -> Option<u16> {
        lock(&self.state).overtaken
    }

    /// Sends the writes held back, and returns once the API server answered
    /// each: the statuses.
    pub fn deliver(&self) -> Vec<u16> {
        let mut state = lock(&self.state);
        state.fault = Fault::None;
        state.delivering = true;
        self.state.1.notify_all();
        while state.delivered.len() < state.held {
            state = self.state.1.wait(state).unwrap();
        }
        state.delivered.clone()
    }
}

fn pass_on(
    mut connection: TcpStream,
    server: &str,
    client: &reqwest::blocking::Client,
    shared: &(Mutex<State>, Condvar),
) -> Option<()> {
    let request = lease_stub::read_request(&connection)?;
    let mut answers = true;
    let mut waited = false;
    let mut overtaken = false;
    if request.method == "PUT" && request.path.contains("/leases/adm-lifecycle-owner") {
        let mut state = lock(shared);
        match state.fault {
            Fault::None => {}
            Fault::LoseAnswer => {
                state.fault = Fault::None;
                state.held += 1;
                (answers, waited) = (false, true);
            }
            Fault::Overtake if state.held == 0 => {
                state.held = 1;
                waited = true;
                while !state.delivering && !state.second_arrived {
                    state = shared.1.wait(state).unwrap();
                }
            }
            Fault::Overtake => {
                state.fault = Fault::None;
                state.second_arrived = true;
                overtaken = true;
                shared.1.notify_all();
                while state.delivered.is_empty() {
                    state = shared.1.wait(state).unwrap();
                }
            }
            Fault::HoldAll => {
                state.held += 1;
                waited = true;
                while !state.delivering {
                    state = shared.1.wait(state).unwrap();
                }
            }
        }
    }
    let answer = client
        .request(
            request.method.parse().unwrap(),
            format!("{server}{}", request.path),
        )
        .bearer_auth(super::api_server::TOKEN)
        .header("content-type", "application/json")
        .header("accept", request.accept)
        .body(request.body)
        .send()
        .ok()?;
    let status = answer.status().as_u16();
    let kind = answer.headers().get("content-type").cloned();
    let body = answer.bytes().ok()?;
    if waited {
        lock(shared).delivered.push(status);
        shared.1.notify_all();
    }
    if overtaken {
        lock(shared).overtaken = Some(status);
    }
    if !answers {
        loop {
            thread::park();
        }
    }
    write!(
        connection,
        "HTTP/1.1 {status} Answer\r\ncontent-type: {}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        kind.as_ref()
            .and_then(|kind| kind.to_str().ok())
            .unwrap_or("application/json"),
        body.len()
    )
    .ok()?;
    connection.write_all(&body).ok()
}
