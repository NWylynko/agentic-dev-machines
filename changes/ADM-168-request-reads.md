fix
When Kubernetes doesn't answer for a moment, a workspace that asks the lifecycle for something now always waits and tries again. Two of these requests took it for a refusal before, which could stop a workspace that had just moved to another node.
`adm list` and the checks of who is calling no longer start a kubectl each time.
