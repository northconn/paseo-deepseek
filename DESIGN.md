# Design

A Paseo provider plugin for DeepSeek Harness (`dsh`) that talks to dsh over its SDK protocol
(`dsh --profile sdk`, JSON-RPC 2.0 over stdio) instead of ACP.

## Why the SDK protocol and not ACP

Measured with dsh 0.2.2-rc.5 (see "Evidence" below).

| Need | ACP (`dsh --profile acp`) | SDK (`dsh --profile sdk`) |
|---|---|---|
| Messages while the agent works | One prompt in flight per session; the prompt stays in flight while sub-agents run, so Paseo queues every message until all descendants finish | `session/prompt` enqueues at any time and returns a receipt at once; input is taken at the next turn boundary |
| Sub-agents | Not reported | `subagent.started` / `subagent.finished`, and every child event through `session.event` |
| Activity | ACP updates; dsh-specific detail omitted | `session.event` (every committed session-log event), `session.status` (`running`/`idle`) |
| MCP servers | Per-session request field; one failing server rejects the whole session | Configuration rows; a failing server is skipped and logged (`failOnStartupError: false`) |
| Approvals and questions | ACP permission requests | `approval/request` and `user-question/ask`, answered by the host |
| Cancel | `session/cancel` | None: a turn is abandoned by ending the process, then the session is resumed |
| Stability | Open standard | Pre-release; no version negotiation, no compatibility promise |

The SDK trade-offs are accepted: interrupt is implemented as "stop the process, resume the session",
and the plugin checks the SDK server identity at `initialize` and fails with an explicit error when
it does not recognise it.

## Shape

- One provider, id `deepseek`. It never shares an id with another DeepSeek Harness plugin, so both
  can be installed side by side.
- One dsh SDK process per Paseo root session. `initialize` fixes the working directory, provider
  route and model for the process, and the startup patches (system prompt, MCP servers) are
  per-process.
- dsh sub-agents are Paseo child sessions (`session.opened` with `parentSessionId` and
  `restoration: "parent"`), so they appear in Paseo's own sub-agent UI.
- Committed dsh events are mapped to Paseo timeline items. dsh commits whole assistant messages per
  step; there is no token streaming to forward.
- History replay reads the dsh session log (`session.v4.jsonl.zstd`, zstd via Node's `zlib`) and
  maps it through the same mapper.

## Startup patches

Every process starts as `dsh --profile sdk --patch <file>`; the file is written mode 0600 in a
private temporary directory and removed when the process ends. It holds:

1. The `system-prompt` row with Paseo's system prompt appended to `personaSuffix` (DSH replaces a
   row's whole config map, so the patch starts from the row as `--dump-config` reports it).
   Text that looks like a DSH template (`{{ … }}`) is neutralised so it reaches the model verbatim.
2. One `@deepseek-ai/dsh-mcp-client` row per Paseo MCP server. Header values are never written to
   the file: the row reads them with `!!js process.env.<NAME>` from variables set only on that
   process.
3. Optionally, `tool-subagent-control` disabled (default on): `wait_agent`, `send_message` and
   `list_agents` only reach dsh's own sub-agents and confuse agents that work in a Paseo team.

## Modes

Paseo modes map to DSH permission presets, applied through `DSH_PERMISSION_MODE` at process start:
`read-only`, `workspace-write` (approvals through Paseo) and `danger-full-access`. Changing the mode
of a running session restarts its process while it is idle and resumes the same dsh session.

## Interrupt

dsh's SDK has no cancel. Interrupting stops the process (and its in-process sub-agents), marks the
turn canceled, and resumes the session in a new process for the next prompt.

## Evidence

Probe of `dsh --profile sdk` (0.2.2-rc.5, scratch sessions, since deleted):

- A message sent 9 s into a 25 s tool call was acknowledged at once and answered as the next turn,
  right after the first one ended.
- While a sub-agent ran a 45 s command, a message to the parent was delivered and answered within
  one second; the sub-agent kept running and its completion started a later parent turn.
- `subagent.started` / `subagent.finished` carried the parent and child session ids.
