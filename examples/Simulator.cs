using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

// In-process HTTP peer. All state stays in the selected local profile.
sealed class Simulator(Vault vault,string scenario) : HttpMessageHandler
{
    static string Random() => Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(24));
    static HttpResponseMessage Reply(JsonObject value,int status=200) => new((HttpStatusCode)status)
        { Content=new StringContent(value.ToJsonString(),Encoding.UTF8,"application/json") };
    static HttpResponseMessage Error(string code,int status=400) => Reply(new JsonObject {["code"]=code},status);

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,CancellationToken ct)
    {
        if (scenario=="unavailable") return Error("offline_unavailable",503);
        var route=request.RequestUri!.AbsolutePath.Split('/');
        var body=request.Content==null ? [] : await request.Content.ReadAsByteArrayAsync(ct);
        if (route[2]=="github")
            return route[3]=="device" ?
                Reply(new JsonObject { ["device"]="demo",["userCode"]="DEMO",["interval"]=1,["expiresIn"]=90,
                    ["verificationUri"]="https://github.com/login/device" }) :
                Reply(new JsonObject { ["status"]="verified",["login"]="demo-user",["githubId"]=1,["ticket"]="demo-ticket" });
        if (route[2]=="challenges")
        {
            var challenge=Random();
            var reply=new JsonObject { ["challenge"]=challenge,["expiresAt"]=DateTime.UtcNow.AddMinutes(5).ToString("O"),
                ["partSize"]=16777216,["githubEnabled"]=true };
            vault.Save("challenge-"+challenge,reply);
            return Reply(reply);
        }
        if (route.Length==3)
        {
            var envelope=JsonNode.Parse(body)!;
            byte[] bytes=Convert.FromBase64String(envelope.Text("payloadBase64"));
            var spki=Convert.FromBase64String(envelope.Text("publicKeyBase64"));
            var signature=Convert.FromBase64String(envelope.Text("signatureBase64"));
            using var key=ECDsa.Create();
            key.ImportSubjectPublicKeyInfo(spki,out _);
            byte[] signed=[.."CN100/submit/v1\0"u8,..bytes];
            if (key.KeySize!=256 || !key.VerifyData(signed,signature,HashAlgorithmName.SHA256,
                DSASignatureFormat.IeeeP1363FixedFieldConcatenation)) return Error("invalid_signature");
            var payload=JsonNode.Parse(bytes)!;
            if ((payload["githubId"]!=null) != request.Headers.Contains("X-GitHub-Ticket")) return Error("invalid_identity");
            var challengeKey="challenge-"+payload.Text("challenge");
            var challenge=vault.Read(challengeKey);
            if(challenge==null || DateTimeOffset.Parse(challenge.Text("expiresAt"))<=DateTimeOffset.UtcNow)
                return Error("challenge_expired");
            if(challenge["created"]!=null)
                return challenge.Text("digest")==Vault.Hash(body) ? Reply(challenge["created"]!.AsObject()) : Error("challenge_used");
            var created=new JsonObject { ["id"]=Guid.NewGuid().ToString(),["receipt"]=Random(),
                ["partSize"]=16777216,["status"]="uploading" };
            var state=created.DeepClone().AsObject();
            state["payload"]=payload;
            state["parts"]=new JsonObject();
            state["owner"]=Vault.Hash(spki);
            vault.Save("mock-"+state.Text("id"),state);
            challenge["created"]=created;
            challenge["digest"]=Vault.Hash(body);
            vault.Save(challengeKey,challenge);
            return Reply(created,201);
        }
        string id=route[3];
        var session=vault.Read("mock-"+id);
        if (session==null || request.Headers.Authorization?.Parameter!=session.Text("receipt")) return Error("invalid_receipt",403);
        var parts=session["parts"]!.AsObject();
        var meta=session["payload"]!;
        var files=meta["files"]!.AsArray();
        int size=(int)session["partSize"]!;
        string Part(string role,int index) => $"sim-{id}-{role}-{index}";
        if (route.Length>4 && session.Text("status")=="uploading")
        {
            if(route[4]=="files")
            {
                string role=route[5];
                int n=int.Parse(route[7]);
                var file=files.Single(f=>f!.Text("role")==role)!;
                if (n<1 || body.Length!=Math.Min(size,(long)file["size"]!-(n-1L)*size)) return Error("size_mismatch");
                vault.Save(Part(role,n),new JsonObject {["bytes"]=Convert.ToBase64String(body)});
                var uploaded=(parts[role] ??= new JsonArray()).AsArray();
                if (!uploaded.Any(v=>(int)v! ==n)) uploaded.Add((JsonNode)n);
                vault.Save("mock-"+id,session);
                return new HttpResponseMessage(HttpStatusCode.NoContent);
            }
            foreach (var file in files)
            {
                using var hash=IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
                for (int i=0;i*size<(long)file!["size"]!;i++)
                {
                    ct.ThrowIfCancellationRequested();
                    var part=vault.Read(Part(file.Text("role"),i+1));
                    if (part==null) return Error("missing_part");
                    hash.AppendData(Convert.FromBase64String(part.Text("bytes")));
                }
                if(Convert.ToHexStringLower(hash.GetHashAndReset())!=file.Text("sha256")) return Error("hash_mismatch");
            }
            var ownerKey="owner-"+Vault.Token(meta.Text("modId"));
            var owner=vault.Read(ownerKey);
            if (owner!=null && owner.Text("owner")!=session.Text("owner"))
            {
                session["status"]="returned";
                session["reason"]="投稿密钥与原作者不一致。请恢复备份或联系维护者申诉。";
            }
            else
            {
                session["status"]=scenario;
                if (scenario=="returned") session["reason"]="演示退回，请补充作品说明并重新投稿。";
                if (scenario is "approved" or "published")
                    vault.Save(ownerKey,new JsonObject { ["owner"]=session.Text("owner") });
            }
            vault.Save("mock-"+id,session);
            foreach (var file in files)
                for(int n=1;(n-1L)*size<(long)file!["size"]!;n++)
                    File.Delete(vault.Location(Part(file.Text("role"),n)));
        }
        return Reply(new JsonObject { ["id"]=id, ["status"]=session.Text("status"),
            ["parts"]=parts.DeepClone(),["reason"]=(string?)session["reason"] });
    }
}
