import { verifyRequestSignature } from "./auth.js";
import { loadConfig } from "./config.js";

const API_BASE = "https://api.hoody.com/api/v1";
const MAX_ATTEMPTS = 3;
const RETRYABLE_STATUS = new Set([429, 503]);
const DEFAULT_IMAGE = "debian/13";
const DEFAULT_LIMIT = 3;

const CONFIG_FALLBACKS = {
  HOODY_PROJECT_ID: "",
  HOODY_TOKEN: "",
  HOODY_MAX_COMPUTERS: String(DEFAULT_LIMIT),
  HOODY_IMAGE: DEFAULT_IMAGE,
  HOODY_SERVER_ID: "",
  CRON_SECRET: "",
  WX_REPLY_URL: "https://wx.gyegt614.top",
};

export default {
  async scheduled(controller, env, ctx) {
    const cfg = await loadConfig(env, CONFIG_FALLBACKS);
    ctx.waitUntil(ensureComputers(cfg));
  },

  async fetch(request, env) {
    const cfg = await loadConfig(env, CONFIG_FALLBACKS);
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/run") {
      const signed = await verifyRequestSignature(request, cfg);
      const legacy = Boolean(cfg.CRON_SECRET) && request.headers.get("X-Cron-Token") === cfg.CRON_SECRET;
      if (!signed && !legacy) {
        return json({ error: "unauthorized" }, 401);
      }
      return json(await ensureComputers(cfg));
    }

    return json({ ok: true, worker: "hoody-create", scheduledBy: "worker-cron" });
  },
};

async function ensureComputers(env) {
  const projectId = env.HOODY_PROJECT_ID;
  const token = env.HOODY_TOKEN;

  if (!projectId || !token) {
    console.error("[hoody] 缺少 HOODY_PROJECT_ID 或 HOODY_TOKEN，跳过本次执行");
    return { error: "missing-config", created: 0 };
  }

  const limit = Number.parseInt(env.HOODY_MAX_COMPUTERS ?? "", 10) || DEFAULT_LIMIT;

  let existing;
  try {
    existing = await listComputers(token);
  } catch (err) {
    console.error(`[hoody] 查询现有 computer 失败，跳过本次执行：${err.message}`);
    return { error: "list-failed", message: err.message, created: 0 };
  }

  const current = existing.length;
  console.log(`[hoody] 现有 ${current} 台，目标 ${limit} 台`);

  if (current >= limit) {
    console.log("[hoody] 已达到目标数量，无需创建");
    return { current, limit, created: 0 };
  }

  let serverId;
  try {
    serverId = env.HOODY_SERVER_ID || (await resolveServerId(token));
  } catch (err) {
    console.error(`[hoody] 找不到可用服务器，跳过本次执行：${err.message}`);
    return { current, limit, error: "server-unavailable", message: err.message, created: 0 };
  }

  const need = limit - current;
  let created = 0;

  for (let i = 0; i < need; i++) {
    const ok = await createOne(projectId, serverId, token, env);
    if (!ok) {
      console.warn(`[hoody] 第 ${i + 1}/${need} 台创建失败，本次停止`);
      break;
    }
    created++;
  }

  console.log(`[hoody] 本次共创建 ${created} 台，当前应为 ${current + created} 台`);
  return { current, limit, serverId, created };
}

async function listComputers(token) {
  const res = await fetch(`${API_BASE}/computers?page=1&limit=100`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    throw new Error(`status=${res.status} body=${body}`);
  }

  const payload = await res.json();
  const computers = payload?.data?.computers ?? payload?.computers ?? [];
  return computers.filter((c) => c && c.status !== "deleted");
}

async function resolveServerId(token) {
  const res = await fetch(`${API_BASE}/rentals`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    throw new Error(`status=${res.status} body=${body}`);
  }

  const payload = await res.json();
  const rentals = Array.isArray(payload?.data) ? payload.data : [];
  const active = rentals.find((r) => r && r.status === "active" && r.server_id);
  if (!active) {
    throw new Error("没有 active 的 rental，请先在 Hoody 领取免费服务器");
  }
  return active.server_id;
}

async function createOne(projectId, serverId, token, env) {
  const url = `${API_BASE}/projects/${encodeURIComponent(projectId)}/computers`;
  const payload = {
    server_id: serverId,
    computer_image: env.HOODY_IMAGE || DEFAULT_IMAGE,
  };
  const idempotencyKey = crypto.randomUUID();

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(payload),
      });

      if (res.ok) {
        const body = await res.json().catch(() => ({}));
        const computer = body?.data ?? body;
        console.log(`[hoody] 创建成功 id=${computer?.id ?? "unknown"} attempt=${attempt}`);
        return true;
      }

      const body = (await res.text()).slice(0, 500);

      if (RETRYABLE_STATUS.has(res.status) && attempt < MAX_ATTEMPTS) {
        const retryAfterHeader = res.headers.get("Retry-After");
        const retryAfter = retryAfterHeader == null ? Number.NaN : Number(retryAfterHeader);
        const delayMs =
          Number.isFinite(retryAfter) && retryAfter >= 0
            ? Math.min(retryAfter, 60) * 1000
            : 2 ** attempt * 1000;
        console.warn(
          `[hoody] attempt ${attempt}/${MAX_ATTEMPTS} 无可用资源 status=${res.status}，${delayMs}ms 后重试`
        );
        await sleep(delayMs);
        continue;
      }

      console.error(`[hoody] 创建失败 status=${res.status} body=${body}`);
      return false;
    } catch (err) {
      console.error(`[hoody] 请求异常 attempt ${attempt}/${MAX_ATTEMPTS}: ${err.message}`);
      if (attempt < MAX_ATTEMPTS) {
        await sleep(2 ** attempt * 1000);
      }
    }
  }

  console.error("[hoody] 达到最大重试次数，放弃这一台");
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
