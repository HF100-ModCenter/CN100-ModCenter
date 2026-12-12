# 审阅与签发

本目录是维护者在受信 Windows 电脑上使用的工具。只在本地解析原件，每次发布绑定本次审核的文件摘要。投稿无需 GitHub 账号，公开目录仍显示作者署名。关联的 GitHub 账号仅作展示。

## 先做离线演练

安装 Node.js 24、Windows PowerShell 5.1 和 [本地 Inspector](../tools/inspector/README.md)。从仓库根目录执行。示例中的变量均为占位说明，请使用本机绝对路径。演练不需要 GitHub 令牌或正式签名密钥。

```powershell
node --test review/release.test.mjs
node review/center.mjs dry-run --assets $SampleRoot --inspector $Inspector --state $FreshDemoDir
```

`$SampleRoot` 下每个子目录放一个已导出的测试作品，主文件名为 `main.xmod`。有配套包时提供 `main.client.xmod`，图片可选，按 `preview0.jpg`、`preview1.png` 等连续命名。演练不附带任何游戏资源。使用空白演练目录，每次合成一组投稿身份和测试签名。受保护的正式发布环境不用此命令。

| 位置 | 用途 |
|---|---|
| `dist/catalog.json` | 含签名凭证的测试目录 |
| `assets/{tag}/` | 验证过的原件和独立 `approval.json` |
| `public.der` | 测试公钥，编号 `test-v1`，仅限隔离预览 |
| `test-only.key` 和目录内其他记录 | 本地测试私钥、归属、重试与审批记录。勿复制、发布或打包整个目录 |

## 与本机投稿服务联调

同一个目录只对应一个环境和一个服务地址。请把 `$LocalState` 设为仓库外的专用私有目录，变量 `CN100_REVIEW_TOKEN` 与本地 Worker 的 `REVIEW_KEY` 一致，勿在命令行参数中传密钥。投稿完成后用回执中的 UUID 作为 `$Id`，无需作者回执密钥。

```powershell
$Url = 'http://127.0.0.1:8787'
node review/center.mjs queue --url $Url
node review/center.mjs inspect --url $Url --id $Id --inspector $Inspector --state $LocalState
node review/center.mjs local --url $Url --id $Id --inspector $Inspector --state $LocalState --decision approve
```

`inspect` 只读冻结投稿。它会输出本机私有目录和 `reviewHash`，在该目录查看 `details.json`、原包、配套及预览图。卸载或关闭本工具不会自动删除这些明确导出的审阅副本，审阅后按保留策略清理。工具不加载投稿中的扩展，不执行 MOD。

模拟退回时使用另一份待审投稿。撤销以审批编号为准，v1 等于这次已发布的投稿 UUID。

```powershell
node review/center.mjs local --url $Url --id $OtherId --state $LocalState --decision return --reason "说明与作品不符，请修改后重新提交"
node review/center.mjs local-revoke --url $Url --id $Id --state $LocalState
```

模拟审批只接受 127.0.0.1 的 HTTP 服务。单独的 dry-run 演练目录在执行 local-revoke 时省略 `--url`。正式发布命令不接受通过 `--decision approve` 获得审批。

## 正式维护工作

默认不开启。先将密钥配置到受限环境，详见[发布边界](../publish/README.md)。将 `$Url` 换成正式 HTTPS Worker 源站，`$PrivateState` 使用专门的审核目录。所有命令从可信主线运行，不切换到投稿 PR。不要让普通投稿者接触此电脑或审核密钥。

```powershell
node review/center.mjs queue --url $Url
node review/center.mjs prepare --url $Url --id $Id --inspector $Inspector --state $PrivateState
node review/center.mjs inspect --url $Url --id $Id --inspector $Inspector --state $PrivateState
```

1. `prepare` 复核投稿挑战的原始签名、账号绑定和每个文件的完整 SHA-256。主包与配套交给已有解析器，核对作者、版本、依赖、冲突、扩展、签名和配套关系。图片先检查格式和大小，再独立解码。成功后为此次投稿建立固定分支和一份摘要 PR。
2. 维护者在本地核对 `inspect` 的展示信息、图片、文件分发授权和扩展风险，并逐字核对 `reviewHash`。公开摘要仅包含协议版本、随机投稿号、MOD ID、版本、扩展标识、规范化文件名与摘要、审核哈希。完整审核信息、用户自填文本、关联账号、Worker 地址和回执不写入 PR。
3. Menpen 在 GitHub 合并审核 PR 表示同意该版本。若不通过，关闭 PR。涉及作者密钥变更或扩展时应先单独检查。申请人更换投稿密钥不会自动获得旧作品所有权。
4. 用下面的 `sync` 同步决定。打开的 PR 继续待审，关闭未合并的 PR 会退回，只有校验通过的合并才触发签发。可加 `--reason` 给退回的作者留原因，不会写入 PR。若尚未建 PR 且投稿仍在 validating，可用 `return` 提前退回损坏或不合规项。

```powershell
node review/center.mjs sync --url $Url --id $Id --inspector $Inspector --state $PrivateState
node review/center.mjs return --url $Url --id $OtherId --state $PrivateState --reason "请补充配套包"
```

正式发布后如需撤销某个具体版本，执行以下命令。它只更新签署目录，不删除历史附件，也不删除玩家文件。

```powershell
node review/center.mjs revoke --url $Url --id $Id --state $PrivateState
```
