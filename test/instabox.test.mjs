import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import worker from "../src/index.js";
import { tick, resumeMachine } from "../src/instabox.js";
import { nextDelayMs, runAccCycle } from "../src/scheduler-core.js";

const originalFetch = globalThis.fetch;
const originalConsole = {
  log: console.log,
  warn: console.warn,
  error: console.error,
};

beforeEach(() => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.assign(console, originalConsole);
});

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createKv() {
  const store = new Map();
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, value);
    },
  };
}

function env(kv) {
  return {
    INSTABOX_API_KEY: "ibk_test",
    INSTABOX_MACHINE_ID: "m_1",
    xinqiao: kv,
  };
}

function machine(overrides = {}) {
  return {
    id: "m_1",
    name: "box-1",
    state: "running",
    runStartedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    maxRunMinutes: 480,
    cooldownUntil: null,
    cooldownReason: null,
    ...overrides,
  };
}

function snapshot(name, createdAt) {
  return { id: `snap-${name}`, name, createdAt };
}

function installFetch(handler) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const call = {
      url: String(input),
      method: init.method ?? "GET",
      body: init.body,
      headers: init.headers ?? {},
    };
    calls.push(call);
    return handler(call, calls);
  };
  return calls;
}

function wxReplyMock({ signStatus = 200, pushStatus = 200, verifyStatus = 200, valid = true } = {}) {
  const calls = [];
  return {
    calls,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const entry = { path, method: request.method, headers: request.headers, body: null };
      if (path === "/wx-push") entry.body = await request.json().catch(() => null);
      calls.push(entry);

      if (path === "/verify") {
        if (verifyStatus !== 200) return jsonResponse({ error: "verify failed" }, verifyStatus);
        return jsonResponse({ valid });
      }
      if (path === "/sign") {
        if (signStatus !== 200) return jsonResponse({ error: "sign failed" }, signStatus);
        return jsonResponse({ timestamp: "1700000000000", signature: "sig" });
      }
      if (path === "/wx-push") {
        if (pushStatus !== 200) return jsonResponse({ error: "push failed" }, pushStatus);
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: "not found" }, 404);
    },
  };
}

function apiMock(box, overrides = {}) {
  return installFetch((call, calls) => {
    const path = new URL(call.url).pathname;

    if (call.method === "GET" && path === "/v1/machines/m_1") {
      return jsonResponse(box.machine);
    }

    if (call.method === "GET" && path === "/v1/snapshots") {
      if (overrides.onList) return overrides.onList(call, calls);
      return jsonResponse({ snapshots: box.snapshots });
    }

    if (call.method === "DELETE" && path.startsWith("/v1/snapshots/")) {
      if (overrides.onDelete) return overrides.onDelete(call, calls);
      const id = decodeURIComponent(path.split("/").pop());
      box.snapshots = box.snapshots.filter((item) => item.id !== id);
      return new Response(null, { status: 204 });
    }

    if (call.method === "POST" && path === "/v1/machines/m_1/snapshots") {
      if (overrides.onCreate) return overrides.onCreate(call, calls);
      const body = JSON.parse(call.body);
      box.snapshots.push({ id: "snap-new", name: body.name, createdAt: new Date().toISOString() });
      return jsonResponse({ id: "snap-new" }, 201);
    }

    return jsonResponse({ error: "not found" }, 404);
  });
}

async function stateOf(kv) {
  const raw = await kv.get("instabox:state:m_1");
  return raw ? JSON.parse(raw) : null;
}

const posts = (calls) => calls.filter((call) => call.method === "POST");
const deletes = (calls) => calls.filter((call) => call.method === "DELETE");

test("running far from the limit does not snapshot", async () => {
  const kv = createKv();
  const box = { machine: machine(), snapshots: [] };
  const calls = apiMock(box);

  const result = await tick(env(kv));

  assert.equal(result.ok, true);
  assert.equal(result.snapshotted, null);
  assert.equal(posts(calls).length, 0);
  assert.deepEqual(await stateOf(kv), { lastCooldownUntil: null, pendingResume: false, wakeableNotified: false });
});

test("running near the limit creates a snapshot", async () => {
  const kv = createKv();
  const box = {
    machine: machine({ runStartedAt: new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString() }),
    snapshots: [],
  };
  const calls = apiMock(box);

  const result = await tick(env(kv));

  assert.equal(result.ok, true);
  assert.equal(posts(calls).length, 1);
  assert.match(JSON.parse(posts(calls)[0].body).name, /^ka-\d{8}-\d{4}-/);
  assert.match(result.snapshotted, /^ka-\d{8}-\d{4}-/);
  assert.equal(box.snapshots.length, 1);
});

test("one existing snapshot is not deleted", async () => {
  const kv = createKv();
  const runStart = new Date(Date.now() - 7 * 60 * 60 * 1000);
  const box = {
    machine: machine({ runStartedAt: runStart.toISOString() }),
    snapshots: [snapshot("ka-20260101-0000-000001", new Date(runStart.getTime() - 86400000).toISOString())],
  };
  const calls = apiMock(box);

  await tick(env(kv));

  assert.equal(deletes(calls).length, 0);
  assert.equal(posts(calls).length, 1);
});

test("five snapshots delete the oldest first, then create", async () => {
  const kv = createKv();
  const runStart = new Date(Date.now() - 7 * 60 * 60 * 1000);
  const old = new Date(runStart.getTime() - 86400000).toISOString();
  const box = {
    machine: machine({ runStartedAt: runStart.toISOString() }),
    snapshots: [
      snapshot("ka-20260101-0000-000001", old),
      snapshot("ka-20260102-0000-000002", old),
      snapshot("ka-20260103-0000-000003", old),
      snapshot("ka-20260104-0000-000004", old),
      snapshot("ka-20260105-0000-000005", old),
    ],
  };
  const calls = apiMock(box);

  await tick(env(kv));

  assert.equal(deletes(calls).length, 1);
  assert.equal(deletes(calls)[0].url.endsWith("/snap-ka-20260101-0000-000001"), true);
  assert.equal(posts(calls).length, 1);
  assert.equal(box.snapshots.length, 5);
});

test("more than five snapshots are trimmed before creating", async () => {
  const kv = createKv();
  const runStart = new Date(Date.now() - 7 * 60 * 60 * 1000);
  const old = new Date(runStart.getTime() - 86400000).toISOString();
  const box = {
    machine: machine({ runStartedAt: runStart.toISOString() }),
    snapshots: [1, 2, 3, 4, 5, 6].map((n) =>
      snapshot(`ka-2026010${n}-0000-00000${n}`, old),
    ),
  };
  const calls = apiMock(box);

  await tick(env(kv));

  assert.equal(deletes(calls).length, 2);
  assert.equal(posts(calls).length, 1);
  assert.equal(box.snapshots.length, 5);
});

test("a snapshot already created during this run is not repeated", async () => {
  const kv = createKv();
  const runStart = new Date(Date.now() - 7 * 60 * 60 * 1000);
  const box = {
    machine: machine({ runStartedAt: runStart.toISOString() }),
    snapshots: [snapshot("ka-20261204-0900-000001", new Date().toISOString())],
  };
  const calls = apiMock(box);

  const result = await tick(env(kv));

  assert.equal(deletes(calls).length, 0);
  assert.equal(posts(calls).length, 0);
  assert.equal(result.snapshotSkipped, "already-snapshotted");
});

test("a failed oldest deletion prevents creating a sixth snapshot", async () => {
  const kv = createKv();
  const runStart = new Date(Date.now() - 7 * 60 * 60 * 1000);
  const old = new Date(runStart.getTime() - 86400000).toISOString();
  const box = {
    machine: machine({ runStartedAt: runStart.toISOString() }),
    snapshots: [1, 2, 3, 4, 5].map((n) =>
      snapshot(`ka-2026010${n}-0000-00000${n}`, old),
    ),
  };
  const calls = apiMock(box, { onDelete: () => jsonResponse({ error: "boom" }, 500) });

  const result = await tick(env(kv));

  assert.equal(posts(calls).length, 0);
  assert.match(result.snapshotError, /delete oldest/);
});

test("quota retry deletes the oldest and retries once", async () => {
  const kv = createKv();
  const runStart = new Date(Date.now() - 7 * 60 * 60 * 1000);
  const old = new Date(runStart.getTime() - 86400000).toISOString();
  const box = {
    machine: machine({ runStartedAt: runStart.toISOString() }),
    snapshots: [snapshot("ka-20260101-0000-000001", old)],
  };
  let creates = 0;
  const calls = apiMock(box, {
    onCreate: (call) => {
      creates++;
      if (creates === 1) return jsonResponse({ error: "quota" }, 429);
      const body = JSON.parse(call.body);
      box.snapshots.push({ id: "snap-new", name: body.name, createdAt: new Date().toISOString() });
      return jsonResponse({ id: "snap-new" }, 201);
    },
  });

  const result = await tick(env(kv));

  assert.equal(result.ok, true);
  assert.equal(deletes(calls).length, 1);
  assert.equal(posts(calls).length, 2);
  assert.match(result.snapshotted, /^ka-\d{8}-\d{4}-/);
});

test("running to forced suspension notifies once", async () => {
  const kv = createKv();
  const box = { machine: machine(), snapshots: [] };
  apiMock(box);

  await tick(env(kv));

  const cooldown = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  box.machine = machine({ state: "suspended", cooldownUntil: cooldown, cooldownReason: "max_run" });
  const first = await tick(env(kv));
  assert.deepEqual(first.transitions, ["instabox.forced_suspend"]);
  assert.deepEqual(await stateOf(kv), { lastCooldownUntil: cooldown, pendingResume: true, wakeableNotified: false });

  const second = await tick(env(kv));
  assert.deepEqual(second.transitions, []);
});

test("cooldown ending while still suspended does not wake or notify", async () => {
  const kv = createKv();
  const cooldown = new Date(Date.now() - 60 * 1000).toISOString();
  await kv.put(
    "instabox:state:m_1",
    JSON.stringify({ lastCooldownUntil: cooldown, pendingResume: true }),
  );
  const box = { machine: machine({ state: "suspended", cooldownUntil: null }), snapshots: [] };
  apiMock(box);

  const result = await tick(env(kv));

  // 冷却结束但机器仍暂停：应发可唤醒通知（不自动唤起），且状态标记为已通知。
  assert.deepEqual(result.transitions, ["instabox.wakeable"]);
  assert.deepEqual(await stateOf(kv), { lastCooldownUntil: cooldown, pendingResume: true, wakeableNotified: true });
});

test("external wake after a forced suspension notifies resumed", async () => {
  const kv = createKv();
  const cooldown = new Date(Date.now() - 60 * 1000).toISOString();
  await kv.put(
    "instabox:state:m_1",
    JSON.stringify({ lastCooldownUntil: cooldown, pendingResume: true }),
  );
  const box = { machine: machine({ state: "running", cooldownUntil: null }), snapshots: [] };
  apiMock(box);

  const result = await tick(env(kv));

  assert.deepEqual(result.transitions, ["instabox.resumed"]);
  assert.deepEqual(await stateOf(kv), { lastCooldownUntil: cooldown, pendingResume: false, wakeableNotified: false });
});

test("idle suspension wake does not notify", async () => {
  const kv = createKv();
  await kv.put(
    "instabox:state:m_1",
    JSON.stringify({ lastCooldownUntil: null, pendingResume: false }),
  );
  const box = { machine: machine({ state: "running" }), snapshots: [] };
  apiMock(box);

  const result = await tick(env(kv));

  assert.deepEqual(result.transitions, []);
});

test("first observation in forced cooldown only records the baseline", async () => {
  const kv = createKv();
  const cooldown = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const box = { machine: machine({ state: "suspended", cooldownUntil: cooldown }), snapshots: [] };
  apiMock(box);

  const result = await tick(env(kv));

  assert.deepEqual(result.transitions, []);
  assert.deepEqual(await stateOf(kv), { lastCooldownUntil: cooldown, pendingResume: false, wakeableNotified: false });
});

test("a short cooldown missed between ticks sends both forced and resumed", async () => {
  const kv = createKv();
  await kv.put(
    "instabox:state:m_1",
    JSON.stringify({ lastCooldownUntil: null, pendingResume: false }),
  );
  const cooldown = new Date(Date.now() - 60 * 1000).toISOString();
  const box = { machine: machine({ state: "running", cooldownUntil: cooldown }), snapshots: [] };
  apiMock(box);

  const result = await tick(env(kv));

  assert.deepEqual(result.transitions, ["instabox.forced_suspend", "instabox.resumed"]);
  assert.deepEqual(await stateOf(kv), { lastCooldownUntil: cooldown, pendingResume: false, wakeableNotified: false });
});

test("missing KV binding is reported", async () => {
  const result = await tick({
    INSTABOX_API_KEY: "ibk_test",
    INSTABOX_MACHINE_ID: "m_1",
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /xinqiao KV/);
});

test("missing API key is reported", async () => {
  const result = await tick({ INSTABOX_MACHINE_ID: "m_1", xinqiao: createKv() });

  assert.equal(result.ok, false);
  assert.match(result.error, /INSTABOX_API_KEY/);
});

test("forced suspension pushes the fixed title and content", async () => {
  const kv = createKv();
  await kv.put(
    "instabox:state:m_1",
    JSON.stringify({ lastCooldownUntil: null, pendingResume: false }),
  );
  const cooldown = "2026-12-04T04:30:00.000Z";
  const box = {
    machine: machine({ state: "suspended", cooldownUntil: cooldown, cooldownReason: "max_run" }),
    snapshots: [],
  };
  apiMock(box);
  const wx = wxReplyMock();

  const result = await tick({ ...env(kv), CRON_SECRET: "secret", WX_REPLY: wx });

  assert.deepEqual(result.transitions, ["instabox.forced_suspend"]);
  const push = wx.calls.find((call) => call.path === "/wx-push");
  assert.ok(push);
  assert.equal(push.headers.get("X-Sign-Timestamp"), "1700000000000");
  assert.equal(push.headers.get("X-Signature"), "sig");
  assert.deepEqual(push.body, {
    title: "instabox机器状态",
    content: "运行中 → 强制挂起（原因：达到上限，冷却至 12-04 12:30）",
  });
});

test("resumed pushes the fixed title and content", async () => {
  const kv = createKv();
  const cooldown = new Date(Date.now() - 60 * 1000).toISOString();
  await kv.put(
    "instabox:state:m_1",
    JSON.stringify({ lastCooldownUntil: cooldown, pendingResume: true }),
  );
  const runStartedAt = "2026-12-04T02:00:00.000Z";
  const box = {
    // maxRunMinutes=-1 关闭快照，避免本用例混入 snapshot_created 推送。
    machine: machine({ state: "running", runStartedAt, cooldownUntil: null, maxRunMinutes: -1 }),
    snapshots: [],
  };
  apiMock(box);
  const wx = wxReplyMock();

  const result = await tick({ ...env(kv), CRON_SECRET: "secret", WX_REPLY: wx });

  assert.deepEqual(result.transitions, ["instabox.resumed"]);
  const push = wx.calls.find((call) => call.path === "/wx-push");
  assert.ok(push);
  assert.deepEqual(push.body, {
    title: "instabox机器状态",
    content: "强制挂起 → 运行中（本次开始：12-04 10:00）",
  });
});

test("sign failure skips the push without failing the tick", async () => {
  const kv = createKv();
  await kv.put(
    "instabox:state:m_1",
    JSON.stringify({ lastCooldownUntil: null, pendingResume: false }),
  );
  const box = {
    machine: machine({
      state: "suspended",
      cooldownUntil: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    }),
    snapshots: [],
  };
  apiMock(box);
  const wx = wxReplyMock({ signStatus: 500 });

  const result = await tick({ ...env(kv), CRON_SECRET: "secret", WX_REPLY: wx });

  assert.equal(result.ok, true);
  assert.deepEqual(result.transitions, ["instabox.forced_suspend"]);
  assert.equal(wx.calls.some((call) => call.path === "/wx-push"), false);
});

test("push failure does not fail the tick", async () => {
  const kv = createKv();
  await kv.put(
    "instabox:state:m_1",
    JSON.stringify({ lastCooldownUntil: null, pendingResume: false }),
  );
  const box = {
    machine: machine({
      state: "suspended",
      cooldownUntil: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    }),
    snapshots: [],
  };
  apiMock(box);
  const wx = wxReplyMock({ pushStatus: 500 });

  const result = await tick({ ...env(kv), CRON_SECRET: "secret", WX_REPLY: wx });

  assert.equal(result.ok, true);
  assert.deepEqual(result.transitions, ["instabox.forced_suspend"]);
  assert.equal(wx.calls.some((call) => call.path === "/wx-push"), true);
});

test("missing WX_REPLY binding skips the push without failing the tick", async () => {
  const kv = createKv();
  await kv.put(
    "instabox:state:m_1",
    JSON.stringify({ lastCooldownUntil: null, pendingResume: false }),
  );
  const box = {
    machine: machine({
      state: "suspended",
      cooldownUntil: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    }),
    snapshots: [],
  };
  apiMock(box);

  const result = await tick({ ...env(kv), CRON_SECRET: "secret" });

  assert.equal(result.ok, true);
  assert.deepEqual(result.transitions, ["instabox.forced_suspend"]);
});

test("tick endpoint requires a wx-reply signature", async () => {
  const response = await worker.fetch(
    new Request("https://example.com/instabox/tick", { method: "POST" }),
    { xinqiao: createKv() },
  );

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "unauthorized" });
});

test("health endpoint names the tick route", async () => {
  const response = await worker.fetch(new Request("https://example.com/"), {});

  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).endpoints, ["POST /instabox/tick", "POST /instabox/resume", "POST /instabox/acc"]);
});

// ---- 新增功能：备份成功推送 / 可唤醒通知 / 唤醒接口 ----

test("snapshot creation pushes a success message", async () => {
  const kv = createKv();
  const box = {
    machine: machine({ runStartedAt: new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString() }),
    snapshots: [],
  };
  apiMock(box);
  const wx = wxReplyMock();

  const result = await tick({ ...env(kv), CRON_SECRET: "secret", WX_REPLY: wx });

  assert.deepEqual(result.transitions, ["instabox.snapshot_created"]);
  const push = wx.calls.find((call) => call.path === "/wx-push");
  assert.ok(push);
  assert.match(push.body.content, /^备份成功：ka-\d{8}-\d{4}-/);
});

test("wakeable notification is sent once when cooldown ends and never auto-resumes", async () => {
  const kv = createKv();
  const cooldown = new Date(Date.now() - 60 * 1000).toISOString();
  await kv.put(
    "instabox:state:m_1",
    JSON.stringify({ lastCooldownUntil: cooldown, pendingResume: true }),
  );
  const box = { machine: machine({ state: "suspended", cooldownUntil: null }), snapshots: [] };
  const calls = apiMock(box);
  const wx = wxReplyMock();

  const first = await tick({ ...env(kv), CRON_SECRET: "secret", WX_REPLY: wx });
  assert.deepEqual(first.transitions, ["instabox.wakeable"]);
  assert.equal(calls.some((call) => call.url.includes("/resume") || call.url.includes("/wake")), false);
  const push = wx.calls.filter((call) => call.path === "/wx-push");
  assert.equal(push.length, 1);
  assert.match(push[0].body.content, /^机器已可唤醒（冷却于 /);

  // 第二轮不应重复推送
  const second = await tick({ ...env(kv), CRON_SECRET: "secret", WX_REPLY: wx });
  assert.deepEqual(second.transitions, []);
});

test("resume route requires a wx-reply signature", async () => {
  const response = await worker.fetch(
    new Request("https://example.com/instabox/resume", { method: "POST" }),
    {},
  );
  assert.equal(response.status, 401);
});

function resumeApiMock(machineOverrides) {
  return installFetch((call) => {
    const path = new URL(call.url).pathname;
    if (call.method === "GET" && path === "/v1/machines/m_1") {
      return jsonResponse(machine({ ...machineOverrides, id: "m_1" }));
    }
    if (call.method === "POST" && path === "/v1/machines/m_1/resume") {
      return jsonResponse({ id: "op-1" }, 202);
    }
    return jsonResponse({ error: "not found" }, 404);
  });
}

test("resume route restores a suspended machine and pushes a message", async () => {
  const calls = resumeApiMock({ state: "suspended", cooldownUntil: null, maxRunMinutes: -1 });
  const wx = wxReplyMock();
  const envWithWx = { ...env(createKv()), CRON_SECRET: "secret", WX_REPLY: wx };

  const result = await resumeMachine(envWithWx);

  assert.equal(result.ok, true);
  assert.equal(result.state, "resuming");
  const post = calls.find((call) => call.method === "POST" && call.url.endsWith("/v1/machines/m_1/resume"));
  assert.ok(post);
  assert.ok(post.headers["Idempotency-Key"]);
  const push = wx.calls.find((call) => call.path === "/wx-push");
  assert.ok(push);
  assert.match(push.body.content, /^机器已唤醒：/);
});

test("resume route on a running machine skips API call but pushes a message", async () => {
  const calls = resumeApiMock({ state: "running", cooldownUntil: null, maxRunMinutes: -1 });
  const wx = wxReplyMock();
  const envWithWx = { ...env(createKv()), CRON_SECRET: "secret", WX_REPLY: wx };

  const result = await resumeMachine(envWithWx);

  assert.equal(result.ok, true);
  assert.equal(result.alreadyRunning, true);
  assert.equal(calls.some((call) => call.method === "POST"), false);
  const push = wx.calls.find((call) => call.path === "/wx-push");
  assert.ok(push);
  assert.match(push.body.content, /^机器已在运行：/);
});

test("resume route refuses during cooldown and does not push", async () => {
  const cooldown = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const calls = resumeApiMock({ state: "suspended", cooldownUntil: cooldown, maxRunMinutes: -1 });
  const wx = wxReplyMock();
  const envWithWx = { ...env(createKv()), CRON_SECRET: "secret", WX_REPLY: wx };

  const result = await resumeMachine(envWithWx);

  assert.equal(result.ok, false);
  assert.equal(result.error, "machine_cooldown");
  assert.equal(calls.some((call) => call.method === "POST"), false);
  assert.equal(wx.calls.some((call) => call.path === "/wx-push"), false);
});

test("resume route verifies signature through wx-reply binding", async () => {
  const calls = resumeApiMock({ state: "suspended", cooldownUntil: null, maxRunMinutes: -1 });
  const wx = wxReplyMock();
  const signedEnv = { ...env(createKv()), CRON_SECRET: "secret", WX_REPLY: wx };

  const response = await worker.fetch(
    new Request("https://example.com/instabox/resume", {
      method: "POST",
      headers: { "X-Sign-Timestamp": "1700000000000", "X-Signature": "sig" },
    }),
    signedEnv,
  );

  assert.equal(response.status, 200);
  assert.ok(wx.calls.some((call) => call.path === "/verify"));
  assert.equal(calls.some((call) => call.method === "POST" && call.url.endsWith("/resume")), true);
});

function fakeStorage() {
  let alarm = null;
  const events = [];
  return {
    events,
    get alarm() { return alarm; },
    async getAlarm() { return alarm; },
    async setAlarm(at) { alarm = at; events.push(["setAlarm", at]); },
    async deleteAlarm() { alarm = null; events.push(["deleteAlarm"]); },
  };
}

function accEnv({ allowed = false, flagError = false, secret = "https://acc.example.com/tick" } = {}) {
  return {
    ...env(createKv()),
    TEST_FLAGS: {
      getBooleanValue: async (key, fallback) => {
        assert.equal(key, "INSTABOX_ALLOW_ACC");
        assert.equal(fallback, false);
        if (flagError) throw new Error("flag down");
        return allowed;
      },
    },
    SECRETS_STORE: { get: async () => secret },
  };
}

test("nextDelayMs returns a fresh delay in [60s, 120s]", () => {
  assert.equal(nextDelayMs(() => 0), 60_000);
  assert.equal(nextDelayMs(() => 1), 120_001);
  for (const r of [0, 0.25, 0.5, 0.75, 0.999]) {
    const value = nextDelayMs(() => r);
    assert.ok(value >= 60_000 && value <= 120_000, `delay ${value} out of range`);
  }
});

test("acc cycle always GETs the secret URL, then ticks, with flag false leaving no alarm", async () => {
  const box = { machine: machine(), snapshots: [] };
  const calls = apiMock(box);
  const storage = fakeStorage();
  let tickCount = 0;

  const result = await runAccCycle({
    env: accEnv({ allowed: false }),
    storage,
    onTick: async (cfg) => { tickCount++; assert.ok(cfg.INSTABOX_API_KEY); },
    random: () => 0,
  });

  assert.equal(tickCount, 1);
  assert.equal(result.scheduled, false);
  assert.equal(result.delayMs, null);
  assert.equal(storage.alarm, null);
  assert.deepEqual(storage.events.map(([kind]) => kind), ["deleteAlarm"]);
  assert.equal(calls.some((call) => call.url === "https://acc.example.com/tick" && call.method === "GET"), true);
});

test("acc cycle with flag true schedules a fresh 60-120s alarm", async () => {
  const box = { machine: machine(), snapshots: [] };
  apiMock(box);
  const storage = fakeStorage();

  const result = await runAccCycle({
    env: accEnv({ allowed: true }),
    storage,
    onTick: async () => {},
    random: () => 0.5,
  });

  assert.equal(result.scheduled, true);
  assert.equal(result.delayMs, 90_000);
  assert.ok(storage.alarm >= Date.now() + 90_000 - 1000);
  assert.deepEqual(storage.events.map(([kind]) => kind), ["deleteAlarm", "setAlarm"]);
});

test("acc cycle with tick throwing still schedules and does not reject", async () => {
  const box = { machine: machine(), snapshots: [] };
  apiMock(box);
  const storage = fakeStorage();

  const result = await runAccCycle({
    env: accEnv({ allowed: true }),
    storage,
    onTick: async () => { throw new Error("tick boom"); },
    random: () => 0,
  });

  assert.equal(result.scheduled, true);
  assert.equal(storage.alarm !== null, true);
});

test("acc cycle with flag read failure stops scheduling", async () => {
  const box = { machine: machine(), snapshots: [] };
  apiMock(box);
  const storage = fakeStorage();

  const result = await runAccCycle({
    env: accEnv({ flagError: true }),
    storage,
    onTick: async () => {},
    random: () => 0,
  });

  assert.equal(result.scheduled, false);
  assert.equal(storage.alarm, null);
});

test("tick no longer reads flag or fetches acc URL", async () => {
  const box = { machine: machine(), snapshots: [] };
  const calls = apiMock(box);
  let flagRead = false;
  let secretRead = false;

  const result = await tick({
    ...env(createKv()),
    TEST_FLAGS: { getBooleanValue: async () => { flagRead = true; return true; } },
    SECRETS_STORE: { get: async () => { secretRead = true; return "https://acc.example.com/tick"; } },
  });

  assert.equal(result.ok, true);
  assert.equal(flagRead, false);
  assert.equal(secretRead, false);
  assert.equal(calls.some((call) => call.url === "https://acc.example.com/tick"), false);
});

test("acc route verifies signature before forwarding to the scheduler", async () => {
  const wx = wxReplyMock({ valid: false });
  const box = { machine: machine(), snapshots: [] };
  apiMock(box);

  const response = await worker.fetch(
    new Request("https://example.com/instabox/acc", {
      method: "POST",
      headers: { "X-Sign-Timestamp": "1700000000000", "X-Signature": "sig" },
    }),
    { ...env(createKv()), CRON_SECRET: "secret", WX_REPLY: wx },
  );

  assert.equal(response.status, 401);
});
