# DeepSeek (dsh SDK)

Adds a **DeepSeek** provider to Paseo that runs [DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh) (`dsh`) through its SDK protocol rather than ACP.

## How it works

Each Paseo agent gets its own `dsh --profile sdk` process, started on the first message. The plugin turns dsh's session events into the Paseo timeline: messages, reasoning, tool calls (shell, read, write, edit, search, fetch, MCP), to-do lists and compaction.

Compared with an ACP connection:

- **Messages while the agent works.** A message sent during a turn is queued by dsh and runs as the next turn. Paseo shows it as delivered.
- **Sub-agents do not block the parent.** The parent's turn ends while its sub-agents keep running, so it can answer you. Each dsh sub-agent shows up as a child agent with its own timeline, linked to the tool call that started it.
- **History.** Reopening an agent replays its stored dsh session, including sub-agents, into the timeline.
- **Interrupt.** dsh's SDK has no cancel, so an interrupt stops the process (and any sub-agents still running). The next message resumes the same session.

## Setup

Install DeepSeek Harness and sign it in (`dsh` must be on the daemon's `PATH`, or set the provider's `command`). The models listed are the ones your dsh installation reports. Requires Paseo 0.21.1 or later, on Linux or macOS.

## Modes, instructions and tools

- **Modes** map to dsh's permission presets: Ask (`workspace-write`), Read only, and Full access (`danger-full-access`, no approvals). dsh's approval requests and questions appear as Paseo permission prompts. A provider-level `DSH_PERMISSION_MODE` in its `env` sets the default mode.
- **System instructions** from Paseo and other plugins are appended to dsh's persona. If dsh's configuration cannot be read, the session does not start rather than running without them.
- **MCP servers** attached by Paseo or plugins are passed to dsh over stdio or streamable HTTP. Header and environment values travel as process variables, never written to disk. dsh has no SSE transport, so SSE servers are skipped.
- **Agent messaging.** dsh's own `wait_agent`, `send_message` and `list_agents` tools are switched off by default, because an agent waiting on `wait_agent` holds its turn open and cannot take your messages. Turn on **dsh agent messaging** in an agent's composer controls to keep them.
- Model, reasoning effort and mode changes apply when the agent is next idle (dsh reads them at start).

## Usage

The plugin adds a DeepSeek entry to Paseo's usage view:

- **Balance:** the API balance of the key dsh uses, read from `https://api.deepseek.com/user/balance`.
- **Today:** input and output tokens, the share of input served from cache, and the number of model requests since local midnight, counted from dsh's session logs. This covers every dsh session in the same dsh home, including sub-agents and dsh used outside Paseo. DeepSeek has no usage API, so this is a token count, not a cost.

## Data and limits

The plugin talks to the local `dsh` process and, for the balance, to the DeepSeek API. It reads the API key the way dsh does (the `DEEPSEEK_API_KEY` variable, dsh's credential store, then `$DSH_HOME/.env`) and sends it only as the authorization of the balance request. It reads dsh's session logs under `DSH_HOME` (default `~/.dsh`) to replay history, and writes a temporary startup patch (mode 0600) that it removes when the process ends. dsh itself sends your conversation to the DeepSeek API it is configured for. Logs carry ids, counts and lengths only.

Not yet supported: dsh slash commands, and steering a running turn (messages queue for the next turn instead).
