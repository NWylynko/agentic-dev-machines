feature
`adm template set NAME` saves a set of create options (harness, image, size, model, effort, MCP connectors), and `adm create --template NAME` uses it; an option you give still wins. Bots and the external MCP can use templates too.
A template can hide single MCP tools from the agent, Pi or Claude Code: `--hide-tool CONNECTOR:TOOL`.
