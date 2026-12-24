//! A real Kubernetes API for one test (ADM-168): `kube-apiserver` on its own
//! `etcd`, both from the `adm-dev` image, ready in about 3 s. Nothing else of a
//! cluster runs, so Pods are never scheduled and a test writes their status.

use super::without_host_adm_environment;
use std::{
    fs::{self, File},
    io::ErrorKind,
    net::{Ipv4Addr, SocketAddr, TcpListener},
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub const TOKEN: &str = "synthetic-api-server-token";

/// Killed when the test lets go of it, passed or failed, and by the kernel
/// when the test itself is killed.
struct Program(Child);

impl Drop for Program {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub struct ApiServer {
    // In this order: the API server goes before its etcd.
    server: Option<Program>,
    _etcd: Program,
    port: u16,
    /// Keeps `port` for this server from one start to the next.
    _reserved: OwnedFd,
    folder: tempfile::TempDir,
}

impl ApiServer {
    pub fn start() -> Self {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path();
        let key = program("openssl")
            .args(["ecparam", "-name", "prime256v1", "-genkey", "-noout"])
            .arg("-out")
            .arg(path.join("service-accounts.key"))
            .status()
            .expect("openssl, for the API server's service account key");
        assert!(key.success(), "{key}");
        fs::write(
            path.join("tokens.csv"),
            format!("{TOKEN},test,test,system:masters\n"),
        )
        .unwrap();

        let etcd = spawn(
            program("etcd")
                .arg("--data-dir")
                .arg(path.join("etcd"))
                .arg("--unsafe-no-fsync")
                .args(["--listen-client-urls", &socket(path, "client")])
                .args(["--listen-peer-urls", &socket(path, "peer")])
                // It has to name a host and port, but nobody asks for it.
                .args(["--advertise-client-urls", "http://127.0.0.1:1"]),
            &path.join("etcd.log"),
        );
        let (port, reserved) = reserve_port();
        let server = Self {
            server: Some(spawn_server(path, port)),
            _etcd: etcd,
            port,
            _reserved: reserved,
            folder,
        };
        server.write_kubeconfig();
        server.wait_until_ready();
        server
    }

    /// Every connection is refused until `start_again`; `etcd` keeps the objects.
    pub fn stop(&mut self) {
        self.server = None;
    }

    pub fn start_again(&mut self) {
        self.server = Some(spawn_server(self.folder.path(), self.port));
        self.wait_until_ready();
    }

    /// Connections are taken and nothing is answered, until `resume`.
    pub fn hang(&self) {
        self.signal(libc::SIGSTOP);
    }

    pub fn resume(&self) {
        self.signal(libc::SIGCONT);
    }

    fn signal(&self, signal: i32) {
        let server = self.server.as_ref().expect("a running API server");
        assert_eq!(unsafe { libc::kill(server.0.id() as i32, signal) }, 0);
    }

    pub fn url(&self) -> String {
        format!("https://127.0.0.1:{}", self.port)
    }

    pub fn certificate(&self) -> PathBuf {
        self.folder.path().join("certificates/apiserver.crt")
    }

    pub fn kubeconfig(&self) -> PathBuf {
        self.folder.path().join("kubeconfig")
    }

    /// The real kubectl, on this API server.
    pub fn kubectl(&self) -> Command {
        let mut command = program("kubectl");
        command.arg("--kubeconfig").arg(self.kubeconfig());
        command
    }

    fn write_kubeconfig(&self) {
        let config = serde_json::json!({
            "apiVersion":"v1","kind":"Config","current-context":"test",
            "clusters":[{"name":"test","cluster":{"server":self.url(),"certificate-authority":self.certificate()}}],
            "users":[{"name":"test","user":{"token":TOKEN}}],
            "contexts":[{"name":"test","context":{"cluster":"test","user":"test"}}],
        });
        fs::write(self.kubeconfig(), config.to_string()).unwrap();
    }

    fn wait_until_ready(&self) {
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let ready = self
                .kubectl()
                .args(["get", "--raw", "/readyz", "--request-timeout=5s"])
                .output()
                .expect("start kubectl");
            if ready.status.success() {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "the API server never became ready: {}\n{}",
                String::from_utf8_lossy(&ready.stderr),
                fs::read_to_string(self.folder.path().join("apiserver.log")).unwrap()
            );
            thread::sleep(Duration::from_millis(50));
        }
    }
}

/// Has the kernel kill `command`'s process when the test is killed, as on a
/// time limit, and so runs no `Drop`. Call it on the test's own thread: the
/// process ends with the thread that started it.
pub fn ends_with_test(command: &mut Command) -> &mut Command {
    unsafe {
        command.pre_exec(
            || match libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) {
                0 => Ok(()),
                _ => Err(std::io::Error::last_os_error()),
            },
        )
    }
}

fn program(name: &str) -> Command {
    let mut command = Command::new(name);
    without_host_adm_environment(&mut command);
    // Everything here is on this machine.
    for proxy in ["http_proxy", "https_proxy", "all_proxy"] {
        command.env_remove(proxy).env_remove(proxy.to_uppercase());
    }
    command
}

fn socket(folder: &Path, name: &str) -> String {
    format!("unix://{}", folder.join(name).display())
}

/// Without the program the test fails, in CI too: it is never skipped.
fn spawn(command: &mut Command, log: &Path) -> Program {
    let log = File::options().create(true).append(true).open(log).unwrap();
    let child = ends_with_test(command)
        .stdin(Stdio::null())
        .stdout(log.try_clone().unwrap())
        .stderr(log)
        .spawn()
        .unwrap_or_else(|error| {
            let name = command.get_program().to_string_lossy();
            if error.kind() == ErrorKind::NotFound {
                panic!("no {name} on PATH: run this test in the adm-dev image, which has it (image/Dockerfile)");
            }
            panic!("start {name}: {error}")
        });
    Program(child)
}

fn spawn_server(folder: &Path, port: u16) -> Program {
    let key = folder.join("service-accounts.key");
    spawn(
        program("kube-apiserver")
            .args(["--etcd-servers", &socket(folder, "client")])
            .args(["--bind-address", "127.0.0.1"])
            .args(["--secure-port", &port.to_string()])
            // Shares the port with the socket that reserves it.
            .arg("--permit-port-sharing")
            .arg("--cert-dir")
            .arg(folder.join("certificates"))
            .arg("--token-auth-file")
            .arg(folder.join("tokens.csv"))
            .args(["--authorization-mode", "RBAC"])
            .args(["--service-cluster-ip-range", "10.43.0.0/16"])
            .args([
                "--service-account-issuer",
                "https://kubernetes.default.svc.cluster.local",
            ])
            .arg("--service-account-key-file")
            .arg(&key)
            .arg("--service-account-signing-key-file")
            .arg(&key),
        &folder.join("apiserver.log"),
    )
}

/// A port that stays this test's: bound but never listened on, so no other
/// process gets it (ADM-187) and every connection goes to the API server.
fn reserve_port() -> (u16, OwnedFd) {
    unsafe {
        let descriptor = libc::socket(libc::AF_INET, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0);
        assert!(descriptor >= 0, "{}", std::io::Error::last_os_error());
        let socket = OwnedFd::from_raw_fd(descriptor);
        let on: libc::c_int = 1;
        let shared = libc::setsockopt(
            socket.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_REUSEPORT,
            (&raw const on).cast(),
            size_of_val(&on) as libc::socklen_t,
        );
        assert_eq!(shared, 0, "{}", std::io::Error::last_os_error());
        let mut address: libc::sockaddr_in = std::mem::zeroed();
        address.sin_family = libc::AF_INET as libc::sa_family_t;
        address.sin_addr.s_addr = u32::from(Ipv4Addr::LOCALHOST).to_be();
        let size = size_of_val(&address) as libc::socklen_t;
        let bound = libc::bind(socket.as_raw_fd(), (&raw const address).cast(), size);
        assert_eq!(bound, 0, "{}", std::io::Error::last_os_error());
        // Only asks for the address: the socket doesn't listen.
        let listener = TcpListener::from(socket);
        let SocketAddr::V4(address) = listener.local_addr().unwrap() else {
            unreachable!("an IPv4 socket")
        };
        (address.port(), listener.into())
    }
}
