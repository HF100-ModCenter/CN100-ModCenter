using PvfLib.Mods;
using System.Text.Json;

// Run on the maintainer's machine. Never load code from inside the submission.
if (args.Length != 1 || !Path.GetExtension(args[0]).Equals(".xmod", StringComparison.OrdinalIgnoreCase))
{
    Console.Error.WriteLine("Usage: Inspector <main.xmod>");
    return 2;
}
try
{
    string path = Path.GetFullPath(args[0]);
    var (m, hash, signature) = ModDistribution.ReadSource(path);
    if (ModPackage.Open(path).Sha256 != hash) throw new InvalidDataException();
    var companion = ModDistribution.ProjectionPath(path);
    bool clientRequired = m.ClientArtifactSha256 != null;
    if (clientRequired != File.Exists(companion)) throw new InvalidDataException();
    var resolved = ModDistribution.Resolve(path, m, hash, sourceSignature: signature);
    bool hasExtensions = m.ExtensionManifestSha256 != null;
    if (clientRequired)
    {
        var client = ModPackage.Open(companion);
        if (client.Sha256 != resolved.Sha256) throw new InvalidDataException();
        hasExtensions |= client.Manifest.ExtensionManifestSha256 != null;
    }
    Console.WriteLine(JsonSerializer.Serialize(new {
        modId = m.Id, name = m.Name, version = m.Version, author = m.Author,
        description = m.Description, dependencies = m.Dependencies ?? [],
        conflicts = m.Conflicts ?? [], authorFingerprint = signature.Fingerprint,
        hasExtensions, clientRequired
    }));
    return 0;
}
catch (Exception error)
{
    // An exception may contain author-controlled text or private paths.
    Console.Error.WriteLine($"Rejected XMOD ({error.GetType().Name})");
    return 1;
}
