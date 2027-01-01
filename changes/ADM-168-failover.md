change
When a node dies, `adm-failover` now talks to Kubernetes directly instead of starting kubectl for each step. A step that gets no answer is given up after 10 seconds and tried again.
It also deletes exactly the Pod or volume attachment it saw on the dead node, never a new one that has taken the same name since.
