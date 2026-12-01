using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using TelegramMCPTray.Core;

namespace TelegramMCPTray;

/// <summary>
/// Starts `tgmcp daemon` in the background: on Windows nothing else runs it, and an update stops it
/// so the new version can start (DaemonKeeper decides when). Its log is daemon.log in the home folder.
/// </summary>
static class DaemonProcess
{
    /// <summary>tgmcp.exe next to this app (where the installer puts both); null in a checkout.</summary>
    public static string? Find()
    {
        var dir = Path.GetDirectoryName(Environment.ProcessPath);
        var exe = dir is null ? null : Path.Combine(dir, "tgmcp.exe");
        return exe is not null && File.Exists(exe) ? exe : null;
    }

    public static void Start(string exe, Settings settings)
    {
        var psi = new ProcessStartInfo(exe)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = Path.GetDirectoryName(exe)!,
        };
        psi.ArgumentList.Add("daemon");
        // The same daemon this app talks to: the Run key gives the app these as arguments.
        psi.Environment["TELEGRAM_MCP_HOME"] = settings.Home;
        psi.Environment["TELEGRAM_MCP_PORT"] = settings.Port.ToString(CultureInfo.InvariantCulture);
        if (settings.FileSecrets) psi.Environment["TELEGRAM_MCP_SECRET_STORE"] = "file";
        // Not redirected: a pipe would die with this app and take the daemon's writes with it.
        using var _ = Process.Start(psi);
    }
}
