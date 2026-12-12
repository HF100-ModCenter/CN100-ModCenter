using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Text.Json.Nodes;
using static Native;

static class Desktop
{
    const string Title="MOD 中心   /   作者投稿", ClassName="ModSubmit.V1";
    const string Package="XMOD 包\0*.xmod\0\0", Pictures="静态图片\0*.jpg;*.jpeg;*.png\0\0";
    const uint Ink=0x473426, Teal=0x756007, Muted=0x807063;
    const int Submit=101, Pause=102, Resume=103, Check=104, Copy=105, Load=106, Main=107, Client=108,
        Add=109, Clear=110, Backup=111, Restore=112, Fingerprint=113, Sample=114;
    const uint Dispatch=0x8001;
    static readonly Dictionary<string,nint> inputs=new();
    static readonly Dictionary<int,nint> buttons=new();
    static readonly Dictionary<nint,uint> labels=new();
    static readonly ConcurrentQueue<Action> actions=new();
    static nint window,normal,bold,large,small,white,tint,teal,pressed,github,mode,info,images,device;
    static Vault vault=null!;
    static string[] previews=[];
    static CancellationTokenSource? running;
    static nint Font(int height,int weight=400) => CreateFontW(-height,0,0,0,weight,0,0,0,1,0,0,5,0,"Microsoft YaHei UI");

    public static unsafe int Show(Vault profile,Export data,string endpoint,string scenario)
    {
        Detach();
        vault=profile;
        white=CreateSolidBrush(0xffffff);
        tint=CreateSolidBrush(0xf5f3ec);
        teal=CreateSolidBrush(Teal);
        pressed=CreateSolidBrush(0x5e4c07);
        normal=Font(15); bold=Font(16,650); large=Font(24,700); small=Font(13);
        fixed(char* name=ClassName)
        {
            WindowClass wc=new() {proc=&Proc,name=name,background=white,cursor=LoadCursorW(0,32512)};
            if(RegisterClassW(ref wc)==0) throw new InputError("窗口初始化失败。");
        }
        const uint style=0x00ca0000;
        Rect rect=new(0,0,960,646);
        AdjustWindowRect(ref rect,style,false);
        int w=rect.right-rect.left,h=rect.bottom-rect.top;
        window=CreateWindowExW(0,ClassName,Title,style,Math.Max(0,(GetSystemMetrics(0)-w)/2),
            Math.Max(0,(GetSystemMetrics(1)-h)/2),w,h,0,0,0,0);
        if(window==0) throw new InputError("无法打开投稿窗口。");
        Layout();
        Fill(data);
        Set("endpoint",endpoint);
        SendMessageW(mode,0x14e,Array.IndexOf(Program.Scenarios,scenario),0);
        UpdateEndpoint();
        ShowWindow(window,5);
        while(GetMessageW(out var msg,0,0,0)>0)
        {
            if(IsDialogMessageW(window,ref msg)) continue;
            TranslateMessage(ref msg);
            DispatchMessageW(ref msg);
        }
        foreach(var obj in new[]{normal,bold,large,small,tint,white,teal,pressed}) DeleteObject(obj);
        return 0;
    }

    static nint Control(string cls,string text,int x,int y,int w,int h,uint style=0,int id=0,nint font=0)
    {
        var item=CreateWindowExW(0,cls,text,0x50000000|style,x,y,w,h,window,id,0,0);
        if(item==0) throw new InputError("无法初始化窗口控件。");
        SendMessageW(item,0x30,font==0 ? normal : font,1);
        return item;
    }
    static nint Label(string text,int x,int y,int w,nint font=0,uint color=Ink,int height=24)
    {
        var item=Control("STATIC",text,x,y,w,height,0x80,font:font);
        labels[item]=color;
        return item;
    }
    static void Button(int id,string label,int x,int y,int w,int h=30)
        => buttons[id]=Control("BUTTON",label,x,y,w,h,0x1000b,id);
    static void Edit(string key,string caption,int x,int y,int w,int height=27,bool secret=false)
    {
        if(caption!="") Label(caption,x,y,w,small,Muted,19);
        var box=Control("EDIT","",x,y+(caption=="" ? 0 : 21),w,height,
            0x810000u | (height>30 ? 0x200044u : 0x80u) | (secret ? 32u : 0u));
        SendMessageW(box,0xd3,3,0x60006);
        inputs[key]=box;
    }
    static void Layout()
    {
        Label("MOD 中心",26,18,137,large,Teal,37);
        Label("作者投稿   /   v1",169,27,220,normal,Muted);
        Button(Sample,"载入示例",684,19,112);
        Button(Load,"导入导出清单",806,19,127);
        Label("01    公开信息",26,71,320,bold,Teal);
        Edit("name","作品名称",26,105,245);
        Edit("author","作者署名  ·  必填",285,105,195);
        Edit("modId","MOD ID",26,165,188);
        Edit("version","版本",228,165,120);
        Edit("category","分类",362,165,118);
        Edit("description","作品说明",26,225,454,64);
        Edit("notes","更新内容",26,322,454,50);
        Edit("dependencies","依赖 ID  ·  逗号分隔",26,404,220);
        Edit("conflicts","冲突 ID  ·  逗号分隔",260,404,220);
        Label("03    投稿密钥",26,476,170,bold,Teal);
        Button(Fingerprint,"查看指纹",367,471,113);
        Edit("pass","备份口令  ·  至少 12 位",26,511,220,27,true);
        Edit("confirm","再次输入  ·  仅备份时",260,511,220,27,true);
        Button(Backup,"加密备份",26,571,115);
        Button(Restore,"恢复密钥",151,571,115);
        Label("请单独保管备份及口令。",280,578,206,small,Muted);
        Label("02    导出文件",514,71,250,bold,Teal);
        Edit("main","主包  ·  .xmod",514,105,326);
        Button(Main,"选择",850,125,83);
        Edit("client","配套包  ·  按需添加 .client.xmod",514,165,326);
        Button(Client,"选择",850,185,83);
        images=Label("",514,230,265,small,Muted,42);
        Button(Add,"加图",784,226,70);
        Button(Clear,"清空",863,226,70);
        Label("04    提交与查件",514,275,180,bold,Teal);
        github=Control("BUTTON","关联 GitHub（可选）",743,273,190,27,0x10003);
        Edit("endpoint","服务根地址  ·  留空为离线模拟",514,310,272);
        Label("模拟结果",796,310,137,small,Muted,19);
        mode=Control("COMBOBOX","",796,331,137,221,0x210003);
        foreach(var item in new[]{"待审核","已批准","已发布","退回","服务不可用","失败","过期","校验中"})
            SendText(mode,0x143,0,item);
        Edit("id","投稿编号  ·  私密回执自动保存在本机",514,369,419);
        Button(Check,"查询进度",514,428,103);
        Button(Copy,"复制私密回执",627,428,135);
        Button(Resume,"断点续传",772,428,161);
        info=Label("",514,472,419,normal,Teal,56);
        device=Label("",514,530,419,small,Muted,36);
        Button(Submit,"确认投稿",514,571,293,39);
        Button(Pause,"暂停 / 取消",817,571,116,39);
        EnableWindow(buttons[Pause],false);
        Label("署名与包内信息可能公开。请在导出前检查隐私和分发权限，投稿密钥仅用于维护作品。",26,618,900,small,Muted);
    }

    static string Get(string key) => Text(inputs[key]);
    static void Set(string key,string text) => SetWindowTextW(inputs[key],text);
    static void Report(string text) => SetWindowTextW(info,text);
    static void Fill(Export data)
    {
        foreach(var key in Export.TextFields) Set(key,(string?)data.Meta[key] ?? (key=="category" ? "其他" : ""));
        foreach(var key in new[]{"dependencies","conflicts"})
            Set(key,string.Join(", ",data.Meta[key]?.AsArray().Select(v=>(string?)v) ?? []));
        Set("main",data.MainFile); Set("client",data.ClientFile);
        previews=data.Previews;
        RefreshImages();
    }
    static Export Collect()
    {
        var data=new Export {MainFile=Get("main"),ClientFile=Get("client"),Previews=previews};
        foreach(var key in Export.TextFields) data.Meta[key]=Get(key);
        foreach(var key in new[]{"dependencies","conflicts"}) data.Meta[key]=Fields.Strings(Fields.List(Get(key)));
        return data;
    }
    static void RefreshImages() => SetWindowTextW(images,previews.Length==0 ? "预览图  0 / 4   ·   可不添加\r\n首图用作封面，支持 PNG 与 JPEG" :
        $"预览图  {previews.Length} / 4\r\n封面   {Path.GetFileName(previews[0])}");
    static string Scenario() => Program.Scenarios[Math.Max(0,(int)SendMessageW(mode,0x147,0,0))];
    static void UpdateEndpoint()
    {
        if(info==0 || running!=null) return;
        bool local=string.IsNullOrWhiteSpace(Get("endpoint"));
        EnableWindow(mode,local);
        SetWindowTextW(buttons[Submit],local ? "预览并模拟投稿" : "预览并提交");
        Report(local ? "离线演示   ·   文件只保留在本机" : "联网投稿   ·   仅向可信服务提交");
        try { using var client=new Submission(vault,Get("endpoint"),Scenario(),Report); Set("id",client.Latest()); }
        catch { Set("id",""); }
    }
    static bool Confirm(string question) => MessageBoxW(window,question,Title,0x124)==6;

    static void Click(int command)
    {
        if(command==Pause) { running?.Cancel(); return; }
        if(running!=null) return;
        switch(command)
        {
            case Main: case Client:
                if(Choose(window,Package) is string path) Set(command==Main?"main":"client",path);
                break;
            case Add:
                if(previews.Length>=4) throw new InputError("最多添加四张图。");
                if(Choose(window,Pictures) is string image) previews=[..previews,image];
                RefreshImages(); break;
            case Clear: previews=[]; RefreshImages(); break;
            case Sample:
                Fill(Export.Load(Path.Combine(AppContext.BaseDirectory,"sample","sky.json")));
                Set("endpoint",""); UpdateEndpoint(); break;
            case Load:
                if(Choose(window,"导出清单\0*.json\0\0") is string file) Fill(Export.Load(file));
                break;
            case Fingerprint:
                using(var key=vault.Author()) MessageBoxW(window,Vault.Hash(key.ExportSubjectPublicKeyInfo()),"投稿公钥 SHA-256",0);
                break;
            case Backup: case Restore:
                if(command==Backup && Get("pass")!=Get("confirm")) throw new InputError("两次输入的口令不一致。");
                if(Choose(window,"加密密钥\0*.p8\0\0",command==Backup) is string target)
                {
                    try
                    {
                        if(command==Backup) vault.Backup(target,Get("pass")); else vault.Restore(target,Get("pass"));
                        Report(command==Backup ? "已生成加密备份，请妥善保管。" : "已恢复投稿密钥。");
                    }
                    finally { Set("pass",""); Set("confirm",""); }
                }
                break;
            case Copy:
                if(Confirm("回执可以访问本次投稿状态。剪贴板可能被同步，确认复制？"))
                {
                    using var client=new Submission(vault,Get("endpoint"),Scenario(),Report);
                    var saved=client.Saved(Get("id"));
                    var hidden=Control("EDIT",saved.Text("receipt"),-5,-5,1,1);
                    SendMessageW(hidden,0xb1,0,-1);
                    SendMessageW(hidden,0x301,0,0);
                    DestroyWindow(hidden);
                    Report("回执已复制。请勿公开分享。");
                }
                break;
            case Submit: case Resume: case Check: Begin(command); break;
        }
    }

    static void Post(Action action)
    {
        actions.Enqueue(action);
        PostMessageW(window,Dispatch,0,0);
    }
    static void Busy(bool active)
    {
        foreach(var item in inputs.Values) EnableWindow(item,!active);
        foreach(var pair in buttons) EnableWindow(pair.Value,pair.Key==Pause ? active : !active);
        EnableWindow(github,!active);
        EnableWindow(mode,!active && string.IsNullOrWhiteSpace(Get("endpoint")));
        SetWindowTextW(device,"");
    }
    static void Begin(int command)
    {
        var data=Collect();
        string endpoint=Get("endpoint"), id=Get("id"), scenario=Scenario();
        bool attach=SendMessageW(github,0xf0,0,0)==1;
        if(command!=Submit && !Fields.Identifier(id,128)) throw new InputError("请填写投稿编号。");
        if(command!=Check)
        {
            data.Validate();
            string target=string.IsNullOrWhiteSpace(endpoint) ? "离线模拟" : Submission.CheckUrl(endpoint).AbsoluteUri;
            string files=string.Join("\n",new[]{data.MainFile,data.ClientFile}.Concat(data.Previews).Where(p=>p.Length>0));
            string account=command==Resume ? "沿用原投稿身份" : attach ? "关联 GitHub 公开账号" : "免登录";
            string preview=$"{target}   ·   {account}\n\n{Get("name")}  {Get("version")}  /  {Get("modId")}  /  {Get("category")}\n"+
                $"作者   {Get("author")}\n说明   {Get("description")}\n更新   {Get("notes")}\n"+
                $"依赖   {Get("dependencies")}\n冲突   {Get("conflicts")}\n\n{files}\n\n"+
                "请检查原包内的作者与个人信息。公开审核摘要可包含编号、版本、大小和摘要。确认继续？";
            if(!Confirm(preview)) return;
        }
        running=new();
        var ct=running.Token;
        Busy(true);
        Report("正在处理…");
        _=Task.Run(async ()=>
        {
            Submission? client=null;
            string message;
            try
            {
                client=new Submission(vault,endpoint,scenario,s=>Post(()=>Report(s)));
                var result=command==Check ? await client.Status(id,ct) : await client.Upload(data,attach,
                    s=>Post(()=>SetWindowTextW(device,s)),ct,command==Resume?id:null);
                var status=result.Text("status") switch {
                    "uploading"=>"上传中", "validating"=>"校验中", "pending"=>"等待审核", "approved"=>"已批准，待发布",
                    "published"=>"已发布", "returned"=>"已退回", "expired"=>"已过期", "failed"=>"失败", _=>"未知状态" };
                var reason=(string?)result["reason"];
                message=(client.Offline?"模拟结果   ·   ":"投稿状态   ·   ")+status;
                if(!string.IsNullOrEmpty(reason)) Post(()=>MessageBoxW(window,reason,"审核说明",0));
            }
            catch(Exception ex)
            {
                message=ct.IsCancellationRequested ? "已暂停。可凭编号续传，登录可取消勾选。" : Program.Explain(ex);
                if(attach && client?.Id==null) message+=" 可取消勾选后免登录重试。";
            }
            finally { client?.Dispose(); }
            Post(()=>
            {
                running.Dispose(); running=null;
                Busy(false);
                if(client?.Id!=null) Set("id",client.Id);
                Report(message);
            });
        });
    }

    [UnmanagedCallersOnly(CallConvs=[typeof(System.Runtime.CompilerServices.CallConvStdcall)])]
    static unsafe nint Proc(nint h,uint msg,nint w,nint l)
    {
        try
        {
            switch(msg)
            {
                case 0x111:
                    if(inputs.TryGetValue("endpoint",out var addr) && l==addr && (w>>16)==0x300) UpdateEndpoint();
                    else if((w>>16)==0 && buttons.ContainsKey((int)w)) Click((int)w);
                    return 0;
                case Dispatch: while(actions.TryDequeue(out var a)) a(); return 0;
                case 0x138:
                    SetBkMode(w,1); SetTextColor(w,labels.GetValueOrDefault(l,Ink)); return white;
                case 0x2b:
                    var b=*(DrawItem*)l;
                    bool primary=b.id==Submit, disabled=(b.state&4)!=0;
                    FillRect(b.dc,ref b.bounds,disabled?tint:(b.state&1)!=0?pressed:primary?teal:tint);
                    SetBkMode(b.dc,1);
                    SetTextColor(b.dc,disabled?Muted:primary || (b.state&1)!=0?0xffffff:Ink);
                    var old=SelectObject(b.dc,primary?bold:normal);
                    DrawTextW(b.dc,Text(b.window),-1,ref b.bounds,0x25);
                    SelectObject(b.dc,old);
                    if((b.state&16)!=0) DrawFocusRect(b.dc,ref b.bounds);
                    return 1;
                case 0x10 when running!=null: running.Cancel(); Report("正在暂停，请稍后关闭。"); return 0;
                case 2: PostQuitMessage(0); return 0;
            }
        }
        catch(Exception ex) { MessageBoxW(h,Program.Explain(ex),Title,0x30); return 0; }
        return DefWindowProcW(h,msg,w,l);
    }
}
