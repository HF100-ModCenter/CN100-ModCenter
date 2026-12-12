using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

static class Program
{
    public static readonly string[] Scenarios=["pending","approved","published","returned","unavailable","failed","expired","validating"];
    public static string Explain(Exception ex) => ex switch {
        InputError or ServiceError => ex.Message,
        TaskCanceledException => "请求超时，请凭编号重试。",
        OperationCanceledException => "已暂停，可使用原文件和编号继续。",
        UnauthorizedAccessException or IOException => "无法读写文件，请检查文件路径、权限、占用或备份是否已存在。",
        HttpRequestException => "连接失败，请检查服务地址与网络后重试。",
        CryptographicException => "无法读取密钥，请检查备份及口令。",
        _ => "无法处理输入或服务响应，请检查 v1 字段及数据类型。"
    };

    static string Password()
    {
        Console.Error.Write("备份口令（至少 12 位） ");
        var s=new StringBuilder();
        if (Console.IsInputRedirected) return Console.ReadLine() ?? "";
        while(true)
        {
            var k=Console.ReadKey(true);
            if (k.Key==ConsoleKey.Enter) break;
            if (k.Key==ConsoleKey.Backspace && s.Length>0) s.Length--;
            if (!char.IsControl(k.KeyChar)) s.Append(k.KeyChar);
        }
        Console.Error.WriteLine();
        return s.ToString();
    }

    [STAThread]
    static int Main(string[] args)
    {
        Console.OutputEncoding=new UTF8Encoding(false);
        try { return Run(args); }
        catch (Exception ex) { Console.Error.WriteLine(Explain(ex)); return 2; }
    }

    static int Run(string[] args)
    {
        string action=args.FirstOrDefault() ?? "gui";
        if (action is "help" or "--help" or "-h")
        {
            Console.WriteLine("""
                ModSubmit gui [--metadata FILE]
                ModSubmit submit --metadata FILE [--main PATH] [--client PATH] [--preview PATH ...] [--github] [--pause-after N]
                ModSubmit resume --id ID --metadata FILE [same file options]
                ModSubmit status [--id ID]
                ModSubmit key | backup --file PATH | restore --file PATH
                Options: --state DIR   --endpoint https://HOST   --simulate pending|approved|published|returned|unavailable
                Offline CLI testing only: --mock-store DIR
                Default: offline, no account. Use --help or README.md for details.
                """);
            return 0;
        }
        var options=new Dictionary<string,string>();
        var previews=new List<string>();
        for (int i=1;i<args.Length;i++)
        {
            var name=args[i];
            if (name=="--github") { options[name]="1"; continue; }
            if (name is not ("--metadata" or "--main" or "--client" or "--preview" or "--state" or "--id" or
                "--endpoint" or "--file" or "--simulate" or "--mock-store" or "--pause-after") || ++i==args.Length)
                throw new InputError("参数错误，请查看 --help。");
            if (name=="--preview") previews.Add(Path.GetFullPath(args[i]));
            else options.Add(name,args[i]);
        }
        string Opt(string name,string fallback="") => options.GetValueOrDefault("--"+name,fallback);
        string Need(string name) => Opt(name).Length>0 ? Opt(name) : throw new InputError("请指定 --"+name);
        string endpoint=Opt("endpoint"), scenario=Opt("simulate","pending");
        if (!Scenarios.Contains(scenario) || endpoint!="" && Opt("simulate")!="")
            throw new InputError("模拟选项只适用于离线模式，请检查 --simulate。");
        var vault=new Vault(Opt("state",Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "ModSubmit","v1")));
        if (action=="restore") vault.Restore(Need("file"),Password());
        if (action=="backup")
        {
            var file=Need("file");
            var pass=Password();
            if(pass!=Password()) throw new InputError("两次输入的口令不一致。");
            vault.Backup(file,pass);
        }
        if (action is "key" or "restore" or "backup")
        {
            using var key=vault.Author();
            Console.WriteLine(Vault.Hash(key.ExportSubjectPublicKeyInfo()));
            return 0;
        }
        if (action is not ("submit" or "status" or "resume" or "gui")) throw new InputError("未知命令，请查看 --help。");
        Export data=action=="status" || (action=="gui" && Opt("metadata")=="") ? new Export() : Export.Load(Need("metadata"));
        if (Opt("main")!="") data.MainFile=Path.GetFullPath(Opt("main"));
        if (Opt("client")!="") data.ClientFile=Path.GetFullPath(Opt("client"));
        if (previews.Count!=0) data.Previews=previews.ToArray();
        if (action=="gui") return Desktop.Show(vault,data,endpoint,scenario);
        if (Opt("mock-store")!="" && endpoint!="") throw new InputError("--mock-store 仅用于离线测试。");
        if (action=="submit" && Opt("github")!="" && endpoint!="" && Console.IsErrorRedirected)
            throw new InputError("设备登录须在交互终端查看验证码，请勿重定向标准错误。");
        using var client=new Submission(vault,endpoint,scenario,Console.Error.WriteLine,
            Opt("mock-store")=="" ? null : new Vault(Opt("mock-store")));
        using var stop=new CancellationTokenSource();
        Console.CancelKeyPress+=(_,e)=>{ e.Cancel=true; stop.Cancel(); };
        JsonObject result;
        int code;
        try
        {
            if (action=="status") result=client.Status(Opt("id",client.Latest()),stop.Token).GetAwaiter().GetResult();
            else
            {
                if (!int.TryParse(Opt("pause-after","0"),out var pause) || pause<0) throw new InputError("分片数无效。");
                result=client.Upload(data,Opt("github")!="",Console.Error.WriteLine,stop.Token,
                    action=="resume" ? Need("id") : null,pause).GetAwaiter().GetResult();
            }
            code=result.Text("status") is "returned" or "failed" or "expired" ? 5 : 0;
        }
        catch (Exception ex)
        {
            code=stop.IsCancellationRequested || ex is OperationCanceledException and not TaskCanceledException ? 4 :
                ex is ServiceError or HttpRequestException or TaskCanceledException ? 3 : 2;
            Console.Error.WriteLine(code==4 ? "已暂停。" : Explain(ex));
            result=new JsonObject { ["status"]=code==4 ? "paused" : "error" };
        }
        Console.WriteLine(new JsonObject { ["offline"]=client.Offline,["id"]=client.Id,["status"]=result.Text("status"),
            ["reason"]=(string?)result["reason"],["sent"]=client.Sent,["skipped"]=client.Skipped }.ToJsonString());
        return code;
    }
}
