//! How the lifecycle's HTTP server treats slow, many and oversized requests
//! (ADM-166), against the real binary.

use super::*;
use std::io::{Read, Write};

/// Sends `request` and leaves the connection open.
fn open(port: u16, request: &str) -> TcpStream {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.write_all(request.as_bytes()).unwrap();
    stream
}

/// What comes back until the server closes the connection, within `limit`.
#[track_caller]
fn rest(mut stream: TcpStream, limit: Duration) -> String {
    stream.set_read_timeout(Some(limit)).unwrap();
    let mut answer = String::new();
    stream
        .read_to_string(&mut answer)
        .unwrap_or_else(|error| panic!("still open after {limit:?}, with {answer:?}: {error}"));
    answer
}

/// A request of the operator's, up to where its body starts.
fn operator(method: &str, path: &str, headers: &str) -> String {
    format!(
        "{method} {path} HTTP/1.1\r\nHost: lifecycle\r\nAuthorization: Bearer synthetic-lifecycle-token\r\n{headers}\r\n"
    )
}

/// A renewal and a health check, each well within the 5 s a runner gives one.
#[track_caller]
fn answers_promptly(fixture: &MaintenanceFixture, renew: &(String, Value)) {
    let started = Instant::now();
    let (status, lease) = fixture.runtime(&renew.0, &renew.1);
    assert_eq!(status, 200, "{lease}");
    let health = request(&fixture.url, "GET", "/health", None).unwrap();
    assert_eq!(health.status(), 200);
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "a renewal and a health check took {:?}",
        started.elapsed()
    );
}

fn renewal(fixture: &MaintenanceFixture) -> (String, Value) {
    let (id, holder, lease) = fixture.leased_workspace("renewing");
    (
        format!("/v1/workspaces/{id}/runtime/lease/renew"),
        json!({"holder":holder,"fencingToken":lease["fencingToken"]}),
    )
}

/// Starts an MCP sign-in nobody approves; the path that waits for it.
fn pending_approval(fixture: &MaintenanceFixture, seconds: u64) -> String {
    let callback = "http://localhost:1/callback";
    let (status, client) = fixture.admin(
        "POST",
        "/v1/external-mcp/clients",
        Some(&json!({"clientName":"A client","redirectUris":[callback]})),
    );
    assert_eq!(status, 200, "{client}");
    let (status, approval) = fixture.admin(
        "POST",
        "/v1/external-mcp/approvals",
        Some(&json!({
            "clientId":client["clientId"],"redirectUri":callback,
            "codeChallenge":"E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        })),
    );
    assert_eq!(status, 200, "{approval}");
    format!(
        "/v1/external-mcp/approvals/{}/wait?seconds={seconds}",
        approval["approvalId"].as_str().unwrap()
    )
}

/// A client has 10 s for its headers and 30 s for its body. Neither limit
/// touches a request the server is still working on.
#[test]
fn stalled_clients_are_disconnected_while_long_waits_and_others_go_on() {
    let fixture = start_maintenance_fixture();
    let renew = renewal(&fixture);
    let long_wait = open(
        fixture.port,
        &operator("GET", &pending_approval(&fixture, 35), ""),
    );
    let started = Instant::now();
    let closed_after = |stream: TcpStream| {
        thread::spawn(move || (rest(stream, Duration::from_secs(60)), started.elapsed()))
    };
    let half_a_line = closed_after(open(fixture.port, "GET /hea"));
    let half_the_headers = closed_after(open(fixture.port, "GET /health HTTP/1.1\r\nHost: li"));
    let silent = closed_after(open(fixture.port, ""));
    let half_a_body = closed_after(open(
        fixture.port,
        &(operator("POST", "/v1/operations", "Content-Length: 100\r\n") + "{\"operation"),
    ));
    let long_wait = closed_after(long_wait);
    // A client that says it has sent everything still gets its answer.
    let half_closed = open(fixture.port, &operator("GET", "/v1/workspaces", ""));
    half_closed.shutdown(std::net::Shutdown::Write).unwrap();
    assert!(rest(half_closed, Duration::from_secs(10)).starts_with("HTTP/1.1 200 OK"));

    while !half_a_body.is_finished() {
        answers_promptly(&fixture, &renew);
        thread::sleep(Duration::from_millis(500));
    }
    for (name, stalled) in [
        ("half a line", half_a_line),
        ("half the headers", half_the_headers),
        ("silent", silent),
    ] {
        let (answer, after) = stalled.join().unwrap();
        assert_eq!(answer, "", "{name}: a 4xx would fence a runner");
        assert!((9..20).contains(&after.as_secs()), "{name}: {after:?}");
    }
    let (answer, after) = half_a_body.join().unwrap();
    assert_eq!(answer, "", "a 4xx would fence a runner");
    assert!((29..45).contains(&after.as_secs()), "{after:?}");
    let (answer, after) = long_wait.join().unwrap();
    assert!(answer.ends_with(r#"{"status":"pending"}"#), "{answer}");
    assert!(after.as_secs() >= 34, "{after:?}");
}

/// Waits hold their threads. If they could use up the server's, renewals would
/// queue behind them and running agents would lose their leases. 512 is
/// tokio's own limit.
#[cfg(target_os = "linux")]
#[test]
fn more_waits_than_tokio_has_threads_never_hold_up_a_lease_renewal() {
    let fixture = start_maintenance_fixture();
    let renew = renewal(&fixture);
    let wait = operator("GET", &pending_approval(&fixture, 50), "");
    let waits: Vec<_> = (0..600).map(|_| open(fixture.port, &wait)).collect();
    let status = format!("/proc/{}/status", fixture.service.id());
    let threads = || {
        let status = fs::read_to_string(&status).unwrap();
        let count = status
            .lines()
            .find_map(|line| line.strip_prefix("Threads:"));
        count.unwrap().trim().parse::<usize>().unwrap()
    };
    let deadline = Instant::now() + Duration::from_secs(30);
    while threads() < waits.len() {
        assert!(Instant::now() < deadline, "only {} threads", threads());
        thread::sleep(Duration::from_millis(50));
    }
    for _ in 0..5 {
        answers_promptly(&fixture, &renew);
    }
    assert!(threads() >= waits.len(), "the waits ended too early");
}

/// Out of file descriptors, `accept` fails until some are free. The server
/// says so, doesn't spin, and answers whoever waited once it can.
#[cfg(target_os = "linux")]
#[test]
fn the_lifecycle_survives_running_out_of_file_descriptors() {
    let fixture = start_maintenance_fixture();
    let pid = fixture.service.id();
    let limit_files = |limit: Option<libc::rlimit>| {
        let mut before = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        let new = limit.as_ref().map_or(std::ptr::null(), std::ptr::from_ref);
        let done = unsafe { libc::prlimit(pid as i32, libc::RLIMIT_NOFILE, new, &mut before) };
        assert_eq!(done, 0, "{}", std::io::Error::last_os_error());
        before
    };
    let before = limit_files(None);
    limit_files(Some(libc::rlimit {
        rlim_cur: 3,
        rlim_max: before.rlim_max,
    }));
    let waiting = open(
        fixture.port,
        "GET /health HTTP/1.1\r\nHost: lifecycle\r\n\r\n",
    );
    let refused = "can't accept connections: Too many open files";
    wait_for(|| {
        service_log(fixture.root.path())
            .contains(refused)
            .then_some(())
    });
    thread::sleep(Duration::from_millis(2500));
    limit_files(Some(before));
    let answer = rest(waiting, Duration::from_secs(10));
    assert!(answer.starts_with("HTTP/1.1 "), "{answer}");
    wait_for(|| {
        let health = request(&fixture.url, "GET", "/health", None).ok()?;
        (health.status() == 200).then_some(())
    });
    let tries = service_log(fixture.root.path()).matches(refused).count();
    assert!((2..=5).contains(&tries), "{tries} tries in about 2.5 s");
}

/// The limit is on what arrives, not on what `Content-Length` says.
#[test]
fn a_body_may_be_chunked_and_at_most_one_mebibyte() {
    let fixture = start_maintenance_fixture();
    let mebibyte = 1024 * 1024;
    let post = |headers: &str, body: &str| {
        let request = operator("POST", "/v1/operations", headers) + body;
        rest(open(fixture.port, &request), Duration::from_secs(30))
    };
    let sized = |length: usize| {
        post(
            &format!("Content-Length: {length}\r\n"),
            &" ".repeat(length),
        )
    };
    let chunked = |chunk: &str| {
        post(
            "Transfer-Encoding: chunked\r\n",
            &format!("{:x}\r\n{chunk}\r\n0\r\n\r\n", chunk.len()),
        )
    };
    let refused =
        r#"{"error":{"code":"REQUEST_TOO_LARGE","message":"request body exceeds 1 MiB"}}"#;

    let answer = sized(mebibyte);
    assert!(answer.starts_with("HTTP/1.1 400 "), "{answer}");
    assert!(answer.contains("EOF while parsing"), "{answer}");
    for answer in [sized(mebibyte + 1), chunked(&" ".repeat(mebibyte + 1))] {
        assert!(answer.starts_with("HTTP/1.1 413 "), "{answer}");
        assert!(answer.ends_with(refused), "{answer}");
    }
    let answer = chunked(r#"{"kind":"nothing"}"#);
    assert!(answer.contains("unknown variant `nothing`"), "{answer}");
}

/// Binds as a server that takes any free port does, but with only `port` on
/// offer, so that chance has no part in it.
#[cfg(target_os = "linux")]
fn any_free_port_out_of(port: u16) -> std::io::Result<()> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    // Linux 6.3; not in the libc crate for every target.
    const IP_LOCAL_PORT_RANGE: libc::c_int = 51;
    let done = |result: libc::c_int| match result {
        -1 => Err(std::io::Error::last_os_error()),
        _ => Ok(()),
    };
    unsafe {
        let descriptor = libc::socket(libc::AF_INET, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0);
        done(descriptor)?;
        let socket = OwnedFd::from_raw_fd(descriptor);
        let on: libc::c_int = 1;
        let only = u32::from(port) << 16 | u32::from(port);
        for (level, option, value) in [
            // As every `TcpListener` has it.
            (libc::SOL_SOCKET, libc::SO_REUSEADDR, (&raw const on).cast()),
            (
                libc::IPPROTO_IP,
                IP_LOCAL_PORT_RANGE,
                (&raw const only).cast(),
            ),
        ] {
            done(libc::setsockopt(
                socket.as_raw_fd(),
                level,
                option,
                value,
                4,
            ))
            .expect("limit the ports on offer");
        }
        let mut address: libc::sockaddr_in = std::mem::zeroed();
        address.sin_family = libc::AF_INET as libc::sa_family_t;
        address.sin_addr.s_addr = u32::from(std::net::Ipv4Addr::LOCALHOST).to_be();
        let size = size_of_val(&address) as libc::socklen_t;
        done(libc::bind(
            socket.as_raw_fd(),
            (&raw const address).cast(),
            size,
        ))
    }
}

/// ADM-319: a Lease stub once got the port of the lifecycle that was being
/// restarted, and answered the test in its place: 200 to `/health` and 409 to
/// a changed setting.
#[cfg(target_os = "linux")]
#[test]
fn no_other_server_gets_the_port_of_a_test_lifecycle() {
    let is_held = |port, when: &str| {
        let taken = any_free_port_out_of(port).expect_err(when);
        assert_eq!(taken.kind(), std::io::ErrorKind::AddrInUse, "{when}");
    };
    is_held(lifecycle_url().1, "before the lifecycle's first start");

    let mut fixture = start_maintenance_fixture();
    fixture.service.crash();
    is_held(fixture.port, "while the lifecycle is down");
    fixture.restart();
    set_setting(&fixture.url, "default-timezone", "America/Toronto");
}
