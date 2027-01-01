mod support;
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Output, Stdio},
};
use support::{FakeHttpServer, adm_command};

fn invoke(root: &Path, arguments: &[&str], input: &str) -> Output {
    let mut child = adm_command()
        .env("HOME", root)
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("XDG_DATA_HOME", root.join("data"))
        .env(
            "PATH",
            format!(
                "{}:{}",
                root.join("bin").display(),
                std::env::var("PATH").unwrap()
            ),
        )
        .env_remove("KUBECONFIG")
        .current_dir(root)
        .args(arguments)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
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
fn setup_installs_connects_and_reuses_the_controller_without_manual_credentials() {
    let root = tempfile::Builder::new()
        .prefix("adm $VALUE %q \"quoted\" \\slash ")
        .tempdir()
        .unwrap();
    fs::create_dir(root.path().join("bin")).unwrap();
    let manifest = json!({"apiVersion":"v1","kind":"List","items":[
        {"apiVersion":"v1","kind":"Namespace","metadata":{"name":"adm-system"}},
        {"apiVersion":"v1","kind":"PersistentVolumeClaim","metadata":{"name":"adm-lifecycle-state","namespace":"adm-system"},"spec":{"storageClassName":"adm-replicated"}},
        {"apiVersion":"v1","kind":"PersistentVolumeClaim","metadata":{"name":"adm-repository-bases","namespace":"adm-system"},"spec":{"accessModes":["ReadWriteMany"],"storageClassName":"adm-replicated"}},
        {"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"adm-lifecycle","namespace":"adm-system"},"spec":{"template":{"spec":{"initContainers":[{"name":"prepare-state","image":"old-image"}],"containers":[{"name":"lifecycle","image":"old-image"}]}}}},
        {"apiVersion":"v1","kind":"Service","metadata":{"name":"adm-lifecycle","namespace":"adm-system"}},
        {"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"adm-failover","namespace":"adm-system"},"spec":{"template":{"spec":{"containers":[{"name":"failover","image":"old-image"}]}}}},
        {"apiVersion":"apps/v1","kind":"DaemonSet","metadata":{"name":"adm-node-cache","namespace":"adm-system"},"spec":{"template":{"spec":{"containers":[{"name":"node-cache","image":"old-image"}]}}}},
        {"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"adm-agy-gateway","namespace":"adm-system"},"spec":{"template":{"spec":{"containers":[{"name":"agy-gateway","image":"old-image"}]}}}},
        {"apiVersion":"v1","kind":"ServiceAccount","metadata":{"name":"adm-external-mcp","namespace":"adm-system"}},
        {"apiVersion":"rbac.authorization.k8s.io/v1","kind":"ClusterRoleBinding","metadata":{"name":"adm-external-mcp"}},
        {"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"adm-external-mcp","namespace":"adm-system"},"spec":{"template":{"spec":{"containers":[{"name":"external-mcp","image":"old-image"}]}}}},
        {"apiVersion":"v1","kind":"Service","metadata":{"name":"adm-external-mcp","namespace":"adm-system"}}
    ]});
    fs::write(root.path().join("manifest.json"), manifest.to_string()).unwrap();
    // Homelab's hand-installed Longhorn (2026-12-04), which setup and update
    // now configure for ADM (TASK-87).
    fs::write(
        root.path().join("longhorn-default-setting.json"),
        json!({"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"longhorn-default-setting","namespace":"longhorn-system"},"data":{"default-setting.yaml":"priority-class: longhorn-critical\ndefault-replica-count: \"3\"\nstorage-over-provisioning-percentage: \"150\"\nstorage-reserved-percentage-for-default-disk: \"30\"\nstorage-minimal-available-percentage: \"25\""}}).to_string(),
    )
    .unwrap();
    let kubectl = root.path().join("bin/kubectl");
    fs::write(&kubectl, r#"#!/usr/bin/python3
import json,pathlib,sys
root=pathlib.Path(__file__).parent.parent
args=sys.argv[1:]
with (root/'kubectl.log').open('a') as log: log.write(json.dumps(args)+'\n')
classes_path=root/'classes.json'
if not classes_path.exists():
 # As on homelab before ADM owned them: no ext4 options (TASK-87).
 longhorn={'numberOfReplicas':'3','dataLocality':'disabled','fsType':'ext4','dataEngine':'v1','disableRevisionCounter':'false','replicaSoftAntiAffinity':'disabled'}
 classes_path.write_text(json.dumps({'adm-replicated':{'metadata':{'name':'adm-replicated'},'provisioner':'driver.longhorn.io','reclaimPolicy':'Delete','volumeBindingMode':'WaitForFirstConsumer','allowVolumeExpansion':True,'parameters':longhorn},'adm-scratch':{'metadata':{'name':'adm-scratch'},'provisioner':'driver.longhorn.io','reclaimPolicy':'Delete','volumeBindingMode':'WaitForFirstConsumer','allowVolumeExpansion':True,'parameters':{'numberOfReplicas':'1','dataLocality':'strict-local','fsType':'ext4','dataEngine':'v1'}}}))
classes=json.loads(classes_path.read_text())
if args[:2]==['get','storageclass'] and args[2] in classes:
 print(json.dumps(classes[args[2]]))
elif args[:2]==['get','storageclass'] and '--ignore-not-found' in args: pass
elif args[:2]==['get','storageclass']:
 print(json.dumps({'metadata':{'name':args[2]},'provisioner':'driver.longhorn.io'}))
elif args[:2]==['delete','storageclass']:
 del classes[args[2]]; classes_path.write_text(json.dumps(classes)); print('storageclass deleted')
elif args[:3]==['get','cohorts.kueue.x-k8s.io','adm-coding-agents']:
 if (root/'cohort.json').exists(): print((root/'cohort.json').read_text())
elif args[:3]==['create','-f','-']: (root/'cohort.json').write_text(sys.stdin.read())
elif args[:3]==['patch','cohorts.kueue.x-k8s.io','adm-coding-agents']:
 with (root/'cohort-patches').open('a') as log: log.write(args[args.index('-p')+1]+'\n')
# The cluster's own addresses, which workspaces are kept from (ADM-161).
elif args[:2]==['get','nodes,servicecidrs.networking.k8s.io,endpointslices.discovery.k8s.io,services']:
 print((root/'cluster-network.json').read_text() if (root/'cluster-network.json').exists() else '{"kind":"List","items":[{"kind":"Node","metadata":{"name":"test-node"},"spec":{"podCIDRs":["10.42.0.0/24"]},"status":{"addresses":[{"type":"InternalIP","address":"192.168.7.10"},{"type":"Hostname","address":"test-node"}]}},{"kind":"ServiceCIDR","metadata":{"name":"kubernetes"},"spec":{"cidrs":["10.43.0.0/16"]}},{"kind":"EndpointSlice","metadata":{"name":"kubernetes","namespace":"default","labels":{"kubernetes.io/service-name":"kubernetes"}},"endpoints":[{"addresses":["192.168.7.10"]}],"ports":[{"name":"https","port":6443,"protocol":"TCP"}]},{"kind":"Service","metadata":{"name":"kubernetes","namespace":"default"},"spec":{"clusterIPs":["10.43.0.1"],"ports":[{"name":"https","port":443,"targetPort":6443}]}}]}')
elif args==['get','nodes','-o','json']:
 print(json.dumps({'items':[{'metadata':{'name':'test-node'},'status':{'nodeInfo':{'kubeletVersion':'v1.36.5+k3s1','operatingSystem':'linux','architecture':'amd64','kernelVersion':'6.12.57+deb13-amd64','containerRuntimeVersion':'containerd://2.1.5-k3s1'},'runtimeHandlers':[{'name':'','features':{'userNamespaces':True}}]}}]}))
elif args==['get','pods','-A','-o','json']:
 print((root/'pods.json').read_text() if (root/'pods.json').exists() else '{"items":[]}')
elif args[:2]==['get','networkpolicies']:
 print((root/'networkpolicies.json').read_text() if (root/'networkpolicies.json').exists() else '{"items":[]}')
elif args[:2]==['get','nodes.longhorn.io']:
 print(json.dumps({'items':[{'metadata':{'name':'node-'+str(i)},'status':{'diskStatus':{}}} for i in range(3)]}))
elif args[:2]==['create','--dry-run=client']:
 for item in json.loads((root/'manifest.json').read_text())['items']: print(json.dumps(item))
elif args[:3]==['apply','-f','-']:
 value=json.load(sys.stdin)
 if value['kind']=='List' and any(i['kind']=='StorageClass' for i in value['items']):
  (root/'storage-applied.json').write_text(json.dumps(value))
  for i in value['items']:
   if i['kind']=='StorageClass': classes[i['metadata']['name']]=i
  classes_path.write_text(json.dumps(classes))
 elif value['kind']=='List': (root/'applied.json').write_text(json.dumps(value))
 print('configured')
elif args[:2]==['get','csidriver']:
 print('Error from server (NotFound): csidrivers.storage.k8s.io \"driver.longhorn.io\" not found',file=sys.stderr);sys.exit(1)
elif 'get' in args and 'configmap' in args and 'longhorn-default-setting' in args:
 cm=root/'longhorn-default-setting.json'
 if not cm.exists(): print('Error from server (NotFound): namespaces \"longhorn-system\" not found',file=sys.stderr);sys.exit(1)
 print(cm.read_text())
elif args[:5]==['-n','longhorn-system','patch','configmap','longhorn-default-setting']:
 cm=root/'longhorn-default-setting.json';value=json.loads(cm.read_text());value['data'].update(json.loads(args[args.index('-p')+1])['data']);cm.write_text(json.dumps(value))
 print('configmap/longhorn-default-setting patched')
elif args[:4]==['-n','longhorn-system','patch','settings.longhorn.io']:
 settings=root/'longhorn-settings.json';values=json.loads(settings.read_text()) if settings.exists() else {}
 values[args[4]]=json.loads(args[args.index('-p')+1])['value'];settings.write_text(json.dumps(values))
 print('setting.longhorn.io/'+args[4]+' patched')
elif args[:5]==['-n','adm-system','get','configmap','adm-external-mcp']:
 cm=root/'external-mcp-url.json'
 if cm.exists(): print(cm.read_text())
elif args[:5]==['-n','adm-system','get','secret','adm-lifecycle-token']:
 token=root/'controller-token'
 if '--ignore-not-found' in args:
  if token.exists(): print('secret/adm-lifecycle-token')
 elif token.exists(): print(token.read_text())
 else: print('missing controller token',file=sys.stderr);sys.exit(1)
elif args[:6]==['-n','adm-system','create','secret','generic','adm-lifecycle-token']:
 token=root/'controller-token'
 if token.exists(): print('refusing token rotation',file=sys.stderr);sys.exit(1)
 token.write_bytes(sys.stdin.buffer.read());token.chmod(0o600)
 print('secret/adm-lifecycle-token created')
elif args[:3]==['get','deployment','adm-lifecycle'] and '--ignore-not-found' in args:
 pass  # a fresh cluster: no installed lifecycle, so no old default model to move (TASK-255)
elif args[:3]==['get','pvc','adm-repository-bases']:
 claim=json.loads((root/'bases-claim.json').read_text()) if (root/'bases-claim.json').exists() else {}
 print(json.dumps({**claim,'status':{'phase':'Pending' if (root/'bases-pending').exists() else 'Bound'}}))
elif args[:2]==['get','events']:
 print(json.dumps({'items':[{'message':'failed to provision volume: access mode ReadWriteMany is not supported'}]}))
elif args[:5]==['-n','adm-system','rollout','status','deployment/adm-lifecycle']:
 if (root/'fail-rollout').exists(): print('ImagePullBackOff: fixture registry denied',file=sys.stderr);sys.exit(1)
 print('successfully rolled out')
elif args[:4]==['-n','adm-system','port-forward','service/adm-lifecycle']:
 # A real forward: gone as soon as adm stops this process.
 import socket,threading
 def pipe(source,target):
  while data:=source.recv(65536): target.sendall(data)
  target.shutdown(socket.SHUT_WR)
 listener=socket.create_server(('127.0.0.1',0))
 print('Forwarding from 127.0.0.1:%d -> 7433'%listener.getsockname()[1],flush=True)
 while True:
  client=listener.accept()[0]
  server=socket.create_connection(('127.0.0.1',int((root/'lifecycle-port').read_text())))
  for pair in ((client,server),(server,client)): threading.Thread(target=pipe,args=pair,daemon=True).start()
elif args[:5]==['-n','adm-system','rollout','status','deployment/adm-external-mcp']:
 print('successfully rolled out')
else: print('unexpected kubectl args: '+repr(args),file=sys.stderr);sys.exit(2)
"#).unwrap();
    fs::set_permissions(&kubectl, fs::Permissions::from_mode(0o755)).unwrap();
    let token_path = root.path().join("controller-token");
    let server = FakeHttpServer::start(move |listener| {
        // One list, and four setups that list workspaces, read whether the
        // default timezone is set, and read the two settings of the agent
        // slots' Cohort (ADM-250).
        for _ in 0..17 {
            let (mut stream, request) = listener.accept();
            let token = fs::read_to_string(&token_path).unwrap();
            let settings = request.starts_with("GET /v1/settings ");
            let authorized = (settings || request.starts_with("GET /v1/workspaces "))
                && request
                    .to_ascii_lowercase()
                    .contains(&format!("authorization: bearer {}", token.trim()));
            let (status, body) = if authorized && settings {
                (
                    "200 OK",
                    r#"{"revision":0,"settings":[{"key":"default-timezone","value":null},{"key":"queue-slots-per-node","value":"3"},{"key":"queue-slot-resource","value":"claude-slots"}]}"#,
                )
            } else if authorized {
                ("200 OK", "[]")
            } else {
                (
                    "401 Unauthorized",
                    r#"{"error":{"message":"fixture authentication rejected"}}"#,
                )
            };
            write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        }
    });
    let url = server.url();
    let arguments = ["--kubectl", "bin/kubectl", "--lifecycle-url", &url, "setup"];
    // ADM-161: setup changes nothing in a cluster that doesn't say which
    // addresses are its own, or whose workspaces only `adm update` may move.
    let node = |spec: Value| {
        json!({"items":[{"kind":"Node","metadata":{"name":"odd-node"},"spec":spec},
            {"kind":"Node","metadata":{"name":"node"},"spec":{"podCIDRs":["11.42.0.0/24"]}},
            {"kind":"ServiceCIDR","spec":{"cidrs":["11.43.0.0/16"]}},
            {"kind":"Service","metadata":{"name":"kubernetes"},"spec":{"clusterIPs":["11.43.0.1"],"ports":[{"port":443}]}}]})
    };
    let odd_pod = json!({"items":[{"metadata":{"namespace":"web","name":"shop"},"status":{"phase":"Running","podIPs":[{"ip":"11.99.0.7"}]}}]});
    let old_policy = json!({"items":[{"metadata":{"name":"workspace-isolation","labels":{"adm.dev/workspace-id":"w"}},"spec":{"egress":[{"to":[{"ipBlock":{"cidr":"0.0.0.0/0","except":["169.254.0.0/16"]}}]}]}}]});
    for (file, content, reason) in [
        (
            "cluster-network.json",
            node(json!({})),
            "odd-node has no spec.podCIDRs",
        ),
        (
            "cluster-network.json",
            json!({"items":[]}),
            "can't read the cluster's Service range",
        ),
        (
            "pods.json",
            odd_pod,
            "Pod web/shop has the address 11.99.0.7",
        ),
        ("networkpolicies.json", old_policy, "run adm update instead"),
    ] {
        fs::write(root.path().join(file), content.to_string()).unwrap();
        let refused = invoke(root.path(), &arguments, "\n\n\n\n");
        let error = String::from_utf8_lossy(&refused.stderr);
        assert!(
            !refused.status.success() && error.contains(reason),
            "{error}"
        );
        assert!(!root.path().join("applied.json").exists(), "{error}");
        fs::remove_file(root.path().join(file)).unwrap();
    }
    let output = assert_ok(invoke(
        root.path(),
        &arguments,
        "registry.example/adm-code:v2\n\nreplicated-work\n\n",
    ));
    // Setup asks for no timezone; it says where to set one (ADM-153).
    let told = String::from_utf8_lossy(&output.stdout);
    assert!(!told.contains("timezone ("), "{told}");
    assert!(
        told.contains("adm settings set default-timezone "),
        "{told}"
    );
    let config_path = root.path().join("config/adm/config.json");
    let configured: Value = serde_json::from_slice(&fs::read(&config_path).unwrap()).unwrap();
    assert_eq!(configured["lifecycle"]["url"], url);
    assert_eq!(configured["lifecycle"]["namespace"], "adm-system");
    assert_eq!(
        configured["lifecycle"]["kubectl"],
        kubectl.to_str().unwrap()
    );
    let token = fs::read_to_string(root.path().join("controller-token")).unwrap();
    assert!(token.trim().len() >= 32);
    assert!(!String::from_utf8_lossy(&output.stdout).contains(token.trim()));
    assert!(!String::from_utf8_lossy(&output.stderr).contains(token.trim()));
    assert!(
        !fs::read_to_string(&config_path)
            .unwrap()
            .contains(token.trim())
    );
    assert!(
        !root.path().join("config/systemd/user").exists(),
        "ordinary setup must not install a per-device service"
    );
    let applied: Value =
        serde_json::from_slice(&fs::read(root.path().join("applied.json")).unwrap()).unwrap();
    let items = applied["items"].as_array().unwrap();
    let pod = &items
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap()["spec"]["template"]["spec"];
    assert_eq!(
        pod["containers"][0]["image"],
        "ghcr.io/nwylynko/agentic-dev-machines/adm-control:latest"
    );
    assert_eq!(
        pod["initContainers"][0]["image"],
        "ghcr.io/nwylynko/agentic-dev-machines/adm-control:latest"
    );
    // TASK-91: setup and update apply the failover Deployment on the same image.
    assert_eq!(
        items
            .iter()
            .find(|item| item["kind"] == "Deployment" && item["metadata"]["name"] == "adm-failover")
            .unwrap()["spec"]["template"]["spec"]["containers"][0]["image"],
        "ghcr.io/nwylynko/agentic-dev-machines/adm-control:latest"
    );
    // TASK-176: and the node cache's LRU sweep, one per node.
    assert_eq!(
        items
            .iter()
            .find(|item| item["kind"] == "DaemonSet" && item["metadata"]["name"] == "adm-node-cache")
            .unwrap()["spec"]["template"]["spec"]["containers"][0]["image"],
        "ghcr.io/nwylynko/agentic-dev-machines/adm-control:latest"
    );
    // ADM-393: and the agy Google gateway Deployment on the same control image.
    assert_eq!(
        items
            .iter()
            .find(|item| item["kind"] == "Deployment"
                && item["metadata"]["name"] == "adm-agy-gateway")
            .unwrap()["spec"]["template"]["spec"]["containers"][0]["image"],
        "ghcr.io/nwylynko/agentic-dev-machines/adm-control:latest"
    );
    assert_eq!(
        items
            .iter()
            .find(|item| item["kind"] == "PersistentVolumeClaim")
            .unwrap()["spec"]["storageClassName"],
        "replicated-work"
    );
    // ADM-250: setup makes the Cohort, not only an update: after a cluster is
    // rebuilt the agents' queue has no slots without it.
    let cohort: Value =
        serde_json::from_slice(&fs::read(root.path().join("cohort.json")).unwrap()).unwrap();
    assert_eq!(cohort["kind"], "Cohort");
    assert_eq!(cohort["metadata"]["name"], "adm-coding-agents");
    assert_eq!(
        cohort["metadata"]["annotations"],
        serde_json::json!({"adm.dev/slots-per-node":"3","adm.dev/slot-resource":"claude-slots"})
    );
    assert_eq!(
        cohort["spec"]["resourceGroups"][0]["flavors"][0]["resources"][0],
        serde_json::json!({"name":"claude-slots","nominalQuota":"0"})
    );
    // TASK-87: setup configures Longhorn for ADM's storage model.
    let storage: Value =
        serde_json::from_slice(&fs::read(root.path().join("storage-applied.json")).unwrap())
            .unwrap();
    let storage = storage["items"].as_array().unwrap();
    let class = |name: &str| {
        storage
            .iter()
            .find(|item| item["kind"] == "StorageClass" && item["metadata"]["name"] == name)
            .unwrap_or_else(|| panic!("setup applies StorageClass {name}"))
            .clone()
    };
    let scratch = class("adm-scratch");
    assert_eq!(scratch["provisioner"], "driver.longhorn.io");
    assert_eq!(scratch["reclaimPolicy"], "Delete");
    assert_eq!(scratch["volumeBindingMode"], "WaitForFirstConsumer");
    // A blank 16Gi ext4 volume stored 388Mi (inode tables zeroed after mount
    // plus a 128MiB journal); with these, 26Mi (homelab probe, 2026-12-04).
    assert_eq!(
        scratch["parameters"],
        json!({"numberOfReplicas":"1","dataLocality":"strict-local","fsType":"ext4","dataEngine":"v1","mkfsParams":"-J size=16"}),
        "scratch is one copy on the Pod's own node"
    );
    assert_eq!(scratch["mountOptions"], json!(["noinit_itable"]));
    // ADM owns its replicated class too: a copy on up to 3 nodes. No small
    // journal: the repository bases volume is shared over NFS, and with
    // `-J size=16` Longhorn's share manager never served it, so a fresh
    // cluster's lifecycle never became ready (CI build 8a71751).
    let replicated = class("adm-replicated");
    assert_eq!(
        replicated["parameters"],
        json!({"numberOfReplicas":"3","dataLocality":"disabled","fsType":"ext4","dataEngine":"v1","disableRevisionCounter":"false","replicaSoftAntiAffinity":"disabled"})
    );
    assert_eq!(replicated["mountOptions"], json!(["noinit_itable"]));
    assert_eq!(replicated["allowVolumeExpansion"], true);
    // Parameters cannot change in place: a class that differs is replaced
    // (bound volumes keep working), and one that matches is left alone.
    let deletes = |log: &str| {
        log.lines()
            .filter(|line| line.starts_with("[\"delete\", \"storageclass\""))
            .count()
    };
    let log = fs::read_to_string(root.path().join("kubectl.log")).unwrap();
    assert_eq!(deletes(&log), 2, "{log}");
    let trim = storage
        .iter()
        .find(|item| item["kind"] == "RecurringJob")
        .unwrap();
    assert_eq!(trim["metadata"]["namespace"], "longhorn-system");
    assert_eq!(trim["spec"]["task"], "filesystem-trim");
    assert_eq!(trim["spec"]["groups"], json!(["default"]));
    let settings: Value =
        serde_json::from_slice(&fs::read(root.path().join("longhorn-settings.json")).unwrap())
            .unwrap();
    assert_eq!(
        settings,
        json!({
            "storage-minimal-available-percentage":"15",
            "storage-over-provisioning-percentage":"2500",
            "remove-snapshots-during-filesystem-trim":"true",
        })
    );
    // Longhorn rewrites its settings from this ConfigMap when it restarts, so
    // a patch of the settings alone is lost (deploy/storage.md).
    let defaults: Value = serde_json::from_slice(
        &fs::read(root.path().join("longhorn-default-setting.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        defaults["data"]["default-setting.yaml"],
        "priority-class: longhorn-critical\ndefault-replica-count: \"3\"\nstorage-over-provisioning-percentage: \"2500\"\nstorage-reserved-percentage-for-default-disk: \"30\"\nstorage-minimal-available-percentage: \"15\"\nremove-snapshots-during-filesystem-trim: \"true\""
    );
    // TASK-238: no external MCP until its public URL is set.
    assert!(
        !items
            .iter()
            .any(|item| item["metadata"]["name"] == "adm-external-mcp"),
        "{items:?}"
    );
    assert!(
        String::from_utf8_lossy(&output.stderr)
            .contains("set one with adm external-mcp url https://HOST/mcp")
    );
    let output = assert_ok(invoke(root.path(), &["list", "--json"], ""));
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap(),
        json!([])
    );
    // With a public URL, setup serves the external MCP on the release image
    // and hands its adm the release files.
    fs::write(
        root.path().join("external-mcp-url.json"),
        json!({"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"adm-external-mcp","namespace":"adm-system"},"data":{"url":"https://adm.example.com/mcp"}}).to_string(),
    )
    .unwrap();
    // From a release, whose VERSION the server's Pods carry (ADM-182).
    let release_dir = root.path().join("release");
    fs::create_dir(&release_dir).unwrap();
    fs::write(release_dir.join("VERSION"), "v7.7.7\n").unwrap();
    let released_arguments = [
        &["--project-dir", release_dir.to_str().unwrap()][..],
        &arguments[..],
    ]
    .concat();
    let output = assert_ok(invoke(root.path(), &released_arguments, "\n\n\n\n"));
    assert!(
        String::from_utf8_lossy(&output.stderr)
            .contains("serving the external MCP at https://adm.example.com/mcp")
    );
    let applied: Value =
        serde_json::from_slice(&fs::read(root.path().join("applied.json")).unwrap()).unwrap();
    let external = applied["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| {
            item["metadata"]["name"] == "adm-external-mcp"
                || item["metadata"]["name"] == "adm-external-mcp-release"
        })
        .map(|item| (item["kind"].as_str().unwrap().to_owned(), item.clone()))
        .collect::<std::collections::BTreeMap<_, _>>();
    assert_eq!(
        external.keys().collect::<Vec<_>>(),
        [
            "ClusterRoleBinding",
            "ConfigMap",
            "Deployment",
            "Service",
            "ServiceAccount"
        ]
    );
    assert_eq!(
        external["Deployment"]["spec"]["template"]["spec"]["containers"][0]["image"],
        "ghcr.io/nwylynko/agentic-dev-machines/adm-control:latest"
    );
    assert_eq!(
        external["ConfigMap"]["metadata"]["name"],
        "adm-external-mcp-release"
    );
    assert_eq!(external["ConfigMap"]["data"]["VERSION"], "v7.7.7");
    // ADM-182: each ReplicaSet keeps the release it was installed from, which
    // its readiness compares with the lifecycle's; the release files are
    // applied before the Deployment, so a new Pod never mounts the old ones.
    assert!(
        external["Deployment"]["spec"]["template"]["spec"]["containers"][0]["env"]
            .as_array()
            .unwrap()
            .contains(&json!({"name":"ADM_RELEASE","value":"v7.7.7"})),
        "{}",
        external["Deployment"]
    );
    // ADM-226: so do adm-failover's Pods, for `adm doctor`.
    let failover = applied["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "Deployment" && item["metadata"]["name"] == "adm-failover")
        .unwrap();
    assert_eq!(
        failover["spec"]["template"]["spec"]["containers"][0]["env"],
        json!([{"name":"ADM_RELEASE","value":"v7.7.7"}])
    );
    let position = |kind: &str| {
        applied["items"]
            .as_array()
            .unwrap()
            .iter()
            .position(|item| {
                item["kind"] == kind
                    && item["metadata"]["name"]
                        .as_str()
                        .unwrap()
                        .starts_with("adm-external-mcp")
            })
            .unwrap()
    };
    assert!(position("ConfigMap") < position("Deployment"));
    // Setup returns only once the external MCP rolled out, after the lifecycle.
    let log = fs::read_to_string(root.path().join("kubectl.log")).unwrap();
    let lifecycle_rollout = log
        .rfind(r#""rollout", "status", "deployment/adm-lifecycle""#)
        .unwrap();
    let external_rollout = log
        .rfind(r#""rollout", "status", "deployment/adm-external-mcp""#)
        .expect(&log);
    assert!(lifecycle_rollout < external_rollout, "{log}");
    fs::remove_file(root.path().join("external-mcp-url.json")).unwrap();
    let log = fs::read_to_string(root.path().join("kubectl.log")).unwrap();
    assert_eq!(
        deletes(&log),
        2,
        "a second setup leaves matching classes alone"
    );
    fs::write(root.path().join("client-token"), &token).unwrap();
    let explicit_arguments = [
        "--kubectl",
        kubectl.to_str().unwrap(),
        "--lifecycle-url",
        &url,
        "--lifecycle-token-file",
        "client-token",
        "setup",
    ];
    assert_ok(invoke(root.path(), &explicit_arguments, "\n\n\n\n"));
    let configured: Value = serde_json::from_slice(&fs::read(&config_path).unwrap()).unwrap();
    assert_eq!(
        configured["lifecycle"]["tokenFile"],
        root.path().join("client-token").to_str().unwrap()
    );
    // Without a URL, as on a new client, setup reaches the lifecycle through
    // its own port-forward, which has to last for every request it makes.
    fs::write(root.path().join("lifecycle-port"), server.port.to_string()).unwrap();
    let explicit_config = fs::read(&config_path).unwrap();
    fs::remove_file(&config_path).unwrap();
    let output = invoke(
        root.path(),
        &["--kubectl", "bin/kubectl", "setup"],
        "\n\n\n\n",
    );
    server.finish(&output);
    let output = assert_ok(output);
    assert!(
        String::from_utf8_lossy(&output.stdout).contains("adm settings set default-timezone "),
        "{output:?}"
    );
    let configured: Value = serde_json::from_slice(&fs::read(&config_path).unwrap()).unwrap();
    assert_eq!(configured["lifecycle"]["forward"], true);
    fs::write(&config_path, explicit_config).unwrap();
    assert_eq!(
        fs::read_to_string(root.path().join("controller-token")).unwrap(),
        token
    );
    let calls = fs::read_to_string(root.path().join("kubectl.log")).unwrap();
    assert_eq!(calls.matches("--from-file=token=/dev/stdin").count(), 1);
    assert!(!calls.contains(token.trim()));
    let saved = fs::read(&config_path).unwrap();
    fs::write(root.path().join("fail-rollout"), "").unwrap();
    let output = invoke(root.path(), &arguments, "\n\n\n\n");
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("ImagePullBackOff"));
    assert!(
        !String::from_utf8_lossy(&output.stderr).contains("ReadWriteMany"),
        "a bound bases volume is not blamed"
    );
    assert_eq!(fs::read(&config_path).unwrap(), saved);
    // The shared repository bases volume uses the chosen StorageClass, and a
    // class without ReadWriteMany is named as the reason the lifecycle cannot
    // start (TASK-113).
    let applied: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(root.path().join("applied.json")).unwrap())
            .unwrap();
    let classes: Vec<_> = applied["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["kind"] == "PersistentVolumeClaim")
        .map(|claim| claim["spec"]["storageClassName"].clone())
        .collect();
    assert_eq!(classes.len(), 2);
    assert!(
        classes
            .iter()
            .all(|class| *class == classes[0] && *class != "adm-replicated"),
        "{classes:?}"
    );
    fs::write(root.path().join("bases-pending"), "").unwrap();
    let output = invoke(root.path(), &arguments, "\n\n\n\n");
    assert!(!output.status.success());
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(
        error.contains("adm-system/adm-repository-bases is Pending (failed to provision volume: access mode ReadWriteMany is not supported)")
            && error.contains("must support ReadWriteMany, see deploy/storage.md"),
        "{error}"
    );
    fs::remove_file(root.path().join("bases-pending")).unwrap();
    // A claim's access modes can't change, so setup applies the ones it has:
    // a claim from before Longhorn was added stays the lifecycle's (ADM-295).
    for mode in ["ReadWriteMany", "ReadWriteOnce"] {
        fs::write(
            root.path().join("bases-claim.json"),
            json!({"spec":{"accessModes":[mode]}}).to_string(),
        )
        .unwrap();
        assert!(!invoke(root.path(), &arguments, "\n\n\n\n").status.success());
        let applied: Value =
            serde_json::from_slice(&fs::read(root.path().join("applied.json")).unwrap()).unwrap();
        let claim = applied["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["metadata"]["name"] == "adm-repository-bases")
            .unwrap();
        assert_eq!(claim["spec"]["accessModes"], json!([mode]));
    }
    fs::remove_file(root.path().join("bases-claim.json")).unwrap();
    assert_eq!(
        fs::read_to_string(root.path().join("controller-token")).unwrap(),
        token
    );
    assert!(!root.path().join("systemctl.log").exists());
    fs::write(
        root.path().join("client-token"),
        "synthetic-mismatched-token",
    )
    .unwrap();
    let output = invoke(root.path(), &explicit_arguments, "\n\n\n\n");
    assert!(!output.status.success());
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(error.contains("does not match"), "{error}");
    assert!(!error.contains("synthetic-mismatched-token"), "{error}");
    assert_eq!(
        fs::read_to_string(root.path().join("controller-token")).unwrap(),
        token
    );
    assert_eq!(fs::read(&config_path).unwrap(), saved);
    // Without Longhorn there is no scratch disk: setup stops before touching
    // the control plane and names what is missing (TASK-87).
    fs::write(root.path().join("client-token"), &token).unwrap();
    fs::remove_file(root.path().join("longhorn-default-setting.json")).unwrap();
    fs::remove_file(root.path().join("applied.json")).unwrap();
    let output = invoke(root.path(), &explicit_arguments, "\n\n\n\n");
    assert!(!output.status.success());
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(
        error.contains("Missing: Longhorn: ")
            && error.contains("Nothing was changed.")
            && error.contains("deploy/storage.md"),
        "{error}"
    );
    assert!(
        !root.path().join("applied.json").exists(),
        "the control plane is not applied without Longhorn"
    );
}
