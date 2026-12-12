# 本地 XMOD 审阅适配器

此工具仅供维护者使用，复用现有的包解析器。需要 .NET 10 SDK 和在本机可信构建的、包含 ModDistribution 和签名支持的 DNF100.Launcher.Core.dll。本仓库不再分发该解析器。请勿用投稿附件提供的解析器或可执行文件构建。

```powershell
dotnet build tools/inspector/Inspector.csproj -c Release -p:LauncherCorePath="完整路径/DNF100.Launcher.Core.dll"
./tools/inspector/bin/Release/net10.0/Inspector.exe "待审目录/main.xmod"
```

主包声明配套时，将配套文件放在同一目录并命名为 main.client.xmod。审阅目录只存放单个作品，不放入可执行工具目录。适配器读取清单、资源摘要与包内签名，并检查配套关系。成功输出一行 JSON，失败返回非零退出码。不会运行投稿中的扩展，也不代表已经通过审批或游戏兼容性测试。
