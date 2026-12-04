import { pushWx } from "./auth.js";

const API_BASE = "https://api.instabox.sh"; // Instabox fixed API host, keep hard-coded.
const SNAPSHOT_ENABLED = true; // This worker always takes snapshots.
const SNAPSHOT_MAX = 5; // Instabox snapshot quota used by this worker.
const SNAPSHOT_PREFIX = "ka-"; // Only manage snapshots created by this worker.
const SNAP_AHEAD_MS = 60 * 60 * 1000; // Start trying 60 minutes before max run.
const SNAP_MIN_ELAPSED_MS = 60 * 60 * 1000; // Never snapshot in the first 60 minutes.
const TIME_ZONE = "Asia/Shanghai"; // Snapshot names use Beijing time.
const STATE_PREFIX = "instabox:state:";

export const CONFIG_FALLBACKS = {
  INSTABOX_API_KEY: "",
  INSTABOX_MACHINE_ID: "",
  CRON_SECRET: "",
  WX_REPLY_URL: "",
};

function cfg(env) {
  return {
    key: String(env.INSTABOX_API_KEY || "").trim(),
    machine: String(env.INSTABOX_MACHINE_ID || "").trim(),
    kv: env.xinqiao || null,
  };
}

async function api(c, path, opts = {}) {
  const { method = "GET", body, idem, confirm } = opts;
  const headers = { "X-API-Key": c.key };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (idem) headers["Idempotency-Key"] = idem;
  if (confirm) headers["X-Confirm-Delete"] = confirm;

  let res;
  try {
    res = await fetch(API_BASE + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    return { ok: false, status: 0, json: null, text: `fetch failed: ${error.message}` };
  }

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}

  return { ok: res.ok, status: res.status, json, text };
}

function zonedParts(at = Date.now()) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(at);
    const get = (type) => parts.find((p) => p.type === type)?.value ?? "";
    return {
      ymd: `${get("year")}${get("month")}${get("day")}`,
      hour: Number(get("hour")) % 24,
      minute: Number(get("minute")),
    };
  } catch {
    return null;
  }
}

function snapshotName(machineId, at = Date.now()) {
  const p = zonedParts(at);
  if (!p) return null;
  const hh = String(p.hour).padStart(2, "0");
  const mm = String(p.minute).padStart(2, "0");
  const suffix = String(machineId).replace(/^m_/, "").slice(-6);
  return `${SNAPSHOT_PREFIX}${p.ymd}-${hh}${mm}-${suffix}`;
}

// Asia/Shanghai has no DST, so the name's local time can be converted with +08:00.
function nameTimeMs(name) {
  const match = /^ka-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})-/.exec(String(name || ""));
  if (!match) return null;
  const [, year, month, day, hour, minute] = match;
  return Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour) - 8,
    Number(minute),
  );
}

function shortTime(iso) {
  if (!iso) return "未知";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "未知";
  try {
    const parts = new Intl.DateTimeFormat("sv-SE", {
      timeZone: TIME_ZONE,
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date);
    const get = (type) => parts.find((p) => p.type === type)?.value ?? "";
    const month = get("month");
    const day = get("day");
    const hour = get("hour");
    const minute = get("minute");
    if (!month || !day || !hour || !minute) return "未知";
    return `${month}-${day} ${hour}:${minute}`;
  } catch {
    return "未知";
  }
}

function snapshotTimeMs(snapshot) {
  const created = Date.parse(snapshot?.createdAt || snapshot?.created_at || "");
  if (Number.isFinite(created)) return created;
  return nameTimeMs(snapshot?.name);
}

function compareSnapshots(a, b) {
  const at = snapshotTimeMs(a);
  const bt = snapshotTimeMs(b);
  if (at !== null && bt !== null && at !== bt) return at - bt;
  return String(a?.name || "").localeCompare(String(b?.name || ""));
}

function hasSnapshotForRun(snapshots, runStartMs) {
  return snapshots.some((snapshot) => {
    const at = snapshotTimeMs(snapshot);
    return at !== null && at >= runStartMs;
  });
}

function deleteSnapshot(c, snapshot) {
  return api(c, `/v1/snapshots/${encodeURIComponent(snapshot.id)}`, {
    method: "DELETE",
    idem: `instabox-del-${snapshot.id}-${crypto.randomUUID()}`,
    confirm: snapshot.id,
  });
}

function createSnapshot(c, machineId, name) {
  return api(c, `/v1/machines/${encodeURIComponent(machineId)}/snapshots`, {
    method: "POST",
    body: { name },
    idem: `instabox-snap-${machineId}-${crypto.randomUUID()}`,
  });
}

async function listKaSnapshots(c) {
  const listed = await api(c, "/v1/snapshots");
  if (!listed.ok) throw new Error(`list snapshots ${listed.status}`);
  const all = Array.isArray(listed.json?.snapshots) ? listed.json.snapshots : [];
  return all
    .filter((snapshot) => snapshot && String(snapshot.name || "").startsWith(SNAPSHOT_PREFIX))
    .sort(compareSnapshots);
}

async function ensureSnapshot(c, machineId, runStartMs, now) {
  let snapshots;
  try {
    snapshots = await listKaSnapshots(c);
  } catch (error) {
    return { ok: false, error: error.message };
  }

  if (hasSnapshotForRun(snapshots, runStartMs)) {
    return { ok: true, skipped: "already-snapshotted" };
  }

  while (snapshots.length >= SNAPSHOT_MAX) {
    const oldest = snapshots[0];
    const deleted = await deleteSnapshot(c, oldest);
    if (!deleted.ok && deleted.status !== 404) {
      return {
        ok: false,
        error: `delete oldest ${oldest.name || oldest.id} status=${deleted.status}`,
      };
    }
    console.log(
      `[instabox] deleted oldest snapshot ${oldest.name || oldest.id} (count before ${snapshots.length})`,
    );
    snapshots = snapshots.slice(1);
  }

  const name = snapshotName(machineId, now);
  if (!name) return { ok: false, error: `bad timezone ${TIME_ZONE}` };

  let created = await createSnapshot(c, machineId, name);
  if (created.ok) return { ok: true, name, status: created.status };

  if (created.status === 409 && /taken|exists|duplicate/i.test(created.text || "")) {
    return { ok: true, name, status: created.status, note: "exists" };
  }

  if (
    created.status === 429 ||
    (created.status === 409 && /quota|limit|storage|pool|maximum|full/i.test(created.text || ""))
  ) {
    let again;
    try {
      again = await listKaSnapshots(c);
    } catch (error) {
      return { ok: false, error: `list snapshots retry ${error.message}` };
    }
    if (again.length > 0) {
      const oldest = again[0];
      const deleted = await deleteSnapshot(c, oldest);
      if (!deleted.ok && deleted.status !== 404) {
        return {
          ok: false,
          error: `delete oldest retry ${oldest.name || oldest.id} status=${deleted.status}`,
        };
      }
      console.log(`[instabox] deleted oldest snapshot ${oldest.name || oldest.id} before retry`);
    }

    created = await createSnapshot(c, machineId, name);
    if (created.ok) return { ok: true, name, status: created.status, note: "quota retry" };
    if (created.status === 409 && /taken|exists|duplicate/i.test(created.text || "")) {
      return { ok: true, name, status: created.status, note: "exists" };
    }
  }

  return {
    ok: false,
    error: `create snapshot ${created.status} ${String(created.text || "").slice(0, 160)}`,
  };
}

function runtimeInfo(machine, now = Date.now()) {
  const running = machine.state === "running";
  const start = Date.parse(machine.runStartedAt);
  const max = Number(machine.maxRunMinutes);
  const maxMs = Number.isFinite(max) ? max * 60000 : NaN;
  const elapsedMs = Number.isFinite(start) ? now - start : null;
  const remainingMs =
    running && elapsedMs !== null && Number.isFinite(maxMs) ? maxMs - elapsedMs : null;
  const cooldownMs = machine.cooldownUntil ? Date.parse(machine.cooldownUntil) : null;

  return {
    state: machine.state ?? null,
    runStartedAt: machine.runStartedAt ?? null,
    maxRunMinutes: Number.isFinite(max) ? max : null,
    elapsedMinutes: elapsedMs === null ? null : Math.floor(elapsedMs / 60000),
    untilMaxRunMinutes: remainingMs === null ? null : Math.max(0, Math.floor(remainingMs / 60000)),
    cooldownUntil: machine.cooldownUntil ?? null,
    cooldownRemainingMinutes:
      cooldownMs && cooldownMs > now ? Math.ceil((cooldownMs - now) / 60000) : 0,
    cooldownReason: machine.cooldownReason ?? null,
    autoSuspendedAt: machine.autoSuspendedAt ?? null,
    autoSuspendAfterSeconds: machine.autoSuspendAfterSeconds ?? null,
  };
}

function event(type, c, machine, runtime, now, extra = {}) {
  return {
    type,
    machineId: machine.id || c.machine,
    machineName: machine.name ?? null,
    at: new Date(now).toISOString(),
    state: machine.state ?? null,
    runStartedAt: machine.runStartedAt ?? null,
    cooldownUntil: machine.cooldownUntil ?? null,
    cooldownReason: machine.cooldownReason ?? null,
    maxRunMinutes: runtime.maxRunMinutes,
    ...extra,
  };
}

function notificationContent(notification) {
  if (notification.type === "instabox.forced_suspend") {
    return `运行中 → 强制挂起（原因：达到上限，冷却至 ${shortTime(notification.cooldownUntil)}）`;
  }
  return `强制挂起 → 运行中（本次开始：${shortTime(notification.runStartedAt)}）`;
}

async function notify(env, notification) {
  const content = notificationContent(notification);
  const sent = await pushWx(env, content);
  if (!sent) console.error(`[instabox] push failed: ${notification.type}`);
}

async function readState(c) {
  try {
    const raw = await c.kv.get(STATE_PREFIX + c.machine);
    return raw ? JSON.parse(raw) : null;
  } catch (error) {
    throw new Error(`read state failed: ${error.message}`);
  }
}

async function writeState(c, state) {
  try {
    await c.kv.put(STATE_PREFIX + c.machine, JSON.stringify(state));
  } catch (error) {
    throw new Error(`write state failed: ${error.message}`);
  }
}

export async function tick(env) {
  const c = cfg(env);
  if (!c.key) return { ok: false, error: "missing INSTABOX_API_KEY" };
  if (!c.machine) return { ok: false, error: "missing INSTABOX_MACHINE_ID" };
  if (!c.kv) return { ok: false, error: "missing xinqiao KV binding" };

  const now = Date.now();
  const fetched = await api(c, `/v1/machines/${encodeURIComponent(c.machine)}`);
  if (!fetched.ok) {
    return {
      ok: false,
      error: `get machine ${fetched.status} ${String(fetched.text || "").slice(0, 160)}`,
    };
  }

  const machine = fetched.json || {};
  const machineId = machine.id || c.machine;
  const runtime = runtimeInfo(machine, now);

  let previous;
  try {
    previous = await readState(c);
  } catch (error) {
    return { ok: false, error: error.message, runtime };
  }

  const firstObservation = previous === null;
  const cooldown = machine.cooldownUntil || null;
  let lastCooldownUntil = previous?.lastCooldownUntil ?? null;
  let pendingResume = previous?.pendingResume === true;
  const notifications = [];

  if (firstObservation) {
    lastCooldownUntil = cooldown;
    pendingResume = false;
  } else {
    if (cooldown !== null && cooldown !== lastCooldownUntil) {
      notifications.push(event("instabox.forced_suspend", c, machine, runtime, now));
      pendingResume = true;
    }
    if (pendingResume && machine.state === "running") {
      notifications.push(
        event("instabox.resumed", c, machine, runtime, now, {
          previousCooldownUntil: lastCooldownUntil,
        }),
      );
      pendingResume = false;
    }
    if (cooldown !== null) lastCooldownUntil = cooldown;
  }

  let snapshot = null;
  if (SNAPSHOT_ENABLED && machine.state === "running") {
    const runStart = Date.parse(machine.runStartedAt);
    const maxRunMinutes = Number(machine.maxRunMinutes);
    if (Number.isFinite(runStart) && Number.isFinite(maxRunMinutes) && maxRunMinutes > 0) {
      const limitMs = maxRunMinutes * 60000;
      const elapsed = now - runStart;
      const threshold = Math.max(SNAP_MIN_ELAPSED_MS, limitMs - SNAP_AHEAD_MS);
      if (elapsed >= threshold) {
        snapshot = await ensureSnapshot(c, machineId, runStart, now);
        if (!snapshot.ok) console.error(`[instabox] snapshot failed: ${snapshot.error}`);
      }
    } else {
      console.warn("[instabox] skip snapshot: invalid runStartedAt or maxRunMinutes");
    }
  }

  const stateChanged =
    firstObservation ||
    lastCooldownUntil !== (previous?.lastCooldownUntil ?? null) ||
    pendingResume !== (previous?.pendingResume === true);

  if (stateChanged) {
    try {
      await writeState(c, { lastCooldownUntil, pendingResume });
    } catch (error) {
      return { ok: false, error: error.message, runtime, transitions: notifications.map((n) => n.type) };
    }
  }

  for (const notification of notifications) {
    try {
      await notify(env, notification);
    } catch (error) {
      console.error(`[instabox] notify failed: ${error.message}`);
    }
  }

  return {
    ok: true,
    state: runtime.state,
    cooldownUntil: runtime.cooldownUntil,
    cooldownRemainingMinutes: runtime.cooldownRemainingMinutes,
    untilMaxRunMinutes: runtime.untilMaxRunMinutes,
    snapshotted: snapshot?.ok ? snapshot.name || null : null,
    snapshotSkipped: snapshot?.ok ? snapshot.skipped || null : null,
    snapshotError: snapshot && !snapshot.ok ? snapshot.error : null,
    transitions: notifications.map((n) => n.type),
    runtime,
  };
}
