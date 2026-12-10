import { loadConfig } from "./config.js";
import { CONFIG_FALLBACKS, requestAccUrl, tick } from "./instabox.js";

const MIN_DELAY_MS = 60 * 1000;
const MAX_DELAY_MS = 120 * 1000;

/** Pick a fresh delay in [60s, 120s] on every schedule. */
export function nextDelayMs(random = Math.random) {
  return MIN_DELAY_MS + Math.floor(random() * (MAX_DELAY_MS - MIN_DELAY_MS + 1));
}

async function allowAcc(env) {
  try {
    return (await env.TEST_FLAGS?.getBooleanValue("INSTABOX_ALLOW_ACC", false)) ?? false;
  } catch (err) {
    console.error("[acc] flag read failed:", err);
    return false;
  }
}

/**
 * Core scheduling behavior, independent of the Cloudflare runtime so it can be
 * unit-tested with a fake storage. The storage only needs getAlarm / setAlarm /
 * deleteAlarm methods.
 */
export async function runAccCycle({ env, storage, onTick = tick, random = Math.random }) {
  await requestAccUrl(env);

  const cfg = await loadConfig(env, CONFIG_FALLBACKS);
  try {
    await onTick(cfg);
  } catch (err) {
    console.error("[scheduler] tick failed:", err);
  }

  await storage.deleteAlarm();
  const allowed = await allowAcc(env);
  if (!allowed) {
    console.log("不需要发送instabox的请求");
    return { scheduled: false, delayMs: null };
  }

  const delayMs = nextDelayMs(random);
  await storage.setAlarm(Date.now() + delayMs);
  return { scheduled: true, delayMs };
}
