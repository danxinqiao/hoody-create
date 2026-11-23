# hoody-create

Cloudflare Worker：检查账号里已有的 computer 数量，不足 3 台时补齐到 3 台（免费档上限）。

**定时由 `worker-cron` 的 `0 * * * *` 调用本 Worker 的 `POST /run`**；本 Worker 自己不再声明 `[triggers]`，避免占用 cron 名额。

- 先 `GET /api/v1/computers` 统计现有台数（账号维度，排除 `deleted`）
- 已达到 `HOODY_MAX_COMPUTERS`（默认 3）→ 直接退出
- 再 `GET /api/v1/rentals` 找 `status=active` 的 `server_id`（也可用 `HOODY_SERVER_ID` 指定）
- 逐台 `POST /projects/{id}/computers`，body 为 `{ server_id, computer_image }`；成功一台再建下一台，单台失败即停止本次
- `429` / `503`（No room）：单台最多重试 3 次，指数退避（优先用 `Retry-After`）
- 其他状态（`401` / `400` 等）：记录日志后停止，不重试
- 查询现有台数或服务器失败时跳过本次，避免误建
- 手动触发：`POST /run` + wx-reply 签名（`X-Sign-Timestamp` / `X-Signature`）
- 日志统一带 `[hoody]` 前缀，用 `wrangler tail` 查看

## 目录

```
hoody-create/
├─ wrangler.toml          # Worker 名称 / 入口 / 目标台数（无 cron）
├─ package.json           # wrangler 依赖与脚本
├─ src/index.js           # 补齐创建逻辑 + 健康检查 + 手动触发
├─ test/worker.test.mjs   # 不访问真实 API 的自动化测试
├─ .dev.vars.example      # 本地调试变量示例
└─ .gitignore
```

## 配置项从哪来

### HOODY_PROJECT_ID

computer 必须挂在某个 project 下，创建地址是 `/api/v1/projects/{PROJECT_ID}/computers`。用默认项目的 ID（`is_default: true`）即可。

获取方式（任选其一）：

1. 直接列出项目（即使还没有 computer 也能用）：

   ```bat
   curl "https://api.hoody.com/api/v1/projects/" -H "Authorization: Bearer %HOODY_TOKEN%"
   ```

   返回 `data.projects[]`，取 `is_default: true` 的那条的 `id`。

2. 反查已有 computer（注册会送一台，可能还在后台创建）：

   ```bat
   curl "https://api.hoody.com/api/v1/computers" -H "Authorization: Bearer %HOODY_TOKEN%"
   ```

   返回 JSON 里 `data.computers[].project_id` 就是。

3. 登录 <https://api.hoody.com/auth/home>，在 Projects 里查看。

### HOODY_TOKEN

登录 <https://api.hoody.com/auth/home> → Keys and tokens → API keys，创建一个 `hdy_...` 令牌。

### HOODY_SERVER_ID（可选）

不填时脚本会自动从 `GET /api/v1/rentals` 取第一个 `status=active` 的 `server_id`（免费档就是自动分配的那台）。

## 部署

### 1. hoody-create

```bat
cd /d F:\code\hoody-create
npm install
npx wrangler login
npm run deploy
```

部署不会再因为 cron 超限失败。然后配置 secret：

```bat
npx wrangler secret put HOODY_PROJECT_ID
npx wrangler secret put HOODY_TOKEN
npx wrangler secret put CRON_SECRET
```

`CRON_SECRET` 直接复用 `worker-cron` 已有的那个值（与 Pages 的也相同），不新增口令。

### 2. worker-cron（定时调用方）

```bat
cd /d F:\code\worker-cron
npx wrangler deploy
```

`worker-cron` 已有 `CRON_SECRET`，`hoody.ts` 直接复用它；`HOODY_CREATE` service binding 已在 `wrangler.toml` 里指向本 Worker。

## 测试

### 1. 逻辑测试（不建真机器）

```bat
cd /d F:\code\hoody-create
npm test
```

覆盖 7 种情况：0 台建 3 台并带 `server_id`、2 台补 1 台、3 台不建、401 不重试、查询失败跳过、没有 active 服务器跳过、503 重试后继续。全部用 mock。

### 2. 线上手动触发（会真的建机器）

```bat
node -e "const c=require('crypto');const t=Date.now().toString();const s=c.createHash('md5').update(t+process.env.CRON_SECRET).digest('hex');fetch('https://hoody-create.xinqiao.workers.dev/run',{method:'POST',headers:{'X-Sign-Timestamp':t,'X-Signature':s}}).then(r=>r.text()).then(console.log)"
```

没有 active 服务器时返回 `{"error":"server-unavailable",...}`；有服务器时返回类似 `{"current":1,"limit":3,"serverId":"...","created":2}`。

### 3. 验证定时

```bat
cd /d F:\code\worker-cron
npx wrangler tail
```

整点后应看到 `[cron] hoody /run -> ...`。也可以先手动跑一次确认链路：

```bat
node -e "const c=require('crypto');const t=Date.now().toString();const s=c.createHash('md5').update(t+process.env.CRON_SECRET).digest('hex');fetch('https://hoody-create.xinqiao.workers.dev/run',{method:'POST',headers:{'X-Sign-Timestamp':t,'X-Signature':s}}).then(r=>r.text()).then(console.log)"
```

### 4. 本地联调（可选）

```bat
copy .dev.vars.example .dev.vars
rem 编辑 .dev.vars 填入真实值
npm run dev
```

另开终端：

```bat
curl "http://localhost:8787/__scheduled?cron=0+*+*+*+*"
```

## 注意

- 不要把 token 写进 `wrangler.toml` 或提交到仓库，统一用 secret。
- 免费档的 3 台是账号/服务器维度；注册自动送的那台也会计入。
- 没有 active 服务器时不会创建，需先在 Hoody 领到免费服务器（`/users/me/free-tier-status` 查看 `can_claim`）。
- 若 Hoody 对 Cloudflare 出口 IP 有拦截（403 / 人机验证），Worker 无法更换出口 IP，需要自建代理转发。
- 请遵守 Hoody 的使用条款与配额，避免高频创建触发风控。
