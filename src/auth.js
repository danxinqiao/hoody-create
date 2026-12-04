const PUSH_TITLE = "instabox机器状态";

async function callReply(env, path, init) {
  if (env.WX_REPLY && typeof env.WX_REPLY.fetch === "function") {
    return env.WX_REPLY.fetch(new Request(`https://wx-reply${path}`, init));
  }
  const base = (env.WX_REPLY_URL || "").replace(/\/+$/, "");
  if (!base) throw new Error("WX_REPLY_URL not configured");
  return fetch(`${base}${path}`, init);
}

function callBinding(env, path, init) {
  if (!env.WX_REPLY || typeof env.WX_REPLY.fetch !== "function") {
    throw new Error("WX_REPLY service binding not configured");
  }
  return env.WX_REPLY.fetch(new Request(`https://wx-reply${path}`, init));
}

/**
 * 只接受 wx-reply 签名：把请求携带的毫秒时间戳和签名交给 /verify 校验。
 * 优先走内部 service binding，未绑定时回退到公开 URL。
 */
export async function verifyRequestSignature(request, env) {
  const timestamp = request.headers.get("X-Sign-Timestamp");
  const signature = request.headers.get("X-Signature");
  if (!timestamp || !signature) return false;

  try {
    const response = await callReply(env, "/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Cron-Token": env.CRON_SECRET || "",
      },
      body: JSON.stringify({ timestamp, signature }),
    });
    if (!response.ok) return false;
    const data = await response.json();
    return data.valid === true;
  } catch (error) {
    console.error(`[auth] verify failed: ${error.message}`);
    return false;
  }
}

/**
 * 通过内部 WX_REPLY service binding 申请一次性签名。
 * 失败时返回空对象，调用方应放弃本次推送。
 */
export async function signHeaders(env) {
  if (!env.CRON_SECRET) {
    console.error("[auth] sign skipped: missing CRON_SECRET");
    return {};
  }

  try {
    const response = await callBinding(env, "/sign", {
      method: "POST",
      headers: { "X-Cron-Token": env.CRON_SECRET },
    });
    if (!response.ok) {
      console.error(`[auth] /sign -> ${response.status}`);
      return {};
    }
    const data = await response.json();
    if (!data.timestamp || !data.signature) {
      console.error("[auth] /sign returned incomplete data");
      return {};
    }
    return {
      "X-Sign-Timestamp": data.timestamp,
      "X-Signature": data.signature,
    };
  } catch (error) {
    console.error(`[auth] sign failed: ${error.message}`);
    return {};
  }
}

/**
 * 通过内部 WX_REPLY service binding 推送状态消息。
 * 签名失败、推送失败都只记录日志，不向调用方抛出。
 */
export async function pushWx(env, content) {
  const signed = await signHeaders(env);
  if (!signed["X-Sign-Timestamp"] || !signed["X-Signature"]) return false;

  try {
    const response = await callBinding(env, "/wx-push", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...signed,
      },
      body: JSON.stringify({ title: PUSH_TITLE, content }),
    });
    const text = await response.text();
    if (!response.ok) {
      console.error(`[auth] /wx-push -> ${response.status}: ${text.slice(0, 300)}`);
      return false;
    }
    console.log(`[auth] /wx-push ok: ${text.slice(0, 200)}`);
    return true;
  } catch (error) {
    console.error(`[auth] push failed: ${error.message}`);
    return false;
  }
}
