#!/usr/bin/env python3
# The cluster as both the lifecycle and the external MCP's in-Pod `adm` see it
# (TASK-238). State lives in files beside this script. Port-forwards are real
# TCP relays: service/adm-lifecycle to the real lifecycle under test, a
# workspace Pod's runner port to the test's runner stub, so the in-Pod CLI
# reaches both exactly as it does through the API server.
import contextlib, fcntl, json, os, pathlib, socket, subprocess, sys, threading, time
root = pathlib.Path(__file__).parent
args = [arg for arg in sys.argv[1:] if not arg.startswith('--request-timeout=')]
state_path = root / 'cluster.json'

@contextlib.contextmanager
def locked():
    with (root / 'fixture.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield

def put(path, text):
    scratch = path.with_name(path.name + '.' + str(os.getpid()) + '.tmp')
    scratch.write_text(text)
    os.replace(scratch, path)

def load_state():
    return json.loads(state_path.read_text()) if state_path.exists() else {}

with locked():
    with (root / 'kubectl-invocations').open('a') as log: log.write(json.dumps(args) + '\n')

def relay(source, target):
    try:
        while True:
            data = source.recv(65536)
            if not data: break
            target.sendall(data)
    except OSError:
        pass
    finally:
        with contextlib.suppress(OSError): target.shutdown(socket.SHUT_WR)

def port_forward(target_port, remote_port):
    server = socket.socket()
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(('127.0.0.1', 0))
    server.listen(64)
    print('Forwarding from 127.0.0.1:%d -> %s' % (server.getsockname()[1], remote_port), flush=True)
    while True:
        client, _ = server.accept()
        upstream = socket.create_connection(('127.0.0.1', target_port))
        for a, b in ((client, upstream), (upstream, client)):
            threading.Thread(target=relay, args=(a, b), daemon=True).start()

def url_port(name):
    return int((root / name).read_text().strip().rsplit(':', 1)[1].rstrip('/'))

if args[:2] == ['get', 'lease']:
    with locked():
        lease = root / 'lease.json'
        if not lease.exists():
            print('Error from server (NotFound): leases not found', file=sys.stderr); sys.exit(1)
        print(lease.read_text())
elif args[:2] == ['create', '-f']:
    lease = json.load(sys.stdin); lease['metadata']['resourceVersion'] = '1'
    with locked(): put(root / 'lease.json', json.dumps(lease))
    print(json.dumps(lease))
elif args[:2] == ['replace', '-f']:
    lease = json.load(sys.stdin)
    with locked():
        current = json.loads((root / 'lease.json').read_text())
        if lease['metadata'].get('resourceVersion') != current['metadata']['resourceVersion']:
            print('Error from server (Conflict): resourceVersion conflict', file=sys.stderr); sys.exit(1)
        lease['metadata']['resourceVersion'] = str(int(current['metadata']['resourceVersion']) + 1)
        put(root / 'lease.json', json.dumps(lease))
    print(json.dumps(lease))
# The in-Pod CLI's lifecycle connection: the Secret it reads the operator token
# from, and the command-scoped port-forward to the lifecycle Service.
elif args[:5] == ['-n', 'adm-system', 'get', 'secret', 'adm-lifecycle-token']:
    print((root / 'lifecycle-token').read_text().strip())
elif args[:4] == ['-n', 'adm-system', 'port-forward', 'service/adm-lifecycle']:
    port_forward(url_port('lifecycle-url'), '7433')
elif args[:2] == ['port-forward', '-n']:
    port_forward(url_port('runner-url'), '7432')
# No Kueue in this cluster (ADM-184): coding agents start straight away.
elif args[:2] == ['get', 'clusterqueues.kueue.x-k8s.io']:
    print('error: the server doesn\'t have a resource type "clusterqueues"',file=sys.stderr); sys.exit(1)
elif args[:2] == ['get', 'storageclass']:
    if '--ignore-not-found' not in args:
        print(json.dumps({'provisioner': 'driver.longhorn.io', 'metadata': {'name': args[2]}}))
elif args[:2] == ['get', 'cohorts.kueue.x-k8s.io']:
    print('error: the server doesn\'t have a resource type "cohorts"', file=sys.stderr); sys.exit(1)
elif args[:2] == ['get', 'nodes.longhorn.io']:
    print(json.dumps({'items': [{'metadata': {'name': 'node-' + str(i)}, 'status': {'diskStatus': {'d': {'storageMaximum': 100 * 2**30, 'storageAvailable': 80 * 2**30}}}} for i in range(3)]}))
elif args[:2] in (['get', 'volumes.longhorn.io'], ['get', 'replicas.longhorn.io']):
    print(json.dumps({'items': []}))
# The shared repository bases volume the lifecycle mounts (TASK-113).
elif args[:3] == ['get', 'pvc', 'adm-repository-bases']:
    print(json.dumps({'metadata': {'name': 'adm-repository-bases'}, 'spec': {'volumeName': 'pvc-bases'}, 'status': {'phase': 'Bound'}}))
elif args[:3] == ['get', 'pv', 'pvc-bases']:
    print(json.dumps({'metadata': {'name': 'pvc-bases'}, 'spec': {'csi': {'driver': 'driver.longhorn.io', 'volumeHandle': 'pvc-bases'}}}))
elif args[:2] == ['delete', 'pv']:
    print('deleted')
# The cluster's own addresses, which workspaces are kept from (ADM-161).
elif args[:2] == ['get', 'nodes,servicecidrs.networking.k8s.io,endpointslices.discovery.k8s.io,services']:
    print('{"kind":"List","items":[{"kind":"Node","metadata":{"name":"test-node"},"spec":{"podCIDRs":["10.42.0.0/24"]},"status":{"addresses":[{"type":"InternalIP","address":"192.168.7.10"},{"type":"Hostname","address":"test-node"}]}},{"kind":"ServiceCIDR","metadata":{"name":"kubernetes"},"spec":{"cidrs":["10.43.0.0/16"]}},{"kind":"EndpointSlice","metadata":{"name":"kubernetes","namespace":"default","labels":{"kubernetes.io/service-name":"kubernetes"}},"endpoints":[{"addresses":["192.168.7.10"]}],"ports":[{"name":"https","port":6443,"protocol":"TCP"}]},{"kind":"Service","metadata":{"name":"kubernetes","namespace":"default"},"spec":{"clusterIPs":["10.43.0.1"],"ports":[{"name":"https","port":443,"targetPort":6443}]}}]}')
elif args[0] == 'get' and '--watch' in args and args[1] in ('nodes', 'endpointslices.discovery.k8s.io'):
    while os.getppid() != 1: time.sleep(.05)
elif args[:2] == ['get', 'nodes']:
    # The size check at create (TASK-310): one node, roomy enough for every test.
    print(json.dumps({'kind': 'NodeList', 'items': [{'metadata': {'name': 'node-a'}, 'spec': {}, 'status': {'conditions': [{'type': 'Ready', 'status': 'True'}], 'allocatable': {'cpu': '64', 'memory': '256Gi'}}}]}))
elif args[:2] == ['get', 'pods']:
    with locked(): state = load_state()
    selected = args[args.index('-n') + 1] if '-n' in args else None
    items = []
    for namespace, resource in state.items():
        if selected and namespace != selected: continue
        labels = resource['metadata'].get('labels', {})
        container = 'bot' if labels.get('adm.dev/role') == 'bot' else 'dev'
        items.append({'kind': 'Pod', 'metadata': {'name': 'workspace-pod', 'namespace': namespace, 'uid': '8b7dcaa0-fb7b-4e43-a668-23a2ae131a0a', 'labels': {'app.kubernetes.io/managed-by': 'adm', 'adm.dev/workspace-id': labels.get('adm.dev/workspace-id')}}, 'spec': {'nodeName': 'node-a', 'serviceAccountName': 'adm-runtime', 'containers': [{'name': container}]}, 'status': {'phase': 'Running', 'podIP': '127.0.0.1', 'conditions': [{'type': 'Ready', 'status': 'True'}], 'containerStatuses': [{'name': container, 'ready': True, 'state': {'running': {}}}]}})
    print(json.dumps({'kind': 'PodList', 'items': items}))
elif args[:2] == ['get', 'pod']:
    namespace = args[args.index('-n') + 1]
    with locked(): state = load_state()
    workspace_id = state[namespace]['metadata']['labels']['adm.dev/workspace-id']
    print(json.dumps({'metadata': {'name': args[2], 'namespace': namespace, 'uid': '8b7dcaa0-fb7b-4e43-a668-23a2ae131a0a', 'labels': {'app.kubernetes.io/managed-by': 'adm', 'adm.dev/workspace-id': workspace_id}}, 'spec': {'serviceAccountName': 'adm-runtime'}, 'status': {'phase': 'Running', 'conditions': [{'type': 'Ready', 'status': 'True'}]}}))
elif args[:2] == ['get', 'namespace']:
    with locked(): state = load_state()
    if args[2] not in state:
        print('Error from server (NotFound): namespaces not found', file=sys.stderr); sys.exit(1)
    print(json.dumps(state[args[2]]))
elif args[0] == 'apply':
    doc = json.load(sys.stdin)
    with locked():
        state = load_state()
        for item in doc.get('items', []):
            if item['kind'] == 'Namespace': state[item['metadata']['name']] = item
        put(state_path, json.dumps(state))
    print('applied')
elif args[0] == 'wait':
    print('condition met')
elif args[:2] == ['delete', 'namespace']:
    with locked():
        state = load_state(); state.pop(args[2], None); put(state_path, json.dumps(state))
    print('deleted')
elif args[0] == 'exec':
    command = args[args.index('--') + 1:]
    if command == ['cat', '/var/run/secrets/kubernetes.io/serviceaccount/token']:
        print('fixture-pod-token'); sys.exit(0)
    # The lifecycle starting a Claude Code agent: nothing runs Claude here.
    if command[:2] == ['adm-claude', 'start']:
        sys.stdin.read(); sys.exit(0)
    # Any other command runs here, standing in for the workspace container,
    # whose browser script is the fixture's (TASK-245).
    browser = str(pathlib.Path(__file__).resolve().parent / 'fake-browser.mjs')
    command = [arg.replace('/opt/adm/browser.mjs', browser) for arg in command]
    sys.exit(subprocess.run(command).returncode)
else:
    print('unexpected kubectl arguments: ' + repr(args), file=sys.stderr); sys.exit(2)
