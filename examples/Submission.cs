using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

sealed class Submission : IDisposable
{
    readonly Vault vault;
    readonly HttpClient http;
    readonly Action<string> report;
    readonly string scope;
    public readonly bool Offline;
    public readonly string Endpoint;
    public string? Id { get; private set; }
    public int Skipped { get; private set; }
    public int Sent { get; private set; }

    public Submission(Vault vault, string endpoint, string scenario, Action<string> report, Vault? mockStore=null)
    {
        this.vault = vault;
        this.report = report;
        Offline = string.IsNullOrWhiteSpace(endpoint);
        Endpoint = Offline ? "offline" : CheckUrl(endpoint).AbsoluteUri;
        scope = Vault.Token(Offline ? Endpoint+":"+ (mockStore ?? vault).Root : Endpoint)[..24] + "-";
        http = new HttpClient(Offline ? new Simulator(mockStore ?? vault,scenario) :
            new HttpClientHandler { AllowAutoRedirect=false, UseCookies=false })
        {
            BaseAddress = new Uri(Offline ? "https://offline.invalid/" : Endpoint),
            MaxResponseContentBufferSize=1024*1024, Timeout=TimeSpan.FromMinutes(3)
        };
    }

    public static Uri CheckUrl(string endpoint)
    {
        if (!Uri.TryCreate(endpoint.Trim(), UriKind.Absolute, out var uri) ||
            !(uri.Scheme=="https" || (uri.Scheme=="http" && uri.IsLoopback)) ||
            uri.UserInfo.Length>0 || uri.Query.Length>0 || uri.Fragment.Length>0 || uri.AbsolutePath!="/")
            throw new InputError("服务地址须为 HTTPS 根地址，本机可用 http://127.0.0.1:端口。");
        return uri;
    }

    public void Dispose() => http.Dispose();

    async Task<JsonObject> Request(HttpMethod method, string path, CancellationToken ct, JsonObject? json=null,
        string? receipt=null, string? ticket=null, HttpContent? binary=null)
    {
        using var request = new HttpRequestMessage(method,"v1/"+path);
        if (receipt!=null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer",receipt);
        if (ticket!=null) request.Headers.Add("X-GitHub-Ticket",ticket);
        if (binary!=null)
        {
            request.Content=binary;
            binary.Headers.ContentType=new MediaTypeHeaderValue("application/octet-stream");
        }
        else if (method==HttpMethod.Post)
            request.Content=new StringContent(json?.ToJsonString() ?? "{}",Encoding.UTF8,"application/json");
        using var reply=await http.SendAsync(request,ct);
        var bytes=await reply.Content.ReadAsByteArrayAsync(ct);
        if (!reply.IsSuccessStatusCode)
        {
            // Do not echo arbitrary response bodies or headers with credentials.
            string code="";
            try { code=(string?)JsonNode.Parse(bytes)?["code"] ?? ""; } catch { }
            if (!Fields.Identifier(code,48)) code="request_error";
            throw new ServiceError($"HTTP {(int)reply.StatusCode} · {code}");
        }
        return bytes.Length==0 ? new JsonObject() : JsonNode.Parse(bytes)!.AsObject();
    }

    async Task<JsonObject> Login(Action<string> device, CancellationToken ct)
    {
        var start=await Request(HttpMethod.Post,"github/device",ct);
        if (start.Text("verificationUri")!="https://github.com/login/device")
            throw new ServiceError("GitHub 设备登录地址无效。");
        var end=DateTimeOffset.UtcNow.AddSeconds(Math.Clamp((int)start["expiresIn"]!,1,1800));
        var interval=(int)start["interval"]!;
        device(Offline ? "离线模拟 GitHub 登录，无需输入验证码。" :
            $"请访问 https://github.com/login/device 输入 {start.Text("userCode")}。只关联公开账号。");
        while (DateTimeOffset.UtcNow<end)
        {
            await Task.Delay(TimeSpan.FromSeconds(Math.Clamp(interval,1,60)),ct);
            if (DateTimeOffset.UtcNow>=end) break;
            var poll=await Request(HttpMethod.Post,"github/poll",ct,new JsonObject{["device"]=start.Text("device")});
            if (poll.Text("status")=="verified" && (long)poll["githubId"]! is >0 and <=9007199254740991)
            {
                report("已关联 GitHub @"+poll.Text("login"));
                return poll;
            }
            if (poll.Text("status")!="pending") break;
            interval=(int?)poll["interval"] ?? interval;
        }
        throw new ServiceError("登录已过期。可以关闭 GitHub 选项后免登录投稿。");
    }

    static JsonObject Sign(ECDsa key, JsonObject payload)
    {
        var bytes=Encoding.UTF8.GetBytes(payload.ToJsonString());
        byte[] signed=[.."CN100/submit/v1\0"u8,..bytes];
        var signature=key.SignData(signed,HashAlgorithmName.SHA256,DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
        return new JsonObject {
            ["publicKeyBase64"]=Convert.ToBase64String(key.ExportSubjectPublicKeyInfo()),
            ["payloadBase64"]=Convert.ToBase64String(bytes),
            ["signatureBase64"]=Convert.ToBase64String(signature)
        };
    }

    string Record(string id)
    {
        if (!Fields.Identifier(id,128)) throw new InputError("投稿编号无效。");
        return scope+Vault.Token(id);
    }

    public string Latest() => (string?)vault.Read(scope+"latest")?["id"] ?? "";
    public JsonObject Saved(string id) => vault.Read(Record(id)) ?? throw new InputError("该地址和本机配置下没有对应的回执。");

    public async Task<JsonObject> Status(string id, CancellationToken ct)
    {
        var result=await Request(HttpMethod.Get,"submissions/"+id,ct,receipt:Saved(id).Text("receipt"));
        if (result.Text("id")!=id) throw new ServiceError("投稿编号与回执不一致。");
        Id=id;
        return result;
    }

    public async Task<JsonObject> Upload(Export export, bool github, Action<string> device, CancellationToken ct,
        string? resume=null, int pauseAfter=0)
    {
        report("正在核对文件与 SHA-256…");
        using var files=new Bundle();
        await files.Prepare(export,ct);
        var payload=export.Meta.DeepClone().AsObject();
        payload["files"]=files.Files;
        payload["schema"]=1;
        var digest=Vault.Token(payload.ToJsonString());
        JsonObject record;
        if (!string.IsNullOrEmpty(resume))
        {
            record=Saved(resume);
            if (digest!=record.Text("digest")) throw new InputError("文件或元数据与原投稿不一致，不能续传。");
        }
        else
        {
            using var key=vault.Author();
            var account=github ? await Login(device,ct) : null;
            if (account!=null) payload["githubId"]=(long)account["githubId"]!;
            var pending=scope+Vault.Token(digest+":"+Vault.Hash(key.ExportSubjectPublicKeyInfo())+":"+(long?)account?["githubId"]);
            var draft=vault.Read(pending);
            if (draft?["envelope"]==null || DateTimeOffset.Parse(draft.Text("expiresAt"))<=DateTimeOffset.UtcNow)
            {
                var challenge=await Request(HttpMethod.Post,"challenges",ct);
                payload["requestId"]=Guid.NewGuid().ToString();
                payload["challenge"]=challenge.Text("challenge");
                draft=new JsonObject { ["envelope"]=Sign(key,payload), ["expiresAt"]=challenge.Text("expiresAt"),
                    ["ticket"]=(string?)account?["ticket"] };
                vault.Save(pending,draft);
            }
            // A lost 201 must be retried with the original ticket as well as the original bytes.
            try
            {
                record=await Request(HttpMethod.Post,"submissions",ct,draft["envelope"]!.AsObject(),ticket:(string?)draft["ticket"]);
            }
            catch (ServiceError e) when (e.Message.EndsWith("challenge_invalid") || e.Message.EndsWith("ticket_invalid"))
            {
                vault.Save(pending,new JsonObject());
                throw;
            }
            record["digest"]=digest;
            vault.Save(Record(record.Text("id")),record);
            vault.Save(scope+"latest",new JsonObject {["id"]=record.Text("id")});
            vault.Save(pending,new JsonObject());
        }
        Id=record.Text("id");
        report("投稿编号 "+Id);
        var status=await Status(Id,ct);
        if (status.Text("status")!="uploading") return status;
        var size=(int)record["partSize"]!;
        if (size is <1 or >67108864) throw new ServiceError("不支持该服务的分片大小。");
        var buffer=new byte[(int)Math.Min(size,files.Sources.Max(f=>f.Length))];
        long total=files.Sources.Sum(f=>f.Length), done=0;
        var route="submissions/"+Id;
        for(int i=0;i<files.Sources.Count;i++)
        {
            var source=files.Sources[i];
            var role=files.Files[i]!.Text("role");
            var sent=status["parts"]?[role]?.AsArray().Select(p=>(int)p!).ToHashSet() ?? [];
            int n=0;
            for(long offset=0;offset<source.Length;offset+=size)
            {
                ct.ThrowIfCancellationRequested();
                int count=(int)Math.Min(size,source.Length-offset);
                if (sent.Contains(++n)) Skipped++;
                else
                {
                    source.Position=offset;
                    await source.ReadExactlyAsync(buffer.AsMemory(0,count),ct);
                    await Request(HttpMethod.Put,$"{route}/files/{role}/parts/{n}",ct,
                        receipt:record.Text("receipt"),binary:new ByteArrayContent(buffer,0,count));
                    Sent++;
                }
                done+=count;
                report($"上传 {done*100/total}%   ·   {role}   ·   第 {n} 片");
                if (pauseAfter>0 && Sent>=pauseAfter) throw new OperationCanceledException();
            }
        }
        return await Request(HttpMethod.Post,route+"/complete",ct,receipt:record.Text("receipt"));
    }
}
