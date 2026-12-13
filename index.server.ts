import type { PluginServerContext } from "@getpaseo/plugin/server";

import { createProvider } from "./server/provider.ts";
import { createUsageSource } from "./server/usage.ts";

/** One JSON line per event: ids, counts and lengths only, never prompts, outputs or env values. */
function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ plugin: "paseo-deepseek", event, ...fields }));
}

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createProvider({ log }));
  server.registerUsageSource(createUsageSource());
  return () => {};
}
