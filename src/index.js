import { verifyRequestSignature } from "./auth.js";
import { loadConfig } from "./config.js";
import { CONFIG_FALLBACKS, tick, resumeMachine } from "./instabox.js";

export default {
  async fetch(request, env) {
    const cfg = await loadConfig(env, CONFIG_FALLBACKS);
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "POST" && pathname === "/instabox/tick") {
      const signed = await verifyRequestSignature(request, cfg);
      if (!signed) {
        return json({ error: "unauthorized" }, 401);
      }
      const result = await tick(cfg);
      return json(result, result.ok ? 200 : 502);
    }

    if (request.method === "POST" && pathname === "/instabox/resume") {
      const signed = await verifyRequestSignature(request, cfg);
      if (!signed) {
        return json({ error: "unauthorized" }, 401);
      }
      const result = await resumeMachine(cfg);
      return json(result, result.ok ? 200 : 502);
    }

    return json({
      ok: true,
      worker: "hoody-create",
      endpoints: ["POST /instabox/tick", "POST /instabox/resume"],
    });
  },
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
