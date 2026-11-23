async function callReply(env, path, init) {
  if (env.WX_REPLY && typeof env.WX_REPLY.fetch === "function") {
    return env.WX_REPLY.fetch(new Request(`https://wx-reply${path}`, init));
  }
  const base = (env.WX_REPLY_URL || "").replace(/\/+$/, "");
  if (!base) throw new Error("WX_REPLY_URL not configured");
  return fetch(`${base}${path}`, init);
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
