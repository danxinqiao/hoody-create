# hoody-create

Cloudflare Worker：每小时整点检查账号里已有的 computer 数量，不足 3 台时补齐到 3 台（免费档上限）。

- 触发：Cron `0 * * * *`（UTC；北京时间同为整点）
- 先 `GET /api/v1/computers` 统计现有台数（账号维度，排除 `deleted`）
- 已达到 `HOODY_MAX_COMPUTERS`（默认 3）→ 直接退出
- 再 `GET /api/v1/rentals` 找 `status=active` 的 `server_id`（也可用 `HOODY_SERVER_ID` 指定）
- 逐台 `POST /projects/{id}/computers`，body 为 `{ server_id, computer_image }`；成功一台再建下一台，单台失败即停止本次
- `429` / `503`（No room）：单台最多重试 3 次，指数退避（优先用 `Retry-After`）
- 其他状态（`401` / `400` 等）：记录日志后停止，不重试
- 查询现有台数或服务器失败时跳过本次，避免误建
- 手动触发：`POST /run` + `X-Trigger-Token`（需配置 `TRIGGER_TOKEN`）
- 日志统一带 `[hoody]` 前缀，用 `wrangler tail` 查看

## 目录

```
hoody-create/
├─ wrangler.toml          # Worker 名称 / 入口 / cron / 目标台数
├─ package.json           # wrangler 依赖与脚本
├─ src/index.js           # 补齐创建逻辑 + 健康检查 + 手动触发
├─ test/worker.test.mjs   # 不访问真实 API 的自动化测试
├─ .dev.vars.example      # 本地调试变量示例
└─ .gitignore
```

## 配置项从哪来

### HOODY_PROJECT_ID

computer 必须挂在某个 project 下，创建地址是 `/api/v1/projects/{PROJECT_ID}/computers`。注册时 Hoody 会自动建一个默认项目（`is_default: true`），直接用它即可。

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

   返回 JSON 里 `data.computers[].project_id` 就是；默认项目那台还带 `"is_default": true`。

3. PowerShell 直接列出来：

   ```powershell
   $r = curl.exe -s "https://api.hoody.com/api/v1/projects/" -H "Authorization: Bearer $env:HOODY_TOKEN" | ConvertFrom-Json
   $r.data.projects | Format-Table id,alias,is_default
   ```

4. 登录 <https://api.hoody.com/auth/home>，在 Projects 里查看。

拿到后存成 secret：

```bat
npx wrangler secret put HOODY_PROJECT_ID
```

它不是密钥，但放 secret 可以避免写进仓库。`wrangler.toml` 里没有这一项，只有一行注释。

### HOODY_TOKEN

登录 <https://api.hoody.com/auth/home> → Keys and tokens → API keys，创建一个 `hdy_...` 令牌，然后：

```bat
npx wrangler secret put HOODY_TOKEN
```

### HOODY_SERVER_ID（可选）

不填时脚本会自动从 `GET /api/v1/rentals` 取第一个 `status=active` 的 `server_id`（免费档就是自动分配的那台）。要固定指定时：

```bat
npx wrangler secret put HOODY_SERVER_ID
```

## 部署

1. 安装依赖（需要 Node.js 18+）：

   ```bat
   cd /d F:\code\hoody-create
   npm install
   ```

2. 登录 Cloudflare：

   ```bat
   npx wrangler login
   ```

3. 先部署（此时 secret 还没配，cron 会因缺变量跳过，属正常）：

   ```bat
   npm run deploy
   ```

4. 配置 secret（不会写进仓库，保存后自动生效）：

   ```bat
   npx wrangler secret put HOODY_PROJECT_ID
   npx wrangler secret put HOODY_TOKEN
   ```

5. 查看实时日志：

   ```bat
   npm run tail
   ```

## 测试

### 1. 逻辑测试（不建真机器）

```bat
npm test
```

覆盖 7 种情况：0 台建 3 台并带 `server_id`、2 台补 1 台、3 台不建、401 不重试、查询失败跳过、没有 active 服务器跳过、503 重试后继续。全部用 mock，不会调用 Hoody。

### 2. 本地真实联调（会真的建机器）

```bat
copy .dev.vars.example .dev.vars
rem 编辑 .dev.vars 填入真实值
npm run dev
```

另开一个终端手动触发一次 scheduled：

```bat
curl "http://localhost:8787/__scheduled?cron=0+*+*+*+*"
```

日志会打印现有台数和创建结果，Hoody 控制台应看到补齐到 3 台。注意：这一步会真实创建 computer；只想验证逻辑请用 `npm test`。

### 3. 线上立即触发（可选，不必等整点）

先加一个触发口令：

```bat
npx wrangler secret put TRIGGER_TOKEN
```

部署后调用（地址用 `npm run deploy` 输出的 `*.workers.dev`）：

```bat
curl -X POST https://hoody-create.<你的子域>.workers.dev/run -H "X-Trigger-Token: <口令>"
```

返回类似 `{"current":0,"limit":3,"serverId":"...","created":3}`。没配 `TRIGGER_TOKEN` 时该入口固定返回 401。

### 4. 线上观察

```bat
npm run tail
```

## 线上确认

- 控制台 → Workers & Pages → `hoody-create` → Triggers，应看到 cron `0 * * * *`。
- Cron 按 UTC 计算；若只想在白天跑，可改成 `0 1-13 * * *`（北京时间 09:00–21:00）。
- 免费计划即可；达到 3 台后每次只做一次查询就退出。

## 注意

- 不要把 token 写进 `wrangler.toml` 或提交到仓库，统一用 secret。
- 免费档的 3 台是账号/服务器维度，脚本按账号维度统计；注册自动送的那台也会计入。
- 以后买了付费服务器要更多台，把 `wrangler.toml` 里的 `HOODY_MAX_COMPUTERS` 改大再 `npm run deploy`。
- 若 Hoody 对 Cloudflare 出口 IP 有拦截（403 / 人机验证），Worker 无法更换出口 IP，需要自建代理转发。
- 请遵守 Hoody 的使用条款与配额，避免高频创建触发风控。
