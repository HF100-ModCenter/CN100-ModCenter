using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

sealed class Vault(string root)
{
    public string Root { get; } = Path.GetFullPath(root);
    public static string Hash(byte[] data) => Convert.ToHexStringLower(SHA256.HashData(data));
    public static string Token(string text) => Hash(Encoding.UTF8.GetBytes(text));
    public string Location(string key) => Path.Combine(Root, key + ".dat");

    public JsonObject? Read(string key)
    {
        var path = Location(key);
        return !File.Exists(path) ? null : JsonNode.Parse(Protect(File.ReadAllBytes(path), false))!.AsObject();
    }

    public void Save(string key, JsonObject data) =>
        Store(key, Encoding.UTF8.GetBytes(data.ToJsonString()), true);

    void Store(string key, byte[] bytes, bool overwrite)
    {
        Directory.CreateDirectory(Root);
        var path = Location(key);
        var temp = path + "." + Guid.NewGuid().ToString("N");
        try
        {
            File.WriteAllBytes(temp, Protect(bytes, true));
            File.Move(temp, path, overwrite);
        }
        finally { File.Delete(temp); }
    }

    public ECDsa Author()
    {
        var path = Location("author");
        if (!File.Exists(path))
        {
            using var generated = ECDsa.Create(ECCurve.NamedCurves.nistP256);
            try { SaveAuthor(generated); }
            catch (IOException) when (File.Exists(path)) { }
        }
        var key = ECDsa.Create();
        var bytes = Protect(File.ReadAllBytes(path), false);
        try { key.ImportPkcs8PrivateKey(bytes, out _); return key; }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    void SaveAuthor(ECDsa key)
    {
        var bytes = key.ExportPkcs8PrivateKey();
        try { Store("author", bytes, false); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    public void Backup(string path, string password)
    {
        if (password.Length < 12) throw new InputError("备份口令至少需要 12 个字符。");
        using var key = Author();
        var bytes = key.ExportEncryptedPkcs8PrivateKey(password,
            new PbeParameters(PbeEncryptionAlgorithm.Aes256Cbc, HashAlgorithmName.SHA256, 600000));
        using var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write);
        file.Write(bytes);
    }

    public void Restore(string path, string password)
    {
        if (File.Exists(Location("author"))) throw new InputError("本配置已有投稿密钥。请使用全新的配置目录恢复。");
        using var key = ECDsa.Create();
        var data = File.ReadAllBytes(path);
        key.ImportEncryptedPkcs8PrivateKey(password, data, out var read);
        if (read != data.Length || key.ExportParameters(false).Curve.Oid.Value != "1.2.840.10045.3.1.7")
            throw new InputError("仅支持 P-256 投稿密钥备份。");
        SaveAuthor(key);
    }

    // Windows DPAPI, CurrentUser. Never log or export unprotected records.
    [StructLayout(LayoutKind.Sequential)]
    struct Blob { public int size; public IntPtr data; }

    [DllImport("crypt32.dll")] static extern bool CryptProtectData(ref Blob input, IntPtr description,
        IntPtr entropy, IntPtr reserved, IntPtr prompt, int flags, out Blob output);
    [DllImport("crypt32.dll")] static extern bool CryptUnprotectData(ref Blob input, IntPtr description,
        IntPtr entropy, IntPtr reserved, IntPtr prompt, int flags, out Blob output);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr handle);

    static unsafe byte[] Protect(byte[] bytes, bool encrypt)
    {
        fixed (byte* p = bytes)
        {
            var input = new Blob { size = bytes.Length, data = (IntPtr)p };
            if (!(encrypt ? CryptProtectData(ref input, 0, 0, 0, 0, 1, out var result) :
                CryptUnprotectData(ref input, 0, 0, 0, 0, 1, out result)))
                throw new InputError("Windows 无法保护或读取本机记录。请确认当前用户和配置目录。");
            try
            {
                var buffer = new Span<byte>((void*)result.data, result.size);
                var copy = buffer.ToArray();
                CryptographicOperations.ZeroMemory(buffer);
                return copy;
            }
            finally { LocalFree(result.data); }
        }
    }
}
