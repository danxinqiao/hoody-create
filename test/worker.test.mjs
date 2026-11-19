import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.js";

const ENV = {
  HOODY_PROJECT_ID: "proj-1",
  HOODY_TOKEN: "tok",
  HOODY_MAX_COMPUTERS: "3",
};

const ACTIVE_RENTALS = [{ id: "rental-1", status: "active", server_id: "srv-1" }];

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function installFetch(handler) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const call = { url: String(input), method: init.method ?? "GET", body: init.body };
    calls.push(call);
    return handler(call, calls);
  };
  return calls;
}

function hoodyMock({ computers = [], rentals = ACTIVE_RENTALS, onList, onCreate } = {}) {
  return installFetch((call, all) => {
    if (call.method === "GET" && call.url.includes("/rentals")) {
      return jsonResponse({ data: rentals });
    }
    if (call.method === "GET") {
      if (onList) return onList(call, all);
      return jsonResponse({ data: { computers } });
    }
    if (onCreate) return onCreate(call, all);
    return jsonResponse({ id: `c-${all.filter((c) => c.method === "POST").length}` });
  });
}

async function runScheduled(env) {
  const pending = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => {};
  try {
    await worker.scheduled({}, env, { waitUntil: (p) => pending.push(p) });
    const results = await Promise.all(pending);
    return results[0];
  } finally {
    Object.assign(console, saved);
  }
}

const posts = (calls) => calls.filter((c) => c.method === "POST");

test("现有 0 台时创建 3 台，并带上 server_id", async () => {
  const calls = hoodyMock();

  const result = await runScheduled(ENV);

  assert.equal(result.created, 3);
  assert.equal(result.serverId, "srv-1");
  assert.equal(calls.filter((c) => c.method === "GET").length, 2);
  assert.equal(posts(calls).length, 3);
  assert.ok(posts(calls).every((c) => c.url.endsWith("/projects/proj-1/computers")));
  assert.equal(JSON.parse(posts(calls)[0].body).server_id, "srv-1");
});

test("现有 2 台时只补 1 台", async () => {
  const calls = hoodyMock({ computers: [{ id: "a" }, { id: "b" }] });

  const result = await runScheduled(ENV);

  assert.equal(result.created, 1);
  assert.equal(posts(calls).length, 1);
});

test("现有 3 台时不再创建", async () => {
  const calls = hoodyMock({ computers: [{ id: "a" }, { id: "b" }, { id: "c" }] });

  const result = await runScheduled(ENV);

  assert.equal(result.created, 0);
  assert.equal(posts(calls).length, 0);
});

test("401 不重试，直接停止", async () => {
  const calls = hoodyMock({ onCreate: () => jsonResponse({ error: "Unauthorized" }, 401) });

  const result = await runScheduled(ENV);

  assert.equal(result.created, 0);
  assert.equal(posts(calls).length, 1);
});

test("查询现有台数失败时跳过创建", async () => {
  const calls = hoodyMock({ onList: () => jsonResponse({ error: "boom" }, 500) });

  const result = await runScheduled(ENV);

  assert.equal(result.error, "list-failed");
  assert.equal(posts(calls).length, 0);
});

test("没有 active 服务器时跳过创建", async () => {
  const calls = hoodyMock({ rentals: [{ id: "rental-1", status: "expired", server_id: "srv-0" }] });

  const result = await runScheduled(ENV);

  assert.equal(result.error, "server-unavailable");
  assert.equal(posts(calls).length, 0);
});

test("503 时重试，成功后继续补齐", async () => {
  let attempts = 0;
  const calls = hoodyMock({
    onCreate: () => {
      attempts++;
      if (attempts === 1) {
        return jsonResponse({ error: "No room right now" }, 503, { "Retry-After": "0" });
      }
      return jsonResponse({ id: `c-${attempts}` });
    },
  });

  const result = await runScheduled(ENV);

  assert.equal(result.created, 3);
  assert.equal(attempts, 4);
  assert.equal(posts(calls).length, 4);
});
