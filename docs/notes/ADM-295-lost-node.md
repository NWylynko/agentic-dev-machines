# A workspace waits for the node that holds its files (2026-12-25, ADM-295)

Last of the parts of ADM-295.

- **Before:** `adm-failover` put such an agent back in line. It got a slot that a live node had, and blocked it, since it could only start on the dead node.
- **Left alone, not restarted.** Force deleting its Pod would gain nothing, because the new one can only go to the same node. If that node was only cut off, both would work on the same files for a moment.
- **Except when it was stopped or destroyed:** those wait for the Pods to go, and only `adm-failover` can remove them from a dead node.
- **One slot more for each waiting agent.** The dead node's slots are gone, but the agent still holds one, so without this a live node would run one agent fewer.
- **In doubt it moves**, as with Longhorn. An agent moved by mistake waits in line, gets a slot and then waits for its node.
- **Not done:** putting a create that was under way back in line. It waits for the node, and fails if that takes too long.
