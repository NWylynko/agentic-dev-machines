//! `adm setup` and ADM's StorageClasses, with and without Longhorn (ADM-295).
//! The fake cluster fails the lifecycle's rollout, the step after everything
//! setup applies.
mod support;
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Output, Stdio},
};
use support::adm_command;

/// `classes.json` has the StorageClasses; `longhorn` and `csidriver` say what
/// is there of Longhorn: yes, no, or anything else for an API that refuses.
const KUBECTL: &str = r#"#!/usr/bin/env python3
import json, pathlib, sys
root=pathlib.Path(__file__).parent
args=[arg for arg in sys.argv[1:] if not arg.startswith('--request-timeout=')]
def missing(what): sys.exit('Error from server (NotFound): '+what+' not found')
def there(what, answer):
    state=(root/what).read_text()
    if state=='no': missing(what)
    if state!='yes': sys.exit('Error from server (Forbidden): '+what+' is forbidden')
    print(json.dumps(answer))
classes=json.loads((root/'classes.json').read_text())
if args[0]=='get' or 'get' in args[:3]: pass
elif args[:2]!=['create','--dry-run=client']:
    body='' if '-' not in args and '--from-file=token=/dev/stdin' not in args else sys.stdin.read()
    with (root/'writes').open('a') as log:
        log.write(json.dumps([args, json.loads(body) if body.startswith('{') else None])+'\n')
if args[:2]==['get','nodes']:
    print(json.dumps({'items':[{'metadata':{'name':'k1'},'status':{'nodeInfo':{'kubeletVersion':'v1.36.5+k3s1','operatingSystem':'linux','architecture':'amd64','kernelVersion':'6.12.57'},'runtimeHandlers':[{'name':'','features':{'userNamespaces':True}}]}}]}))
elif args[:2]==['get','pods'] or args[:2]==['get','networkpolicies']: print('{"items":[]}')
elif args[0]=='get' and args[1].startswith('nodes,servicecidrs'):
    print(json.dumps({'items':[{'kind':'Node','metadata':{'name':'k1'},'spec':{'podCIDRs':['10.42.0.0/24']},'status':{'addresses':[{'type':'InternalIP','address':'192.168.7.10'}]}},{'kind':'ServiceCIDR','spec':{'cidrs':['10.43.0.0/16']}},{'kind':'Service','metadata':{'name':'kubernetes'},'spec':{'clusterIPs':['10.43.0.1'],'ports':[{'port':443}]}}]}))
elif 'longhorn-default-setting' in args and 'get' in args: there('longhorn',{'data':{'default-setting.yaml':'default-replica-count: "3"'}})
elif args[:2]==['get','csidriver']: there('csidriver',{'metadata':{'name':args[2]}})
elif args[:2]==['get','nodes.longhorn.io']: print(json.dumps({'items':[{'metadata':{'name':'k1'},'status':{}}]}))
elif args[:2]==['get','storageclass']:
    if args[2] in classes and (root/'refuse').exists() and (root/'refuse').read_text()==args[2]: sys.exit('Error from server (Forbidden): storageclasses is forbidden')
    if args[2]=='-o': print(json.dumps({'items':list(classes.values())}))
    elif args[2] in classes: print(json.dumps(classes[args[2]]))
    elif '--ignore-not-found' not in args: missing('storageclass '+args[2])
elif args[:2]==['delete','storageclass']:
    del classes[args[2]]; (root/'classes.json').write_text(json.dumps(classes))
elif args[:2]==['get','pvc']:
    if '--ignore-not-found' not in args: missing('pvc')
elif args[:2]==['create','--dry-run=client']:
    pod=lambda name: {'template':{'spec':{'initContainers':[{'name':'init','image':'old'}],'containers':[{'name':name,'image':'old'}]}}}
    for kind,name,spec in [('Namespace','adm-system',{}),('PersistentVolumeClaim','adm-lifecycle-state',{'accessModes':['ReadWriteOnce']}),('PersistentVolumeClaim','adm-repository-bases',{'accessModes':['ReadWriteMany']}),('Deployment','adm-lifecycle',pod('lifecycle')),('Deployment','adm-failover',pod('failover')),('DaemonSet','adm-node-cache',pod('node-cache')),('Deployment','adm-agy-gateway',pod('agy-gateway'))]:
        print(json.dumps({'kind':kind,'metadata':{'name':name},'spec':spec}))
elif args[:2]==['apply','-f']:
    for item in json.loads(body).get('items',[]):
        if item['kind']=='StorageClass': classes[item['metadata']['name']]=item
    (root/'classes.json').write_text(json.dumps(classes))
elif 'rollout' in args: sys.exit('the fixture stops here')
"#;

fn class(name: &str, provisioner: &str) -> Value {
    json!({"metadata":{"name":name},"provisioner":provisioner,"reclaimPolicy":"Retain","volumeBindingMode":"Immediate","parameters":{"of":name}})
}

/// A cluster with node-local and movable storage, and no Longhorn.
fn cluster() -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    let kubectl = root.path().join("kubectl");
    support::write_python_kubectl(&kubectl, KUBECTL);
    fs::set_permissions(&kubectl, fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(root.path().join("kubeconfig"), "fixture").unwrap();
    fs::write(root.path().join("longhorn"), "no").unwrap();
    fs::write(root.path().join("csidriver"), "no").unwrap();
    set_classes(root.path(), &[]);
    root
}

fn set_classes(root: &Path, more: &[Value]) {
    let classes: serde_json::Map<String, Value> = [
        class("local-path", "rancher.io/local-path"),
        class("cloud", "ebs.csi.aws.com"),
        class("by-hand", "kubernetes.io/no-provisioner"),
    ]
    .iter()
    .chain(more)
    .map(|class| {
        (
            class["metadata"]["name"].as_str().unwrap().to_owned(),
            class.clone(),
        )
    })
    .collect();
    fs::write(
        root.join("classes.json"),
        Value::Object(classes).to_string(),
    )
    .unwrap();
}

fn classes(root: &Path) -> Value {
    serde_json::from_slice(&fs::read(root.join("classes.json")).unwrap()).unwrap()
}

/// Every call that changes the cluster, with what it sends.
fn writes(root: &Path) -> Vec<(Vec<String>, Value)> {
    fs::read_to_string(root.join("writes"))
        .unwrap_or_default()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn applied<'a>(writes: &'a [(Vec<String>, Value)], name: &str) -> &'a Value {
    writes
        .iter()
        .flat_map(|(_, body)| body["items"].as_array().into_iter().flatten())
        .find(|item| item["metadata"]["name"] == name)
        .unwrap_or_else(|| panic!("{name} is applied"))
}

fn setup(root: &Path, options: &[&str], terminal: Option<&str>) -> Output {
    let _ = fs::remove_file(root.join("writes"));
    let mut adm = adm_command();
    adm.arg("--state-dir")
        .arg(root.join("state"))
        .arg("--kubectl")
        .arg(root.join("kubectl"))
        .arg("--kubeconfig")
        .arg(root.join("kubeconfig"))
        .arg("setup")
        .args(options);
    let mut command = if terminal.is_some() {
        // script gives adm a terminal and types what it is given.
        let line = std::iter::once(adm.get_program())
            .chain(adm.get_args())
            .map(|part| format!("'{}'", part.to_str().unwrap()))
            .collect::<Vec<_>>()
            .join(" ");
        let mut script = std::process::Command::new("script");
        script.args(["--quiet", "--return", "--command", &line, "/dev/null"]);
        script
    } else {
        adm
    };
    let mut child = command
        .env("HOME", root)
        .env("XDG_CONFIG_HOME", root.join("config"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // The images, the StorageClass and whether to install.
    let input = format!("\n\n\n\n{}", terminal.unwrap_or_default());
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

fn said(output: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    )
}

const FLAGS: [&str; 5] = [
    "--without-longhorn",
    "--work-storage-class",
    "cloud",
    "--scratch-storage-class",
    "local-path",
];

#[test]
fn without_longhorn_setup_copies_the_classes_it_is_given() {
    let root = cluster();
    let root = root.path();
    let text = said(&setup(root, &FLAGS, None));
    assert!(text.contains("the fixture stops here"), "{text}");
    assert!(text.contains("ADM runs without Longhorn"), "{text}");
    assert!(
        text.contains("Nothing limits a scratch disk on local-path"),
        "{text}"
    );
    let changes = writes(root);
    assert_eq!(
        *applied(&changes, "adm-replicated"),
        json!({
            "apiVersion":"storage.k8s.io/v1","kind":"StorageClass",
            "metadata":{"name":"adm-replicated","labels":{"app.kubernetes.io/managed-by":"adm"},"annotations":{"adm.dev/copied-from":"cloud"}},
            "provisioner":"ebs.csi.aws.com","parameters":{"of":"cloud"},
            "reclaimPolicy":"Delete","volumeBindingMode":"WaitForFirstConsumer",
        })
    );
    assert_eq!(
        applied(&changes, "adm-scratch")["provisioner"],
        "rancher.io/local-path"
    );
    let bases = &applied(&changes, "adm-repository-bases")["spec"];
    assert_eq!(bases["accessModes"], json!(["ReadWriteOnce"]));
    assert_eq!(bases["storageClassName"], "adm-replicated");
    assert!(
        !format!("{changes:?}").contains("longhorn"),
        "nothing of Longhorn is touched: {changes:?}"
    );

    // Again, without options: the choice is kept, and a changed source copied.
    let mut all = classes(root);
    all["cloud"]["parameters"] = json!({"type":"gp3"});
    fs::write(root.join("classes.json"), all.to_string()).unwrap();
    let text = said(&setup(root, &[], None));
    assert!(text.contains("the fixture stops here"), "{text}");
    let now = classes(root);
    assert_eq!(now["adm-replicated"]["parameters"]["type"], "gp3");
    assert_eq!(
        now["adm-scratch"]["metadata"]["annotations"]["adm.dev/copied-from"],
        "local-path"
    );
}

/// The access mode of a claim can never change, so a wrong one stays for good.
#[test]
fn a_new_bases_claim_follows_the_choice_even_when_the_class_cannot_be_read_back() {
    let root = cluster();
    let root = root.path();
    fs::write(root.join("refuse"), "adm-scratch").unwrap();
    let text = said(&setup(root, &FLAGS, None));
    assert!(text.contains("the fixture stops here"), "{text}");
    assert_eq!(
        applied(&writes(root), "adm-repository-bases")["spec"]["accessModes"],
        json!(["ReadWriteOnce"])
    );
}

#[test]
fn without_longhorn_setup_never_guesses_and_changes_nothing_until_it_knows() {
    let root = cluster();
    let root = root.path();
    let with = |replaced: usize, name: &'static str| {
        let mut flags = FLAGS.to_vec();
        flags[replaced] = name;
        flags
    };
    for (options, reason) in [
        (
            vec![],
            "adm setup --without-longhorn --work-storage-class NAME",
        ),
        (FLAGS[..1].to_vec(), "name the storage to use"),
        (FLAGS[..3].to_vec(), "name the storage to use"),
        (
            with(2, "nowhere"),
            "the cluster has no StorageClass nowhere",
        ),
        (with(4, "by-hand"), "makes no volumes by itself"),
        (with(2, "adm-replicated"), "ADM's own copy"),
        (with(2, "local-path"), "--allow-node-local-storage"),
    ] {
        let output = setup(root, &options, None);
        let text = said(&output);
        assert!(!output.status.success(), "{options:?}: {text}");
        assert!(text.contains(reason), "{options:?}: {text}");
        assert!(text.contains("othing was changed"), "{options:?}: {text}");
        assert!(writes(root).is_empty(), "{options:?}: {:?}", writes(root));
    }
    let mut accepted = with(2, "local-path");
    accepted.push("--allow-node-local-storage");
    let text = said(&setup(root, &accepted, None));
    assert!(text.contains("the fixture stops here"), "{text}");
    assert_eq!(
        classes(root)["adm-replicated"]["metadata"]["annotations"]["adm.dev/node-local"],
        "accepted"
    );
    // Accepted once: a later setup doesn't need the option.
    let text = said(&setup(root, &[], None));
    assert!(text.contains("the fixture stops here"), "{text}");
}

#[test]
fn longhorn_counts_as_absent_only_when_the_cluster_says_so_twice() {
    let root = cluster();
    let root = root.path();
    for (settings, driver, reason) in [
        ("refused", "no", "couldn't check: Longhorn: "),
        ("no", "refused", "couldn't check: Longhorn: "),
        ("no", "yes", "but has Longhorn's CSI driver"),
        ("yes", "yes", "this cluster has Longhorn, and ADM uses it"),
    ] {
        fs::write(root.join("longhorn"), settings).unwrap();
        fs::write(root.join("csidriver"), driver).unwrap();
        let text = said(&setup(root, &FLAGS, None));
        assert!(text.contains(reason), "{settings}, {driver}: {text}");
        assert!(writes(root).is_empty(), "{settings}, {driver}");
    }
    // An installation on Longhorn is never moved off it.
    fs::write(root.join("longhorn"), "no").unwrap();
    fs::write(root.join("csidriver"), "no").unwrap();
    set_classes(root, &[class("adm-scratch", "driver.longhorn.io")]);
    let text = said(&setup(root, &FLAGS, None));
    assert!(text.contains("this installation uses it"), "{text}");
    assert!(writes(root).is_empty());
}

#[test]
fn in_a_terminal_setup_says_what_is_lost_and_asks() {
    let root = cluster();
    let root = root.path();
    let text = said(&setup(root, &[], Some("\n")));
    assert!(
        text.contains("Nothing may limit a scratch disk")
            && text.contains("a workspace can't leave its node")
            && text.contains("Install without Longhorn? (yes/no) [no]")
            && text.contains("nothing was changed"),
        "{text}"
    );
    assert!(writes(root).is_empty());
    // Work has no default, scratch offers the same class.
    let text = said(&setup(root, &[], Some("yes\n\n")));
    assert!(text.contains("no StorageClass given"), "{text}");
    let text = said(&setup(root, &[], Some("yes\nlocal-path\n\nno\n")));
    assert!(text.contains("local-path is node-local"), "{text}");
    assert!(writes(root).is_empty());
    let text = said(&setup(root, &[], Some("yes\nlocal-path\n\nyes\n")));
    assert!(text.contains("the fixture stops here"), "{text}");
    for name in ["adm-replicated", "adm-scratch"] {
        assert_eq!(
            classes(root)[name]["metadata"]["annotations"]["adm.dev/copied-from"],
            "local-path"
        );
    }
}

/// The same changes as before ADM-295, recorded with the release before it.
#[test]
fn with_longhorn_setup_changes_what_it_always_has() {
    let root = cluster();
    let root = root.path();
    fs::write(root.join("longhorn"), "yes").unwrap();
    fs::write(root.join("csidriver"), "yes").unwrap();
    let text = said(&setup(root, &[], None));
    assert!(text.contains("the fixture stops here"), "{text}");
    let first: String = writes(root)
        .iter()
        .map(|(args, body)| format!("{} {body}\n", args.join(" ")))
        .collect();
    let recorded = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/setup-longhorn-writes.txt");
    if std::env::var_os("ADM_RECORD").is_some() {
        fs::write(&recorded, &first).unwrap();
    }
    assert_eq!(first, fs::read_to_string(&recorded).unwrap());

    // Longhorn added to an installation without it: setup replaces the copies.
    set_classes(
        root,
        &[
            class("adm-replicated", "ebs.csi.aws.com"),
            class("adm-scratch", "rancher.io/local-path"),
        ],
    );
    let text = said(&setup(root, &[], None));
    assert!(text.contains("the fixture stops here"), "{text}");
    for name in ["adm-replicated", "adm-scratch"] {
        assert_eq!(classes(root)[name]["provisioner"], "driver.longhorn.io");
    }
}
