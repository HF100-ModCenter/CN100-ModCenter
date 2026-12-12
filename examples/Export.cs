using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

sealed class InputError(string message) : Exception(message);
sealed class ServiceError(string message) : Exception(message);

static class Fields
{
    public static string Text(this JsonNode node, string name) =>
        node[name]?.GetValue<string>() ?? throw new InputError($"缺少字段 {name}。");

    public static bool Identifier(string? value, int max) => value?.Length <= max &&
        Regex.IsMatch(value, @"\A[a-zA-Z0-9][a-zA-Z0-9._-]*\z", RegexOptions.CultureInvariant);

    public static string[] List(string value) => value.Split([',','，','\n'],
        StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);

    public static JsonArray Strings(IEnumerable<string> values) => new(values.Select(s => (JsonNode?)s).ToArray());
}

sealed class Export
{
    public static readonly string[] TextFields = ["modId","version","name","author","category","description","notes"];
    public readonly JsonObject Meta = new();
    public string MainFile = "", ClientFile = "";
    public string[] Previews = [];

    public static Export Load(string path)
    {
        var root = Path.GetDirectoryName(Path.GetFullPath(path))!;
        var data = JsonNode.Parse(File.ReadAllText(path))!.AsObject();
        string Local(string? item) => string.IsNullOrWhiteSpace(item) ? "" : Path.GetFullPath(item, root);
        var export = new Export
        {
            MainFile = Local((string?)data["main"]),
            ClientFile = Local((string?)data["client"]),
            Previews = data["previews"]?.AsArray().Select(p => Local((string?)p)).ToArray() ?? []
        };
        foreach (var field in TextFields) export.Meta[field] = (string?)data[field] ?? "";
        foreach (var field in new[] {"dependencies","conflicts"})
            export.Meta[field] = data[field]?.AsArray().DeepClone() ?? new JsonArray();
        return export;
    }

    public void Validate()
    {
        foreach (var field in TextFields)
        {
            var value = Meta.Text(field);
            if (field is not ("description" or "notes") && string.IsNullOrWhiteSpace(value))
                throw new InputError($"请填写 {field}，投稿必须署名。");
        }
        if (!Fields.Identifier(Meta.Text("modId"),96) || !Fields.Identifier(Meta.Text("version"),64))
            throw new InputError("请检查 MOD ID 和版本。只能用 ASCII 字母、数字、点、短横线或下划线，首位须为字母或数字。");
        if (Meta.Text("author").EnumerateRunes().Count() > 64) throw new InputError("署名最多 64 个字符。");
        if (new[]{"name","author","category"}.Any(key=>Meta.Text(key).Any(char.IsControl)))
            throw new InputError("名称、署名与分类不可包含控制字符。");
        foreach (var key in new[]{"dependencies","conflicts"})
            foreach (var id in Meta[key]!.AsArray())
                if (string.IsNullOrWhiteSpace((string?)id) || ((string)id!).Any(char.IsControl))
                    throw new InputError("依赖和冲突应为非空文本列表。");
        var name = Path.GetFileName(MainFile);
        if (!name.EndsWith(".xmod",StringComparison.OrdinalIgnoreCase) || name.Length <= 5 ||
            name.EndsWith(".client.xmod",StringComparison.OrdinalIgnoreCase))
            throw new InputError("请选择 .xmod 主包。");
        if (ClientFile.Length > 0 && !Path.GetFileName(ClientFile).Equals(name[..^5]+".client.xmod", StringComparison.OrdinalIgnoreCase))
            throw new InputError("配套包须与主包同名，后缀为 .client.xmod。");
        if (Previews.Length > 4) throw new InputError("预览图最多 4 张。");
    }
}

// Keep read handles open until the last PUT so the signed bytes cannot change mid-upload.
sealed class Bundle : IDisposable
{
    public readonly List<Stream> Sources = [];
    public readonly JsonArray Files = new();
    public void Dispose() { foreach (var file in Sources) file.Dispose(); }

    public async Task Prepare(Export data, CancellationToken cancel)
    {
        data.Validate();
        await Add("main", Path.GetFileName(data.MainFile), File.OpenRead(data.MainFile));
        if (data.ClientFile.Length > 0)
            await Add("client", Path.GetFileName(data.ClientFile), File.OpenRead(data.ClientFile));
        for (int i=0; i<data.Previews.Length; i++)
        {
            cancel.ThrowIfCancellationRequested();
            await Add("preview"+i, $"preview{i}.jpg", new MemoryStream(Images.Sanitize(data.Previews[i])));
        }

        async Task Add(string role, string name, Stream file)
        {
            Sources.Add(file);
            if (name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
                file.Length is < 1 or > 1073741824)
                throw new InputError("请检查文件名和大小。包不能为空，每包上限 1 GiB。");
            var hash = Convert.ToHexStringLower(await SHA256.HashDataAsync(file, cancel));
            Files.Add((JsonNode)new JsonObject { ["role"]=role, ["name"]=name, ["size"]=file.Length, ["sha256"]=hash });
        }
    }
}
