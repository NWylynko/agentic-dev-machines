//! The lifecycle's HTTP server: axum on hyper (ADM-166).
//!
//! It receives a request, decides who is asking, and runs the route on a
//! thread of its own, because routes use SQLite, kubectl and other blocking
//! calls. Every answer is JSON, and a connection carries one request.
//!
//! Only receiving a request has a time limit. A route may take as long as it
//! needs: some wait for a person to sign in.

use crate::{lifecycle::runtime_http_error_status, token_digest::TokenDigest};
use anyhow::{Context, Result};
use axum::{
    Extension, Router,
    body::{Body, Bytes},
    extract::{RawPathParams, State},
    http::{HeaderMap, Method, Request, Response, StatusCode, Uri, header},
    routing::{MethodFilter, MethodRouter},
};
use http_body_util::{BodyExt, LengthLimitError, Limited};
use hyper::{body::Incoming, server::conn::http1, service::Service};
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    service::TowerToHyperService,
};
use serde::{Serialize, de::DeserializeOwned};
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
        let app = crate::lifecycle_routes::routes()
            .merge(crate::provider_auth_routes::routes())
            .merge(crate::settings::routes())
            .merge(crate::agent_states::routes())
            .merge(crate::token_use::routes())
            .merge(crate::refused_prompt::routes())
            .merge(crate::templates::routes())
            .merge(crate::dev_images::routes())
            .merge(crate::repo_registry::routes())
            .merge(crate::update_check::routes())
            .merge(crate::workspace_egress::routes())
            .merge(crate::image_builds::routes())
            .merge(crate::external_mcp::routes())
            .merge(crate::claude_login::routes())
            .merge(crate::bot_keys::routes())
            .merge(crate::bot_key_schedule::routes())
            .merge(crate::bot_maker::routes())
            .merge(crate::agy_gateway::routes())
            .fallback(no_such_path)
            .method_not_allowed_fallback(no_such_path)
            .with_state(Arc::new(api));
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
    let mut response = app
        .call(Request::from_parts(head, Body::from(body)))
        .await?;
    // axum's list of a path's methods would tell a stranger that it exists.
    response.headers_mut().remove(header::ALLOW);
    Ok(response)
}

/// One request, whole, as its route's handler sees it.
pub(crate) struct Call {
    api: Arc<Api>,
    /// What stands for `{id}` in the route's path.
    id: String,
    method: Method,
    /// With its query, as the client sent it.
    path: String,
    body: Bytes,
    authorization: String,
    open_without_control: bool,
}

/// A status, and what becomes the JSON body.
pub(crate) type Answer<T> = Result<(u16, T)>;

impl Call {
    pub(crate) fn cli(&self) -> &crate::Cli {
        &self.api.cli
    }

    pub(crate) fn release(&self) -> Option<&str> {
        self.api.release.as_deref()
    }

    /// Hands an admitted operation to the workers.
    pub(crate) fn wake(&self, operation_id: &str) {
        let _ = self.api.wake.send(operation_id.to_owned());
    }

    pub(crate) fn id(&self) -> &str {
        &self.id
    }

    pub(crate) fn method(&self) -> &Method {
        &self.method
    }

    pub(crate) fn path_as_sent(&self) -> &str {
        &self.path
    }

    pub(crate) fn body_as_sent(&self) -> &[u8] {
        &self.body
    }

    pub(crate) fn authorization(&self) -> &str {
        &self.authorization
    }

    /// The route was declared `pod_without_control`.
    pub(crate) fn open_without_control(&self) -> bool {
        self.open_without_control
    }

    /// The body as JSON. No content type is asked for.
    pub(crate) fn body<T: DeserializeOwned>(&self) -> Result<T> {
        // serde would also fill a struct's fields from an array, in order.
        if self.body.trim_ascii_start().starts_with(b"[") {
            return Err(BadBody("the request must be a JSON object".into()).into());
        }
        Ok(serde_json::from_slice(&self.body).map_err(|error| BadBody(error.to_string()))?)
    }
}

/// A body that is not what the route reads: always 400. Its text may quote the
/// caller, so it must never reach `runtime_http_error_status`, which finds the
/// status of other errors by their words.
#[derive(Debug)]
pub(crate) struct BadBody(pub(crate) String);

impl From<anyhow::Error> for BadBody {
    fn from(error: anyhow::Error) -> Self {
        Self(format!("{error:#}"))
    }
}

/// A refusal with a status and code of its own.
#[derive(Debug, PartialEq)]
pub(crate) struct Refusal {
    status: u16,
    code: &'static str,
    message: Option<String>,
}

impl Refusal {
    pub(crate) fn new(status: u16, code: &'static str) -> Self {
        Self {
            status,
            code,
            message: None,
        }
    }

    pub(crate) fn status(&self) -> u16 {
        self.status
    }

    pub(crate) fn because(self, message: String) -> Self {
        Self {
            message: Some(message),
            ..self
        }
    }
}

/// The path fits a route, but not what the route takes there.
#[derive(Debug)]
pub(crate) struct NoSuchPath;

impl std::fmt::Display for BadBody {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.message.as_deref().unwrap_or(self.code))
    }
}

impl std::fmt::Display for NoSuchPath {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("no such path")
    }
}

impl std::error::Error for BadBody {}
impl std::error::Error for Refusal {}
impl std::error::Error for NoSuchPath {}

/// Who may call a route. Every route names one, so none is open by oversight.
#[derive(Clone, Copy)]
enum Access {
    Public,
    /// The lifecycle's own bearer.
    Operator,
    /// Any bearer: the handler has it reviewed as a workspace Pod's token.
    Pod,
    /// The same, and a bot without control may use it too (`no_control.rs`).
    PodWithoutControl,
    /// The operator, or a process in the lifecycle's own Pod.
    ThisPod,
    /// The key of one bot (`bot_keys.rs`, `bot_key_schedule.rs`), which opens
    /// nothing else. The handler looks up whose it is.
    BotKey,
    /// A bot maker's key (`bot_maker.rs`), in the same way.
    MakerKey,
    /// Only the agy Google gateway's own Pod identity (`agy_gateway.rs`).
    AgyGateway,
}

/// Which paths a route takes.
#[derive(Clone, Copy, PartialEq)]
enum Paths {
    /// No query, nothing percent-encoded.
    Exact,
    /// The handler reads the path as the client sent it.
    AsSent,
}

pub(crate) fn public<T: Serialize + 'static>(
    method: &Method,
    handler: fn(&Call) -> Answer<T>,
) -> MethodRouter<Arc<Api>> {
    declare(Access::Public, Paths::Exact, method, handler)
}

pub(crate) fn operator<T: Serialize + 'static>(
    method: &Method,
    handler: fn(&Call) -> Answer<T>,
) -> MethodRouter<Arc<Api>> {
    declare(Access::Operator, Paths::Exact, method, handler)
}

/// Refused to a bot without control (ADM-378).
pub(crate) fn pod<T: Serialize + 'static>(
    method: &Method,
    handler: fn(&Call) -> Answer<T>,
) -> MethodRouter<Arc<Api>> {
    declare(Access::Pod, Paths::Exact, method, handler)
}

/// Also for a bot without control (ADM-378), which is taken to be misled: only
/// for what concerns the caller itself.
pub(crate) fn pod_without_control<T: Serialize + 'static>(
    method: &Method,
    handler: fn(&Call) -> Answer<T>,
) -> MethodRouter<Arc<Api>> {
    declare(Access::PodWithoutControl, Paths::Exact, method, handler)
}

/// For a path that ends in what a person typed, or has a query.
pub(crate) fn operator_as_sent<T: Serialize + 'static>(
    method: &Method,
    handler: fn(&Call) -> Answer<T>,
) -> MethodRouter<Arc<Api>> {
    declare(Access::Operator, Paths::AsSent, method, handler)
}

pub(crate) fn pod_as_sent<T: Serialize + 'static>(
    method: &Method,
    handler: fn(&Call) -> Answer<T>,
) -> MethodRouter<Arc<Api>> {
    declare(Access::Pod, Paths::AsSent, method, handler)
}

/// Also for a process in this Pod, over loopback, without a token.
pub(crate) fn this_pod<T: Serialize + 'static>(
    method: &Method,
    handler: fn(&Call) -> Answer<T>,
) -> MethodRouter<Arc<Api>> {
    declare(Access::ThisPod, Paths::Exact, method, handler)
}

pub(crate) fn bot_key<T: Serialize + 'static>(
    method: &Method,
    handler: fn(&Call) -> Answer<T>,
) -> MethodRouter<Arc<Api>> {
    declare(Access::BotKey, Paths::Exact, method, handler)
}

pub(crate) fn maker_key<T: Serialize + 'static>(
    method: &Method,
    handler: fn(&Call) -> Answer<T>,
) -> MethodRouter<Arc<Api>> {
    declare(Access::MakerKey, Paths::Exact, method, handler)
}

pub(crate) fn agy_gateway<T: Serialize + 'static>(
    method: &Method,
    handler: fn(&Call) -> Answer<T>,
) -> MethodRouter<Arc<Api>> {
    declare(Access::AgyGateway, Paths::Exact, method, handler)
}

fn declare<T: Serialize + 'static>(
    access: Access,
    paths: Paths,
    method: &Method,
    handler: fn(&Call) -> Answer<T>,
) -> MethodRouter<Arc<Api>> {
    let filter = MethodFilter::try_from(method.clone()).expect("a method axum routes");
    let method = method.clone();
    let route = async move |State(api): State<Arc<Api>>,
                            Extension(peer): Extension<SocketAddr>,
                            asked: Method,
                            uri: Uri,
                            headers: HeaderMap,
                            params: RawPathParams,
                            body: Bytes| {
        // axum also gives a GET route HEAD, decodes what it captures, and
        // ignores a query. Paths here match exactly, and an ID is not empty.
        let id = params
            .iter()
            .find(|(name, _)| *name == "id")
            .map(|(_, id)| id.to_owned());
        if asked != method
            || paths == Paths::Exact && (uri.query().is_some() || uri.path().contains('%'))
            || id.as_deref() == Some("")
        {
            return no_such_path(State(api), headers).await;
        }
        let caller = Caller::of(&api, &headers);
        // Before any other look at the caller: a service's key is no Pod's
        // token to review, and a process that sends one is not this Pod's.
        let opened_by = match access {
            Access::BotKey => Some(ServiceKey::Bot),
            Access::MakerKey => Some(ServiceKey::Maker),
            _ => None,
        };
        if opened_by != caller.service_key() && !matches!(access, Access::Public) {
            return unauthorized();
        }
        if matches!(access, Access::AgyGateway) && caller.operator {
            return unauthorized();
        }
        let allowed = match access {
            Access::Public | Access::BotKey | Access::MakerKey => true,
            Access::Operator => false,
            Access::Pod | Access::PodWithoutControl | Access::AgyGateway => caller.has_bearer(),
            Access::ThisPod => peer.ip().to_canonical().is_loopback(),
        };
        if !matches!(access, Access::Public)
            && let Some(refused) = caller.refuse(&api, &headers, allowed)
        {
            return refused;
        }
        let call = Call {
            api,
            id: id.unwrap_or_default(),
            method: asked.clone(),
            path: uri
                .path_and_query()
                .map_or("", |path| path.as_str())
                .to_owned(),
            body,
            authorization: caller.authorization,
            open_without_control: matches!(access, Access::PodWithoutControl),
        };
        let is_agy_gateway = matches!(access, Access::AgyGateway);
        on_a_thread(&format!("{asked} {uri}"), caller.operator, move || {
            if is_agy_gateway {
                crate::agy_gateway::authorize_gateway(&call)?;
            }
            let (status, answer) = handler(&call)?;
            Ok((status, serde_json::to_vec(&answer)?))
        })
        .await
    };
    axum::routing::on(filter, route)
}

/// A key for a service outside ADM. Each kind opens only its own routes.
#[derive(Clone, Copy, PartialEq)]
enum ServiceKey {
    Bot,
    Maker,
}

struct Caller {
    authorization: String,
    operator: bool,
}

impl Caller {
    fn of(api: &Api, headers: &HeaderMap) -> Self {
        let authorization = authorization(headers).to_owned();
        let operator = authorization
            .strip_prefix("Bearer ")
            .is_some_and(|bearer| api.operator.is_of(bearer));
        Self {
            authorization,
            operator,
        }
    }

    fn service_key(&self) -> Option<ServiceKey> {
        let bearer = self.authorization.strip_prefix("Bearer ")?;
        [
            (crate::bot_keys::BOT_KEY_PREFIX, ServiceKey::Bot),
            (crate::bot_maker::MAKER_KEY_PREFIX, ServiceKey::Maker),
        ]
        .into_iter()
        .find_map(|(prefix, key)| bearer.starts_with(prefix).then_some(key))
    }

    fn has_bearer(&self) -> bool {
        self.authorization.starts_with("Bearer ")
    }

    /// The answer to a caller that may not go on: an operator on another
    /// release, or one that is neither the operator nor `allowed` otherwise.
    fn refuse(&self, api: &Api, headers: &HeaderMap, allowed: bool) -> Option<Response<Body>> {
        if !self.operator {
            return (!allowed).then(unauthorized);
        }
        let other_release = crate::client_release::reject_other_client_release(
            api.release.as_deref(),
            headers
                .get(crate::client_release::RELEASE_HEADER)
                .and_then(|release| release.to_str().ok()),
            headers.contains_key(crate::client_release::RELEASE_UPDATE_HEADER),
        )?;
        Some(json_response(
            426,
            &error_body("CLIENT_RELEASE_MISMATCH", &other_release),
        ))
    }
}

fn unauthorized() -> Response<Body> {
    json_response(
        401,
        &error_body("UNAUTHORIZED", "valid lifecycle bearer token required"),
    )
}

/// Who is asking is decided before anything about the path: a caller without a
/// valid token gets 401 whether or not it exists.
async fn no_such_path(State(api): State<Arc<Api>>, headers: HeaderMap) -> Response<Body> {
    Caller::of(&api, &headers)
        .refuse(&api, &headers, false)
        .unwrap_or_else(not_found)
}

fn not_found() -> Response<Body> {
    json_response(404, &json!({"error":{"code":"NOT_FOUND"}}))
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

/// Runs a route on a thread where it may block, and puts its error, if any,
/// into the API's JSON.
async fn on_a_thread(
    asked: &str,
    operator: bool,
    route: impl FnOnce() -> Answer<Vec<u8>> + Send + 'static,
) -> Response<Body> {
    let error = match tokio::task::spawn_blocking(route).await {
        Ok(Ok((status, body))) => return json_bytes(status, body),
        Ok(Err(error)) => error,
        // The panic itself is on stderr already.
        Err(_) => {
            eprintln!("adm lifecycle: {asked} panicked");
            return json_response(
                500,
                &error_body("INTERNAL_ERROR", "the lifecycle failed on this request"),
            );
        }
    };
    if let Some(refusal) = error.downcast_ref::<Refusal>() {
        let body = match &refusal.message {
            Some(message) => error_body(refusal.code, message),
            None => json!({"error":{"code":refusal.code}}),
        };
        return json_response(refusal.status, &body);
    }
    if error.is::<NoSuchPath>() {
        return if operator {
            not_found()
        } else {
            unauthorized()
        };
    }
    let message = format!("{error:#}");
    let (status, code) = if error.is::<BadBody>() {
        (400, "INVALID_REQUEST")
    } else {
        runtime_http_error_status(&error, &message)
    };
    json_response(status, &error_body(code, &message))
}

fn error_body(code: &str, message: &str) -> Value {
    json!({"error":{"code":code,"message":message}})
}

fn json_response(status: u16, body: &Value) -> Response<Body> {
    json_bytes(status, body.to_string().into_bytes())
}

fn json_bytes(status: u16, body: Vec<u8>) -> Response<Body> {
    let mut response = Response::new(Body::from(body));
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

    /// serde quotes the caller in its errors, and other errors get their status
    /// by the words in them: `deleting` alone would make this 410.
    #[test]
    fn a_body_that_quotes_another_error_is_still_a_bad_request() {
        let address = start();
        let put = |body: &str| {
            send(
                address,
                &format!(
                    "PUT /v1/workspaces/made-up/herdr HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer lifecycle-admin-secret\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                ),
            )
        };
        for body in [
            r#"{"workspace is deleting":1}"#,
            r#"{"not authorized":1}"#,
            r#"{"spaceId":7}"#,
            r#"[null]"#,
            "",
        ] {
            let answer = put(body);
            assert!(answer.starts_with("HTTP/1.1 400 "), "{body}: {answer}");
            assert!(answer.contains(r#""code":"INVALID_REQUEST""#), "{answer}");
        }
    }

    #[test]
    fn a_stranger_cannot_tell_which_paths_exist() {
        let address = start();
        let ask = |path: &str| {
            let answer = send(
                address,
                &format!("DELETE {path} HTTP/1.1\r\nHost: localhost\r\n\r\n"),
            );
            answer
                .lines()
                .filter(|line| !line.starts_with("date:"))
                .collect::<Vec<_>>()
                .join("\n")
        };
        assert_eq!(ask("/v1/workspaces"), ask("/v1/no-such-path"));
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
        let response = runtime.block_on(on_a_thread("GET /made-up", true, || {
            panic!("made-up secret")
        }));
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
