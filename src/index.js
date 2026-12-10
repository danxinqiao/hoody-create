import { verifyRequestSignature } from "./auth.js";
import { loadConfig } from "./config.js";
import { CONFIG_FALLBACKS, tick, resumeMachine } from "./instabox.js";
import { runAccCycle } from "./scheduler-core.js";

export default {
  async fetch(request, env) {
    const cfg = await loadConfig(env, CONFIG_FALLBACKS);
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "POST" && pathname === "/instabox/tick") {
      const signed = await verifyRequestSignature(request, cfg);
      if (!signed) return json({ error: "unauthorized" }, 401);
      const result = await tick(cfg);
      return json(result, result.ok ? 200 : 502);
    }

    if (request.method === "POST" && pathname === "/instabox/acc") {
      const signed = await verifyRequestSignature(request, cfg);
      if (!signed) return json({ error: "unauthorized" }, 401);
      const id = env.TICK_SCHEDULER.idFromName("singleton");
      const stub = env.TICK_SCHEDULER.get(id);
      return stub.fetch(request.clone());
    }

    if (request.method === "POST" && pathname === "/instabox/resume") {
      const signed = await verifyRequestSignature(request, cfg);
      if (!signed) return json({ error: "unauthorized" }, 401);
      const result = await resumeMachine(cfg);
      return json(result, result.ok ? 200 : 502);
    }

    return json({
      ok: true,
      worker: "hoody-create",
      endpoints: ["POST /instabox/tick", "POST /instabox/resume", "POST /instabox/acc"],
    });
  },
};

// Durable Object class must be a static export of the Worker entry so Wrangler
// can discover it. The runtime-only base class is wrapped behind a lazy
// fallback so Node unit tests can still import this module.
let Base = Object;
try {
  ({ DurableObject: Base } = await import("cloudflare:workers"));
} catch (error) {
  console.error("[worker] cloudflare:workers unavailable:", error.message);
}

export class TickScheduler extends Base {
  constructor(ctx, env) {
    super(ctx, env);
    this.storage = ctx.storage;
    this.env = env;
  }

  async fetch(request) {
    const result = await runAccCycle({ env: this.env, storage: this.storage });
    return json({ ok: true, ...result });
  }

  async alarm() {
    await runAccCycle({ env: this.env, storage: this.storage });
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
