# paseo-deepseek

A Paseo provider plugin for [DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh) (`dsh`) over its SDK protocol. Provider id `deepseek`. See [OVERVIEW.md](OVERVIEW.md) for what it does and [DESIGN.md](DESIGN.md) for why it is built this way.

## Install

### Requirements

- Paseo **0.21.1** or later, on Linux or macOS, with plugins enabled on the daemon (Settings → Plugins → Enable plugins).
- DeepSeek Harness (`dsh`) on the **daemon machine**, reachable on the daemon's `PATH`. Tested with **0.2.2-rc.5**; dsh needs Node.js 24.9 or later.
- A DeepSeek API key configured in dsh.

### 1. Install and sign in to dsh

```bash
npm install -g --ignore-scripts @deepseek-ai/dsh@0.2.2-rc.5
dsh --version
```

Add your DeepSeek key in dsh itself: run `dsh web` and use **Settings → Models**. dsh stores it in `$DSH_HOME/.credentials.yaml` (`DSH_HOME` defaults to `~/.dsh`). A `DEEPSEEK_API_KEY` variable in the daemon's environment or in `$DSH_HOME/.env` also works. The plugin never asks for the key and never stores it.

### 2. Install the plugin

```bash
paseo plugin install https://github.com/northconn/paseo-deepseek.git --ref main
```

Paseo clones the repository and runs `npm ci --omit=dev --ignore-scripts` to install its one runtime dependency (`yaml`). Plugins are trusted, unsandboxed code: read the source before you install it.

### 3. Check it

```bash
paseo plugin ls                  # paseo-deepseek: running
paseo provider ls                # deepseek, "DeepSeek (dsh SDK)": available
paseo provider models deepseek   # the models your dsh reports
```

Then create an agent and pick **DeepSeek (dsh SDK)**, a model and a mode. The **Usage** view gains a DeepSeek entry with your balance and today's token use.

### Update and remove

```bash
paseo plugin update paseo-deepseek
paseo plugin remove paseo-deepseek
```

Updating or reloading the plugin closes its open sessions. Each agent resumes its dsh session on its next message, and messages that were waiting are sent again.

## Configure

Provider settings live in the daemon's `config.json` under `agents.providers.deepseek`. Run `paseo reload` after editing it.

- **Default mode.** Agents start in **Ask** (`workspace-write`). To start them in another mode, set `DSH_PERMISSION_MODE` to `read-only`, `workspace-write` or `danger-full-access`:

  ```json
  { "agents": { "providers": { "deepseek": { "env": { "DSH_PERMISSION_MODE": "workspace-write" } } } } }
  ```

- **Another dsh executable.** Give only the executable (and any arguments that come before the profile). The plugin adds `--profile sdk` itself, so do not include `--profile`:

  ```json
  { "agents": { "providers": { "deepseek": { "command": ["/opt/dsh/bin/dsh"] } } } }
  ```

- **Another dsh home.** Set `DSH_HOME` in the provider's `env`. History, the balance and today's use are read from that home.
- **dsh's agent-messaging tools.** Off by default. Turn on **dsh agent messaging** in an agent's composer controls to keep `wait_agent`, `send_message` and `list_agents` (provider option `dshAgentMessaging`). It applies when the agent is next idle.

## Behaviour to know

- **Messages during a turn** are queued by dsh and run as soon as the current turn ends. dsh's SDK cannot add input to a turn that is already running, so a long turn delays them. Paseo shows them as delivered right away.
- **Stop** ends the dsh process, including any sub-agents still running. Messages that were waiting run next.
- **Model, reasoning effort and mode changes** apply when the agent is next idle.
- **Sub-agents** appear as child agents with their own timelines; the parent stays free while they run.

## Layout

| File | Role |
| --- | --- |
| `index.server.ts` | Registers the provider |
| `server/provider.ts` | The provider connection: sessions, prompts, interrupts, permissions, sub-agents, configuration |
| `server/runtime.ts` | One `dsh --profile sdk` process and its startup patch |
| `server/jsonrpc.ts` | NDJSON JSON-RPC over the process's stdio |
| `server/patch.ts` | The startup patch: system instructions, MCP servers, agent messaging |
| `server/timeline.ts` | dsh session events to Paseo timeline events |
| `server/history.ts` | Reading stored dsh session logs |
| `server/catalog.ts` | Models and reasoning efforts, read from dsh's ACP profile |
| `server/usage.ts` | The usage entry: API balance and today's token use |

## Develop

```bash
npm install
npm run check   # typecheck and unit tests (a fake dsh; no network)
node test/live/e2e.ts /path/to/scratch-dir   # against a real, signed-in dsh; uses the DeepSeek API
```

The live check drives the provider the way Paseo does and reports: the catalogue, system instructions, a message sent mid-turn, a sub-agent as a child session while the parent answers, interrupt and resume, and history replay. It deletes the dsh sessions it creates.

Install for development with `paseo plugin install /absolute/path/to/paseo-deepseek`, then `paseo plugin reload paseo-deepseek` after each change. Reloading a provider plugin closes that provider's open sessions.

## Licence

MIT. Parts (the startup patch, the balance request and the icon) are adapted from the deepseek-harness plugin in [geoqiao/paseo-stuff](https://github.com/geoqiao/paseo-stuff); see [LICENSE](LICENSE).
