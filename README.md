# paseo-deepseek

A Paseo provider plugin for [DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh) (`dsh`) over its SDK protocol. Provider id `deepseek`. See [OVERVIEW.md](OVERVIEW.md) for what it does and [DESIGN.md](DESIGN.md) for why it is built this way.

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
