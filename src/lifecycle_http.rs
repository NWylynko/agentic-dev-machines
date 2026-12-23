//! The lifecycle's HTTP server: axum on hyper (ADM-166).
//!
//! It receives a request, decides who is asking, and runs the route on a
//! thread of its own, because routes use SQLite, kubectl and other blocking
//! calls. Every answer is JSON, and a connection carries one request.
//!
//! Only receiving a request has a time limit. A route may take as long as it
//! needs: some wait for a person to sign in.

use crate::{
    lifecycle::{is_runtime_auth_route, route, runtime_http_error_status},
    token_digest::TokenDigest,
};
use anyhow::{Context, Result};
use axum::{
    Extension, Router,
    body::{Body, Bytes},
    extract::State,
    http::{HeaderMap, Method, Request, Response, StatusCode, Uri, header},
};
use http_body_util::{BodyExt, LengthLimitError, Limited};
use hyper::{body::Incoming, server::conn::http1, service::Service};
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    service::TowerToHyperService,
};
use serde_json::{Value, json};
use std::{
    io,
    net::SocketAddr,
    sync::{Arc, mpsc},
    time::Duration,
};

/// How long a client may take to send its request's headers, and its body.
/// Past either the connection closes without an answer: a runner waits out a
/// broken connection, but takes a 4xx (408) for a rejected lease and stops.
const HEADERS_WITHIN: Duration = Duration::from_secs(10);
const BODY_WITHIN: Duration = Duration::from_secs(30);
const MAX_BODY_BYTES: usize = 1024 * 1024;
/// Requests being answered at once; the next ones queue. Far above what is
/// ever open, because a request that waits (a sign-in, an approval, an update's
/// acknowledgements) keeps its thread, and a lease renewal stuck in the queue
/// behind such waits would cost a running agent its lease. Tokio's own default
/// is 512. Threads are started as needed and end after 10 idle seconds.
const REQUEST_THREADS: usize = 8192;
/// Before accepting again when the system refuses, such as for want of file
/// descriptors. Meanwhile clients wait in the listener's backlog, and if it
/// lasts, `/health` fails its probes and the Pod is restarted.
const ACCEPT_AGAIN_AFTER: Duration = Duration::from_secs(1);

pub(crate) struct Api {
    pub(crate) cli: crate::Cli,
    /// Names an admitted operation to the workers.
    pub(crate) wake: mpsc::Sender<String>,
    pub(crate) operator: TokenDigest,
    /// The release this lifecycle was installed from.
    pub(crate) release: Option<String>,
}

type Answer = Result<(u16, Value)>;

/// Serves `api` on `listener` for as long as the process runs.
pub(crate) fn serve(listener: std::net::TcpListener, api: Api) -> Result<()> {
    // One thread moves bytes; the requests' own threads do the work.
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .enable_time()
        .max_blocking_threads(REQUEST_THREADS)
        .build()
        .context("start the lifecycle's HTTP server")?;
    runtime.block_on(async {
        listener
            .set_nonblocking(true)
            .context("listen for lifecycle requests")?;
        let listener =
            tokio::net::TcpListener::from_std(listener).context("listen for lifecycle requests")?;
        let app = Router::new().fallback(answer).with_state(Arc::new(api));
        loop {
            match listener.accept().await {
                Ok((stream, peer)) => {
                    tokio::spawn(serve_connection(stream, peer, app.clone()));
                }
                // The client gave up while it waited; the next one may be fine.
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::ConnectionAborted
                            | io::ErrorKind::ConnectionReset
                            | io::ErrorKind::Interrupted
                    ) => {}
                Err(error) => {
                    eprintln!(
                        "adm lifecycle can't accept connections: {error}; trying again in {} s",
                        ACCEPT_AGAIN_AFTER.as_secs()
                    );
                    tokio::time::sleep(ACCEPT_AGAIN_AFTER).await;
                }
            }
        }
    })
}

async fn serve_connection(stream: tokio::net::TcpStream, peer: SocketAddr, app: Router) {
    let app = TowerToHyperService::new(app.layer(Extension(peer)));
    let served = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(HEADERS_WITHIN)
        .keep_alive(false)
        // A client that has sent all it will may close its side and still read.
        .half_close(true)
        .serve_connection(
            TokioIo::new(stream),
            hyper::service::service_fn(|request| receive(request, &app)),
        )
        .await;
    if let Err(error) = served {
        eprintln!(
            "adm lifecycle request failed: {:#}",
            anyhow::Error::new(error)
        );
    }
}

/// Receives the whole request before anyone looks at it. An error closes the
/// connection without an answer.
async fn receive(
    request: Request<Incoming>,
    app: &TowerToHyperService<Router>,
) -> Result<Response<Body>, Box<dyn std::error::Error + Send + Sync>> {
    let (head, body) = request.into_parts();
    let received = tokio::time::timeout(BODY_WITHIN, Limited::new(body, MAX_BODY_BYTES).collect())
        .await
        .map_err(|_| {
            format!(
                "the client did not send its body within {} s",
                BODY_WITHIN.as_secs()
            )
        })?;
    let body = match received {
        Ok(body) => body.to_bytes(),
        Err(error) if error.is::<LengthLimitError>() => {
            return Ok(json_response(
                413,
                &error_body("REQUEST_TOO_LARGE", "request body exceeds 1 MiB"),
            ));
        }
        Err(error) => return Err(error),
    };
    let response = app
        .call(Request::from_parts(head, Body::from(body)))
        .await?;
    Ok(response)
}

/// Decides who is asking, before anything about the route: a caller without a
/// valid token gets 401 whether or not the path exists.
async fn answer(
    State(api): State<Arc<Api>>,
    Extension(peer): Extension<SocketAddr>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response<Body> {
    // With its query and as the client sent it: routes match exactly.
    let path = uri
        .path_and_query()
        .map_or("", |path| path.as_str())
        .to_owned();
    let method = method.as_str().to_owned();
    let authorization = authorization(&headers).to_owned();
    let public_health = method == "GET" && path == "/health";
    let runtime_route =
        is_runtime_auth_route(&method, &path) && authorization.starts_with("Bearer ");
    // provider-auth, in this Pod (ADM-217).
    let claude_login_push = crate::claude_login::is_claude_login_push(&method, &path)
        && peer.ip().to_canonical().is_loopback();
    let operator = authorization
        .strip_prefix("Bearer ")
        .is_some_and(|bearer| api.operator.is_of(bearer));
    if operator
        && !public_health
        && let Some(message) = crate::client_release::reject_other_client_release(
            api.release.as_deref(),
            headers
                .get(crate::client_release::RELEASE_HEADER)
                .and_then(|release| release.to_str().ok()),
            headers.contains_key(crate::client_release::RELEASE_UPDATE_HEADER),
        )
    {
        return json_response(426, &error_body("CLIENT_RELEASE_MISMATCH", &message));
    }
    if !(public_health || operator || runtime_route || claude_login_push) {
        return json_response(
            401,
            &error_body("UNAUTHORIZED", "valid lifecycle bearer token required"),
        );
    }
    let asked = format!("{method} {path}");
    on_a_thread(&asked, move || {
        let (status, mut body) = route(&api.cli, &api.wake, &method, &path, &body, &authorization)?;
        if public_health {
            // The external MCP's readiness compares its own release with this
            // (ADM-182); public like the rest of /health.
            body["release"] = json!(api.release);
        }
        Ok((status, body))
    })
    .await
}

/// The request's one `Authorization`. With two of them, whoever passed the
/// request on may have checked the other one, so neither counts.
fn authorization(headers: &HeaderMap) -> &str {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    match (values.next(), values.next()) {
        (Some(value), None) => value.to_str().unwrap_or_default().trim(),
        _ => "",
    }
}

/// Runs a route on a thread where it may block, and puts its result or error
/// into the API's JSON.
async fn on_a_thread(
    asked: &str,
    route: impl FnOnce() -> Answer + Send + 'static,
) -> Response<Body> {
    match tokio::task::spawn_blocking(route).await {
        Ok(Ok((status, body))) => json_response(status, &body),
        Ok(Err(error)) => {
            let message = format!("{error:#}");
            let (status, code) = runtime_http_error_status(&error, &message);
            json_response(status, &error_body(code, &message))
        }
        // The panic itself is on stderr already.
        Err(_) => {
            eprintln!("adm lifecycle: {asked} panicked");
            json_response(
                500,
                &error_body("INTERNAL_ERROR", "the lifecycle failed on this request"),
            )
        }
    }
}

fn error_body(code: &str, message: &str) -> Value {
    json!({"error":{"code":code,"message":message}})
}

fn json_response(status: u16, body: &Value) -> Response<Body> {
    let mut response = Response::new(Body::from(body.to_string()));
    *response.status_mut() =
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/json"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use std::{
        io::{Read, Write},
        net::{TcpListener, TcpStream},
        thread,
    };

    /// A server with no cluster behind it: enough for whoever gets no further.
    fn start() -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (wake, _) = mpsc::channel();
        let api = Api {
            cli: crate::Cli::try_parse_from(["adm", "login"]).unwrap(),
            wake,
            operator: TokenDigest::of("lifecycle-admin-secret"),
            release: None,
        };
        thread::spawn(move || serve(listener, api).unwrap());
        address
    }

    fn send(address: SocketAddr, request: &str) -> String {
        let mut socket = TcpStream::connect(address).unwrap();
        socket.write_all(request.as_bytes()).unwrap();
        let mut answer = String::new();
        socket.read_to_string(&mut answer).unwrap();
        answer
    }

    #[test]
    fn arbitrary_pod_bearers_cannot_reach_provider_admin_routes_over_lifecycle_http() {
        let address = start();
        for path in [
            "/v1/provider-auth/logout",
            "/v1/runtime/operations/00000000-0000-4000-8000-000000000001/../provider-auth/logout",
        ] {
            let answer = send(
                address,
                &format!(
                    "POST {path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer arbitrary-pod-token\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
                ),
            );
            assert!(answer.starts_with("HTTP/1.1 401 Unauthorized"), "{answer}");
        }
    }

    #[test]
    fn two_authorizations_are_none() {
        let address = start();
        let operator = "Authorization: Bearer lifecycle-admin-secret\r\n";
        let ask = |headers: &str| {
            send(
                address,
                &format!("GET /nothing HTTP/1.1\r\nHost: localhost\r\n{headers}\r\n"),
            )
        };
        assert!(ask(&operator.repeat(2)).starts_with("HTTP/1.1 401 "));
        assert!(
            ask(&format!("Authorization: Bearer other\r\n{operator}")).starts_with("HTTP/1.1 401 ")
        );
    }

    #[test]
    fn a_panic_is_a_500_that_keeps_its_reason_to_the_log() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let response = runtime.block_on(on_a_thread("GET /made-up", || panic!("made-up secret")));
        assert_eq!(response.status(), 500);
        let body = runtime
            .block_on(response.into_body().collect())
            .unwrap()
            .to_bytes();
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap(),
            json!({"error":{"code":"INTERNAL_ERROR","message":"the lifecycle failed on this request"}})
        );
    }

    /// The old server parsed HTTP itself, on the path that checks tokens.
    #[test]
    fn nothing_in_the_lifecycle_reads_http_off_a_socket() {
        let source = include_str!("lifecycle.rs");
        let shipped = source.split("#[cfg(test)]").next().unwrap();
        for hand_made in [
            "TcpStream",
            "BufRead",
            "read_line",
            "HTTP/1.1",
            ".incoming()",
        ] {
            assert!(!shipped.contains(hand_made), "lifecycle.rs has {hand_made}");
        }
    }
}
