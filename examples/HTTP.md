# 直接接入 v1 投稿接口

以仓库 `contracts/v1.md` 为准。转交包 `contracts` 附投稿协议节选和 `submission-test.json` 正反签名向量。向量中的挑战为合成数据，只可验签。以下说明供不调用 Demo 的制作工具移植。

## 先整理原始导出

使用 UTF-8 JSON，区分大小写，整数须在安全范围。每个包 1 字节至 1 GiB，依次列出 `main`（必填）、`client`（仅主包要求时）、`preview0` 至 `preview3`（可全省略，连续编号）。主包 `sky.xmod` 对应 `sky.client.xmod`。仅传基本文件名。静态 PNG/JPEG 先重绘、去除元数据并核对格式，拒绝动画、SVG 和伪格式，长边不超过 1920，每张不超过 4 MiB。对最终上传字节计算长度和 SHA-256 小写十六进制，原包不重签、不改写。

## 可选的 GitHub 身份

仅在作者选择时执行。所有 JSON 请求使用 `Content-Type: application/json`。不跟随重定向。

1. `POST /v1/github/device` 发送 `{}`，展示 `userCode` 与固定地址 `https://github.com/login/device`。`device` 是临时句柄，`expiresIn` 和 `interval` 以秒计。
2. 按间隔 `POST /v1/github/poll` 发送 `{"device":"临时句柄"}`。202 时采用新的 `interval` 等待。200 且 `status=verified` 时取得 `login`、整数 `githubId`、短期 `ticket`。取消、过期或失败可让作者明确选择免登录重试。
3. 只在创建投稿时附加 `X-GitHub-Ticket` 头，并在签名载荷中写入 `githubId`。免登录时两项均省略。不要把 OAuth 令牌交给 Demo。

## 签名并创建

`POST /v1/challenges` 发送 `{}`，读取 `challenge`、`expiresAt`、`partSize` 和 `githubEnabled`。使用新的 UUID 作为 `requestId`。下面是载荷结构示意，摘要和挑战须替换。作品署名来自导出信息，非空、最多 64 个字符。即使免登录也必须署名。

```json
{
  "schema": 1, "requestId": "00000000-0000-4000-8000-000000000001",
  "challenge": "CHALLENGE", "modId": "demo.sky", "version": "1.0.0",
  "name": "云上漫游", "author": "示例作者", "category": "其他",
  "description": "", "notes": "", "dependencies": [], "conflicts": [],
  "files": [{"role":"main","name":"sky.xmod","size":100,"sha256":"SHA256_HEX"}]
}
```

生成独立 ECDSA P-256 投稿密钥。将载荷序列化一次，记其 UTF-8 原始字节为 `P`。签名输入为 `ASCII("CN100/submit/v1") || 0x00 || P`。使用 ECDSA SHA-256，输出 64 字节 IEEE P1363（`r || s`，各 32 字节大端）。对以下三项分别做标准带填充 Base64，`POST /v1/submissions` 发送信封。

```json
{"payloadBase64":"P","signatureBase64":"SIGNATURE","publicKeyBase64":"SPKI_DER"}
```

公钥标识是 `SHA-256(SPKI_DER)`。创建成功返回 201，幂等重试 200。把 `id`、`receipt`、`partSize`、端点和原稿摘要持久化到受保护的本机记录。若响应丢失，在挑战有效期内重发相同信封与原票据，不能修改请求号对应的数据。失败时处理非 2xx 和 `code`、`message`，不要输出完整请求、凭据或敏感响应。

## 续传与查件

以下三个请求均使用 `Authorization: Bearer <receipt>`。回执不得放入 URL。仅发给创建时的服务端点。

| 请求 | 操作 |
| --- | --- |
| `GET /v1/submissions/{id}` | 读取 `status`、`reason` 和 `parts`，如 `{"main":[1,2]}`。仅在 `uploading` 时上传。 |
| `PUT /v1/submissions/{id}/files/{role}/parts/{n}` | 序号从 1 开始。按创建响应的 `partSize` 切片，通常为 16 MiB。请求体为原始二进制，明确 `Content-Length`，最后一片按余量发送。200 或 204 成功。 |
| `POST /v1/submissions/{id}/complete` | 所有文件分片齐全后发送 `{}`。读取当前状态，网络中断时先查件，已冻结的内容不再重传。 |

断点恢复时重新核对所有文件和载荷元数据，跳过服务已确认的分片。后续状态包括 `validating`（校验）、`pending`（待审）、`approved`（批准待发布）、`published`（已发布）、`returned`（退回）、`expired`（过期）、`failed`（失败）。退回原因仅向持有回执的作者显示。GitHub 身份、包内签名、投稿密钥和平台审批分别判断。
