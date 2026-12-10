# hoody-create

Cloudflare Worker：每 15 分钟观测一台 Instabox 机器，在临近单次运行上限时备份快照，并在“运行 ↔ 强制挂起”之间发送通知。

> Worker 名称仍是 `hoody-create`，但原来的 Hoody 创建虚拟机逻辑已经删除。

## 行为

`POST /instabox/tick` 每次执行：

1. 读取 Instabox 机器状态。
2. `running` 且距离本次运行上限不足 60 分钟时，尝试创建 `ka-*` 快照。
3. 检测强制挂起/恢复，通过 wx-push 发送通知。
4. 强制挂起冷却结束后，推送一条「机器已可唤醒」通知（不自动唤起）。
5. 快照创建成功后，通过 wx-push 发送通知。
6. 在 Cloudflare KV 中记录通知判定所需的最小状态。

明确不做：

- 不续租 activity lease。
- 不做 drain。
- 不唤醒空闲暂停的机器。
- 不启动、恢复、暂停或停止机器。
- 机器空闲暂停后，等外部调用自行唤醒。

## 唤醒接口 `POST /instabox/resume`

手动唤醒（恢复）Instabox 机器。max-run 强制挂起用 Instabox 的 `/v1/machines/{id}/resume`，不是 `/wake`（后者只针对机器自身空闲暂停）。

- 复用与 tick 完全相同的 wx-reply 签名校验（`verifyRequestSignature`），本地不做 HMAC 校验：调用方先 `POST https://wx-reply/sign`（带 `X-Cron-Token: CRON_SECRET`）拿到 `{timestamp, signature}`，再以 `X-Sign-Timestamp` / `X-Signature` 两个 header 调用本接口。验证通过 `WX_REPLY` binding 请求 `wx-reply` 的 `/verify` 完成；binding 缺失时按现有逻辑回退 `WX_REPLY_URL`。
- 只操作配置中的单台机器（`INSTABOX_MACHINE_ID`），不接收机器 ID 参数。
- 使用 A 方案：Instabox API 返回 2xx（或表示已有恢复操作进行中的 409）即视为成功并推送，文案 `机器已唤醒：<机器名>`；不轮询 Operation。
- 机器已 `running` 时不调用唤醒 API，直接返回 `{ok:true, alreadyRunning:true}` 并推送 `机器已在运行：<机器名>`。
- 冷却未结束（`cooldownUntil` 在未来）时不调用唤醒 API，返回 `ok:false, error:"machine_cooldown"`，由调用方稍后重试，不推送。
- 需要 `INSTABOX_API_KEY` 具备 `machines:write` scope。
- 所有推送标题固定为 `instabox机器状态`，只改内容。

## 按需调度接口 `POST /instabox/acc`

由 `worker-cron` 调用，复用 wx-reply 签名校验。每次调用都会把请求转发给单例 Durable Object（`TickScheduler`，`idFromName("singleton")`），在 DO 内串行执行：

1. 从 `SECRETS_STORE` 读取 `INSTABOX-PUBLICE` 地址并 `GET` 一次（失败只记日志，不阻断）。
2. 立即执行一次完整的 `tick` 观测逻辑（与 `POST /instabox/tick` 相同）。
3. 读取 Flagship 开关 `INSTABOX_ALLOW_ACC`（默认 `false`；读取失败按 `false` 处理）：
   - `true` → 清除已有 alarm，设置一个新的 alarm，延迟为每次随机的 60~120 秒。
   - `false` → 清除已有 alarm，不再排程。

alarm 触发时重复第 1~3 步：先跑 `tick`，再按开关续约或取消。`tick` 抛异常只记日志、不向外抛（避免 Cloudflare 自动重试导致重复执行），异常后仍按开关决定是否续约。重复调用接口会重新执行整套流程，但始终只保留一个 alarm。

返回 `{ ok: true, scheduled: boolean, delayMs: number|null }`。`delayMs` 在 `scheduled=true` 时为本次设定的随机延迟毫秒数。

> 15 分钟的 `POST /instabox/tick` 调用与 `acc` 循环互不依赖；`worker-cron` 后续会从 tick 切换到 acc 调用。

## 认证

`POST /instabox/tick`、`POST /instabox/resume` 和 `POST /instabox/acc` 复用同一套 wx-reply 签名校验：

- `X-Sign-Timestamp`
- `X-Signature`

校验不通过返回 `401`。内部调用优先走 `WX_REPLY` service binding，未绑定时回退 `WX_REPLY_URL`。`signHeaders` / `pushWx` 只走 binding，不回退。

## 快照规则

- 只管理 `ka-*` 快照。
- 最多保留 5 份。
- 达到 5 份时，先删除最旧的第一份，再创建新快照；删除失败则不创建，避免超过 5 份。
- 不足 5 份（包括 0 份）时不删除，直接创建。
- 同一轮运行（`runStartedAt`）只拍一次；通过快照列表的 `createdAt` 判断，不需要额外 KV 字段。
- 快照名为 `ka-YYYYMMDD-HHmm-<machine后缀>`，使用 `Asia/Shanghai` 时区。
- 距离上限 60 分钟开始尝试，运行不足 60 分钟不拍。
- 创建返回 409 重名视为成功；429/配额类 409 会删最旧后重试一次。

快照必须在强制挂起前完成，因此采用“提前 60 分钟尝试”，而不是等运行到 8 小时再拍。

## 通知

通知通过内部 `WX_REPLY` service binding 发送，不使用公网 URL：

1. `POST https://wx-reply/sign`，Header `X-Cron-Token: CRON_SECRET`，获取 `{ timestamp, signature }`。
2. `POST https://wx-reply/wx-push`，带 `X-Sign-Timestamp` / `X-Signature`。
3. Body：`{ "title": "instabox机器状态", "content": "..." }`。

content（标题固定 `instabox机器状态`，只有内容变化）：

- 运行 → 强制挂起：`运行中 → 强制挂起（原因：达到上限，冷却至 12-04 12:30）`
- 强制挂起 → 运行：`强制挂起 → 运行中（本次开始：12-04 10:00）`
- 冷却结束、可唤醒：`机器已可唤醒（冷却于 12-04 12:30 结束）`
- 备份成功：`备份成功：ka-20260101-0000-xxxxxx`
- 唤醒接口成功：`机器已唤醒：<机器名>` / `机器已在运行：<机器名>`

时间统一为北京时间 `MM-DD HH:mm`。签名或推送失败只记录日志，不重试，不影响 tick。

事件：

- `instabox.forced_suspend`：观测到新的 `cooldownUntil`。
- `instabox.resumed`：上次是强制挂起，本次机器已 `running`。
- `instabox.wakeable`：强制挂起后 `cooldownUntil` 已过、机器仍非 running，只通知不唤起。
- `instabox.snapshot_created`：本轮真正创建了新快照（本轮已拍过不推送）。

判定使用三个 KV 值：

```text
lastCooldownUntil
pendingResume
wakeableNotified
```

- 首次观测只建立基线，不补发当前冷却通知。
- 同一次冷却不重复通知；`wakeableNotified` 保证「可唤醒」通知每次冷却只推一次。
- 冷却结束但机器仍暂停时推 `instabox.wakeable` 通知（可手动调 `/instabox/resume`），**不自动唤醒**。
- 外部调用唤醒后，下一轮检测到 `pendingResume && running` 才发恢复通知。
- 5–20 分钟的短冷却如果完全落在两次 tick 之间，轮询可能看不到；需要更精确时可后续接 Instabox webhook。

## 配置

通过 Flagship 读取：

| Key | 说明 |
|---|---|
| `INSTABOX_API_KEY` | Instabox API Key |
| `INSTABOX_MACHINE_ID` | 单台机器 ID |
| `CRON_SECRET` | 申请签名和推送时使用 |
| `WX_REPLY_URL` | 仅用于入站 `/verify` 的 URL 兜底；通知只走 `WX_REPLY` binding |
| `INSTABOX_ALLOW_ACC` | 布尔开关：`POST /instabox/acc` 触发后是否用 alarm 循环执行 tick（默认 `false`） |

以下常量写死在 `src/instabox.js`：

| 常量 | 值 |
|---|---|
| `API_BASE` | `https://api.instabox.sh` |
| `SNAPSHOT_ENABLED` | `true` |
| `SNAPSHOT_MAX` | `5` |
| `SNAP_AHEAD_MS` | 60 分钟 |
| `SNAP_MIN_ELAPSED_MS` | 60 分钟 |
| `TIME_ZONE` | `Asia/Shanghai` |

## KV

```toml
[[kv_namespaces]]
binding = "xinqiao"
id = "bc591eab842046308910f63e80620d3e"
```

Key 为 `instabox:state:<machineId>`，value 只有：

```json
{
  "lastCooldownUntil": "2026-12-04T09:00:00.000Z",
  "pendingResume": true,
  "wakeableNotified": false
}
```

日志只输出到 `console.log` / `console.error`，不写入 KV。

## 定时调用

本 Worker 不声明 `[triggers]`，避免占用免费 cron 名额。由 `worker-cron` 的 `*/15 * * * *` 调用：

```text
POST /instabox/tick
```

需要带 wx-reply 签名。`worker-cron` 目前仍调用旧的 `/run`，需要改为调用本接口；原 `/run` 已删除。

## 部署

```bat
cd /d F:\code\hoody-create
npm install
npx wrangler deploy
```

KV binding 已写入 `wrangler.toml`，代码提交后可由 Cloudflare Workers Builds 自动部署。Flagship 中的 `INSTABOX_API_KEY`、`INSTABOX_MACHINE_ID`、`CRON_SECRET`、`WX_REPLY_URL` 需要在控制台配置一次；`WX_REPLY_URL` 不再作为本地/全局变量维护。

部署影响：

- `worker-cron` 每小时调用旧 `/run` 会返回 404，直到它改成 `triggerLogin` 并去掉 Hoody 调用。
- 15 分钟定时器未改为调用 `/instabox/tick` 前，本 Worker 不会自动执行。

## 测试

```bat
cd /d F:\code\hoody-create
npm test
```

测试全部使用 mock fetch 和内存 KV，不访问真实 Instabox，不创建真实快照。

覆盖：

- 未临近上限不拍快照
- 临近上限创建快照
- 0/不足 5 份不删除
- 5 份先删最旧再创建
- 超过 5 份先裁剪
- 本次 run 已拍过不重复
- 删除失败不创建
- 配额重试
- 强制挂起通知去重
- 冷却中不唤醒
- 外部唤醒后发送恢复通知
- 空闲暂停唤醒不误报
- 首次观测不补发
- 短冷却跨 tick 补发
- 快照创建成功推送、本轮已拍过不重复推送
- 冷却结束后可唤醒通知只推一次、不自动唤起
- 唤醒接口：签名校验、恢复、已在运行、冷却中拒绝、各推送文案
- KV/配置缺失报错
- acc 调度：flag 关闭/打开、alarm 续约/取消、tick 异常不阻断、flag 读取失败停循环、tick 不再请求 acc
