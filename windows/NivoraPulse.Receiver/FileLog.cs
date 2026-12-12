namespace NivoraPulse.Receiver;

/// <summary>Tiny size-rotated text log (service has no console). Never throws; never logs browsing data.</summary>
public sealed class FileLog
{
    private readonly string _path;
    private readonly long _maxBytes;
    private readonly object _gate = new();

    public FileLog(string path, long maxBytes = 1_000_000)
    {
        _path = path;
        _maxBytes = maxBytes;
        try { Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!); } catch { /* logging must never break the service */ }
    }

    public void Write(string line)
    {
        lock (_gate)
        {
            try
            {
                var info = new FileInfo(_path);
                if (info.Exists && info.Length > _maxBytes) File.Move(_path, _path + ".1", overwrite: true);
                File.AppendAllText(_path, line + Environment.NewLine);
            }
            catch { /* ignore */ }
        }
    }
}
