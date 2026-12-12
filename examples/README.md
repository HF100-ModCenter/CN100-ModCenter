# MOD 中心 · 作者投稿 Demo

面向 ModStudio 导出完成事件的 Windows x64 示例。解压后双击 **ModSubmit.exe**，点「载入示例」→「预览并模拟投稿」。默认离线，模拟结果可选待审、批准、发布、退回或不可用。界面和命令行共用同一条投稿流程，无需登录器。样例是两段纯文本占位字节，仅供传输演示，无法安装或通过真实包审核。

**每次投稿都需要署名，可以用化名。** 建议从导出包复制作者信息。改清单不会删除包内的作者、主页、签名或路径。请先确认包内资料、图片与分发权。正式投稿可能公开编号、版本、文件大小和摘要，发布后将公开作品资料与文件。服务可接触网络地址。GitHub 只关联公开身份，不能代替投稿密钥、包内签名或平台审批。

## 在导出完成后接入

1. ModStudio 将导出结果写成 UTF-8 JSON，字段见 [sample/sky.json](sample/sky.json)。由导出端按包内声明填入 `author`、`main` 和必要的 `client`。工具只读取清单与文件，不解析 XMOD 内部结构，不执行包内容。可用 `previews` 数组传入 0–4 个 PNG/JPEG 路径。清单内路径相对 JSON 所在目录，命令行覆盖路径相对当前目录。
2. 建议先打开可确认的窗口。已有独立确认界面时可调用 `submit`。调用者自行提示公开项并获得作者确认，避免导出即上传。使用参数数组传递文件名，不拼接 shell 命令。
3. 服务地址留空即离线。联网仅使用可信 HTTPS 根地址，本地开发可使用回环 HTTP。不要把域名、密钥或回执写入导出清单。服务未开放时可完整运行模拟。
4. 调用方保存标准输出中的 `id` 与原稿位置。`status` 查询，`resume` 只补传缺少的分片。退回后修改原工程，重新导出并调用 `submit`。

```csharp
var start = new System.Diagnostics.ProcessStartInfo(toolPath) { UseShellExecute = false };
start.ArgumentList.Add("gui");
start.ArgumentList.Add("--metadata");
start.ArgumentList.Add(exportJsonPath);
System.Diagnostics.Process.Start(start);
```

## 命令行示例

在解压目录中打开 PowerShell。下列示例不会联网。

```powershell
# 1. 免登录、署名、无图，模拟首次获批并查询
.\ModSubmit.exe submit --metadata .\sample\sky.json --simulate approved
.\ModSubmit.exe status

# 2. 主包与配套，首片后暂停。原稿不变，续传会跳过已有分片
$p = .\ModSubmit.exe submit --metadata .\sample\sky.json --client .\sample\sky.client.xmod --pause-after 1 | ConvertFrom-Json
.\ModSubmit.exe resume --id $p.id --metadata .\sample\sky.json --client .\sample\sky.client.xmod

# 3. 同一投稿密钥发布后续版本，新版本仍需独立审批
$update = Get-Content .\sample\sky.json -Raw -Encoding utf8 | ConvertFrom-Json
$update.version = '1.1.0'
$update | ConvertTo-Json | Set-Content .\sample\update.json -Encoding utf8
.\ModSubmit.exe submit --metadata .\sample\update.json --github

# 4. 两份隔离身份共享一个模拟服务，第二把密钥尝试更新会被退回
$lab = Join-Path $env:TEMP ([guid]::NewGuid().ToString('N'))
.\ModSubmit.exe submit --state "$lab\A" --mock-store "$lab\peer" --metadata .\sample\sky.json --simulate approved
.\ModSubmit.exe submit --state "$lab\B" --mock-store "$lab\peer" --metadata .\sample\update.json --simulate approved
```

换机后应恢复原投稿密钥。如已遗失，请联系维护者提供作品 ID、原公钥指纹及可核验的归属材料，等待人工处理。不要公开私钥、回执或设备码。

以下命令会连接已启动的**本机 Worker**。请先放置与清单匹配的测试导出文件。`--main`、`--client` 和重复的 `--preview` 可覆盖清单，第一张图为封面。没有配套或图片时移除相应参数。

```powershell
$api = 'http://127.0.0.1:8787'
.\ModSubmit.exe submit --endpoint $api --metadata .\export.json --main .\sky.xmod --client .\sky.client.xmod --preview .\cover.png --preview .\detail.jpg
.\ModSubmit.exe status --endpoint $api
```

- `--github` 在申请挑战前发起设备登录。仅在作者主动发起后，前往 `https://github.com/login/device` 输入界面或交互终端显示的验证码。服务未配置、拒绝或取消时，去掉此项后重试。`resume` 沿用原投稿身份。离线仅模拟设备流程。
- 可点「暂停 / 取消」或按 Ctrl+C。已有编号时，使用相同端点、`--state`、清单和文件参数执行 `resume --id 编号`。没有编号时重新执行原命令。收到回执后立即加密保存，同一地址的 `status` 默认查最后一件，也能用 `--id` 指定。查件无需读取原包。
- 标准输出为单行 JSON，包含 `offline`、`id`、`status`、`reason`、`sent`、`skipped`。进度与诊断走标准错误，不应公开记录审核意见或设备码。登录需要交互终端。参数解析失败时可能只有标准错误，先看退出码。`key`、`backup`、`restore` 成功时只输出公钥指纹。
- 退出码 `0` 表示操作完成，具体进度看 `status`。`2` 表示输入、文件或密钥错误，`3` 表示网络或服务错误，`4` 表示暂停，`5` 表示已退回、过期或失败。上传完成不代表审批通过。

## 密钥与回执

默认配置目录为 `%LOCALAPPDATA%\ModSubmit\v1`。`--state 目录` 可指定独立配置，首次使用会生成新身份。Windows DPAPI 按当前用户加密保存投稿私钥和查询资料，勿放在共享或同步目录。**首次投稿前请备份。** 私钥备份为口令加密的 PKCS#8，建议长随机口令并分开保管。程序拒绝覆盖备份和已有密钥。恢复请用全新配置，之后继续使用该配置。备份只包含投稿密钥，不能恢复历史回执。

```powershell
.\ModSubmit.exe key
.\ModSubmit.exe backup --file .\author.p8
.\ModSubmit.exe restore --file .\author.p8 --state .\restored
.\ModSubmit.exe gui --state .\restored
```

本机模拟器只在应用内部处理请求，校验签名、分片与完整摘要。未完成的模拟分片加密保存在本机，成功完成后删除分片。模拟不签发审批、不发布版本，也不覆盖云端限流、过期回收、包内依赖或并发审核。测试可指定独立目录，切勿误删日常配置。源图最多 32 MiB、6400 万像素，按白底重绘为静态 JPEG，长边不超过 1920，输出不超过 4 MiB。透明度和原有元数据不会保留，请先确认图片方向。

## 构建与回归

开发需要 Windows x64、.NET 10 SDK、Visual Studio C++ 桌面工具与 Windows SDK。源码在仓库 `examples` 或转交包 `source` 中。源码中的 `*.xmod.txt` 在构建时复制为模拟包，不含游戏资源。进入项目目录执行以下命令。

```powershell
dotnet publish ModSubmit.csproj -c Release -r win-x64 -p:PublishAot=true -o .\out
.\out\ModSubmit.exe gui
# PowerShell 7，回归使用临时身份与 16 MiB 合成文件
.\Smoke.ps1 -Exe .\out\ModSubmit.exe -Work (Join-Path $env:TEMP 'ModSubmitTests')
```

直接使用 ZIP 时可在解压目录执行 `.\Smoke.ps1 -Work (Join-Path $env:TEMP 'ModSubmitTests')`。另见 [HTTP 接入说明](HTTP.md)。
