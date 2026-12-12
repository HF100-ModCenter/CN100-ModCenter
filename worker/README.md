# MOD 中心投稿服务 v1

接口以 [v1 合同](../contracts/v1.md) 为准。允许免登录，必须署名。可附加一个公开 GitHub 身份。预览图可选 0–4 张。服务只负责收件、暂存、校验和状态交接，不持有审批签名私钥，也不执行包内代码。

## 离线联调

使用 Node.js 24，命令从仓库根目录执行。不需要 npm、云账号、GitHub 账号或真实密钥。

```powershell
node --test --test-isolation=none worker/worker.test.mjs
$env:REVIEW_KEY = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:CN100_REVIEW_TOKEN = $env:REVIEW_KEY
$env:PORT = '8787'
node worker/local.mjs
```

本地进程只监听 `http://127.0.0.1:8787`。投稿 Demo 使用这个根地址。审核工具要从同一环境启动并继承 `CN100_REVIEW_TOKEN`。不要通过命令参数或日志传递密钥。未设置 `REVIEW_KEY` 时内部接口全部拒绝。停止服务用 Ctrl+C。测试结束后清除当前会话里的两项临时变量。

默认使用内存 SQLite 同时模拟 Durable Object 存储和私有 R2，退出即丢弃。跨进程续传测试可在运行前把 `LOCAL_DB` 指向仓库外专用的空 SQLite 文件路径，父目录须已存在。只允许一个服务进程使用该文件。数据库包含未公开材料、回执派生密钥和临时凭据，仅用于受控合成数据测试。不要打包或提交。本地命令行禁用真实 GitHub 网络请求，测试通过注入模拟响应覆盖设备流。

串行联调也可以从 Node 脚本直接启动，自动选空闲端口。

```js
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { listen } from './worker/local.mjs';

const key = randomBytes(32).toString('hex');
const server = listen({ PORT: '0', REVIEW_KEY: key });
await once(server, 'listening');
try {
  const url = 'http://127.0.0.1:' + server.address().port;
  // 启动投稿和审核子进程，只有审核端需要 CN100_REVIEW_TOKEN=key。
  // 等候子进程完成，避免同步阻塞本进程的 HTTP 事件循环。
} finally {
  server.close();
}
```

先完成挑战、签名投稿和分片上传，再调用 complete。上传中断后凭回执查询 parts 并跳过已收分片。审核端拉取队列、原信封和原文件，复核后调用 decision。队列仅列出 validating、pending、approved。退回原因只通过投稿回执查询。发布操作失败时保持 approved，不能把发布失败写成 failed。

## 存储和限制

- 单个 SQLite Durable Object 协调全部 v1 请求。用同步事务一次性核销挑战和可选身份票据、预留整单配额、登记请求。按投稿公钥 SPKI 的 SHA-256 与 requestId 去重。相同签名载荷重试返回原编号和回执，修改载荷须重新申请挑战和请求号。投稿信封可用于重试，请与回执一起保密。
- 挑战 10 分钟有效。GitHub 设备句柄最多 15 分钟，登录票据 15 分钟。设备流只取公开身份，临时访问令牌不会写入存储。取消或失败后可移除票据和 githubId，重新签名投稿。
- 默认全局暂存 10 GiB 和 512 单，每个来源 8 GiB 和 16 单，每把投稿公钥 4 GiB 和 8 单。只统计尚未清理的订单。每来源每分钟限制 360 次公开请求、24 个挑战、30 次提交。来源地址仅按服务内密钥计算 HMAC 用于限流。投稿信封最大 128 KiB。分片为 16 MiB，最后一片按剩余长度精确校验。最多并行接收两片和校验两单。收到 busy 或限流响应时请退避后重试。
- 每片独占私有 R2 对象，键由服务端编号、角色和序号生成。条件写入拒绝覆盖，保存分片 SHA-256 和 ETag。完成时按序流式读取并核对完整 SHA-256、长度与图片结构。冻结后只允许审核接口按原顺序流式读取，读取固定 ETag。无需在内存里合并整包。上传时最多缓冲一个分片每请求。中途断流应丢弃不完整下载并重新校验长度和摘要。
- 上传期限 24 小时，validating、pending 各限 7 天。已批准未发布的文件持续保留以便重试，需维护者监控积压。退回、发布、失败或到期后，下一轮清理删除文件及原信封。每轮最多处理 40 单，删除失败保留配额待重试。本机每分钟执行，云端每 10 分钟执行。精简回执在清理后保留 30 天。
- 图片在这里检查容器、静态标志、尺寸和明显伪装。发布前审核工具仍须独立完整解码图片、复核文件和签名、验证作者归属与版本唯一性。GitHub 登录、投稿签名和上传完成均不授予审批权。

## Cloudflare 部署

以下为具备授权和费用预算后由维护者执行的步骤。本地联调无需执行。使用支持 SQLite Durable Objects 的 Wrangler 4 和单独的测试资源先演练。

1. 在测试账号准备独占的私有 R2 桶，关闭所有公共访问，不绑定自定义下载域名，不允许其他写入方。将 [wrangler.toml](./wrangler.toml) 的 Worker 名和桶名改为实际测试配置。保留 `BUCKET`、`COORDINATOR`、SQLite 迁移、Cron 和 `nodejs_compat`。初次保持 `PAUSED = "true"`。根据预算配置 `CAPACITY_BYTES`，它只限制暂存字节，不能封顶请求费和运算费。
2. 在 worker 目录用 `wrangler deploy --dry-run` 核对产物。确认目标账号和资源后执行 `wrangler deploy`。随后运行 `wrangler secret put REVIEW_KEY`，按提示录入至少 32 个随机字节生成的独立 Bearer 密钥。审核工具安全注入相同值。移除该 secret 即关闭审核接口。禁止写入 TOML、提交文件、请求 URL 或调试输出。
3. 可选登录需为独立 GitHub OAuth App 启用设备流，设置 `GITHUB_CLIENT_ID` 绑定即可，无需 client secret。未配置时 challenges 返回 githubEnabled=false。仅请求设备登录、换取令牌及 /user，不申请 scope，不跟随重定向。
4. 用 HTTPS 核对未授权审核请求被拒和已授权队列可读。将 `PAUSED` 改成 `"false"` 并重新部署后，以合成资料验证首传、重试、退回、清理、最大包耗时和计费。真实开放前确认平台请求数、内存、CPU 和存储限额，设置边缘限流与预算告警。单协调对象偏向低并发。大包校验和传输须在目标环境压测，不保证免费额度可用。
5. 紧急暂停时重新设置 `PAUSED = "true"`，新挑战、设备登录和新投稿停止，既有回执仍能续传和查件，审核及清理继续。回退时保留原对象命名、迁移和桶，使用兼容的 Worker 版本。不要重建协调对象、清空桶或设置会提前删除 approved 文件的生命周期规则。

参考 [Durable Objects SQLite 事务](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)、[R2 条件操作](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)、[Workers 资源限制](https://developers.cloudflare.com/workers/platform/limits/) 和 [GitHub 设备流](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow)。
