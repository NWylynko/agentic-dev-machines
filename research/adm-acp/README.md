# `adm acp`: each t3code thread is an ADM agent (spike, ADM-204, 2026-12-25)

**It works, with no change to t3code or ADM.** `adm-acp.mjs` is an ACP agent on stdio that only runs `adm`. t3code runs it as a "Local ACP command", and a new thread there starts a Claude agent of its own.

Tried with the released t3code 0.1.17 in a browser, against a **stand-in** for ADM: the real runner, `adm-claude` and Claude Code 2.1.354 per agent, but a fake model, no Kubernetes and no lifecycle. **Nothing here has run against a cluster.** So these are read from ADM's source, not tried: the real create, Kueue, `adm exec` through kubectl (and if the `tail` in the Pod ends with it), and how long each `adm` call takes.

## What happens in t3code

| In t3code                                                                                                         | In ADM                                                                                                                       | Tried |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----- |
| New thread, first message                                                                                         | `adm create --harness claude --repo <the folder's origin>`; the agent's name, `queued` and `provisioning` show in the thread | yes   |
| Two threads at once                                                                                               | two agents                                                                                                                   | yes   |
| Next message                                                                                                      | `adm prompt --wait`                                                                                                          | yes   |
| Claude's text and tool calls                                                                                      | Claude's transcript, followed with `adm exec … tail -F`                                                                      | yes   |
| Claude asks a question                                                                                            | a form in the thread; the answer goes back with `adm abort` and a prompt                                                     | yes   |
| Stop                                                                                                              | `adm abort`; `adm destroy` for an agent that this turn is still creating, never for one that was there before                | yes   |
| t3code restarts                                                                                                   | the agent works on; the thread reconnects                                                                                    | yes   |
| Idle for 2 minutes, then a new message                                                                            | t3code ended the bridge's process; the thread reconnects to the same agent                                                   | yes   |
| Import an agent that ADM already runs (**Settings → Providers → ADM → Native sessions → List sessions → Import**) | none is created; the thread's messages go to that agent                                                                      | yes   |
| Folder with no GitHub origin                                                                                      | refused, no agent                                                                                                            | yes   |
| Delete the thread                                                                                                 | **nothing: the agent stays** until `adm destroy`                                                                             | yes   |

## What it taught us

- **Never create on `session/new`.** t3code opens a session it never prompts to look at a provider, and one in an empty folder to write titles and commit messages. The prototype creates on the first prompt, and only in a folder with a GitHub origin.
- **A thread can't clean up after itself.** t3code sends the same `session/close` for a deleted thread and for one that was idle for 2 minutes.
- **These agents skip the queue.** Only an agent with a ticket or a manager bot takes a slot (`takes_a_slot` in `src/agent_queue.rs`), so threads would run on top of the nine slots.
- **`adm history` isn't enough to stream from.** For Claude it has no tool calls, and one entry per turn whose text is replaced while `seq` stays, so `--after` misses the later text. `ADM_ACP_STREAM=history` shows how that looks. Following the transcript works, but relies on Claude's file format outside the one place that reads it (`claude-transcript.ts`).
- **ADM can't answer Claude's question.** Closing it and prompting with the answer works, but Claude sees an interruption first.
- **Nothing waits for the create's own turn.** `adm prompt --wait` starts a turn, so the prototype polls `adm status` and `adm history` for the first one, and after `--wait`'s limit of an hour.
- **A restart of t3code prompts the agents.** It sends "Continue where you left off" to each thread that was working. The agent never stopped, so it gets this as an extra message.
- **t3code's own tools don't reach the Pod.** Its first prompt of a session has 6.7k characters about them, which the prototype removes.
- **Its side panels show the host's folder.** Changes stays at +0 −0, and the terminal and checkpoints are the host's too. Reverting a checkpoint would not touch the agent's files.
- **An imported agent comes without its past.** The bridge can resume a session but not replay one, so the thread starts empty. Replaying needs ACP's `session/load`.
- **Work that starts elsewhere doesn't show.** A prompt from Remote Control, the terminal or a bot is not in the thread.
- **A cold conversation is refused**, with ADM's text as the thread's error (`CLAUDE_CODE_CACHE_COLD`, read from the source). There is no choice between continuing and clearing yet.
- **The credential is the operator's token.** `adm` has no smaller one for a client, so t3code's host, and every other agent that t3code runs there, could do all that `adm` can.

## If it is built

1. `adm acp` in the CLI, with this behaviour.
2. A runner route that streams a Claude agent's turn: text, tool calls, questions and the turn's end. It replaces the transcript, the polling and the missing wait.
3. A route that answers Claude's question.
4. A credential that can only create, prompt, read, stop and destroy its own agents. Needed before t3code is hosted in the cluster; on a computer that has `adm` already, nothing changes.
5. A decision: do threads take slots, and what ends their agents?

## Run it

```
npm ci
node scripts/pinned-claude.mjs node research/adm-acp/stand-in/cluster.mjs 7499
```

`ADM_STAND_IN_QUEUE_MS=6000` before it keeps each new agent `queued` for 6 s. The fake model echoes, and `image/claude-tui-fake-api.mjs` says which words make it call a tool (`TOOL:ls`), ask (`ASK`) or wait (`HOLD`).

In t3code (`npx t3 serve`), **Settings → Providers → Add provider → Show more → Local ACP command**: this folder's `adm-acp.mjs`, with `ADM_ACP_ADM` set to this folder's `stand-in/adm` in its environment. Without `ADM_ACP_ADM` it runs the real `adm`, and **each thread is then a real agent**. The project's folder needs a GitHub origin.
