using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Reflection;
using System.Threading.Tasks;
using System.Windows;
using TelegramMCPTray.Core;

namespace TelegramMCPTray;

/// <summary>
/// The panel's update line, Check for updates, and the confirmation before an update. The daemon
/// checks GitHub and runs the install (`tgmcp update`), which quits this app and starts the new one.
/// </summary>
public sealed class UpdatesVM : Observable
{
    readonly DaemonApi _api;
    readonly HashSet<string> _announced = [];
    string? _resultShown;
    UiUpdate? _update;
    int _waitingDrafts;
    bool _busy;

    public UpdatesVM(DaemonApi api)
    {
        _api = api;
        Check = new Command(_ => _ = CheckAsync(), _ => !_busy);
        Install = new Command(_ => _ = InstallAsync(), _ => CanInstall && !_busy);
        OpenNotes = new Command(_ =>
        {
            if (_update?.Latest?.NotesUrl is { } url && url.StartsWith("https://github.com/", StringComparison.Ordinal))
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        });
    }

    /// <summary>This app's version, as the daemon is told it (X-Tgmcp-App).</summary>
    public static string AppVersion { get; } = ReadVersion();

    static string ReadVersion()
    {
        var v = Assembly.GetEntryAssembly()?.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
                ?? Assembly.GetEntryAssembly()?.GetName().Version?.ToString(3) ?? "0.0.0";
        // Builds append "+<commit>"; the daemon wants x.y.z.
        var plus = v.IndexOf('+');
        return plus >= 0 ? v[..plus] : v;
    }

    /// <summary>A newer release became known: show one notification for it.</summary>
    public event Action<UiRelease>? Announce;

    /// <summary>The last update finished (or failed): say so once.</summary>
    public event Action<string>? Finished;

    /// <summary>A short message for the panel's flash line.</summary>
    public event Action<string, bool>? Say;

    public Command Check { get; }
    public Command Install { get; }
    public Command OpenNotes { get; }

    public string VersionText => $"tgmcp {AppVersion}";
    public string? Banner => UpdateNotices.BannerText(_update);
    public string? Mismatch => UpdateNotices.MismatchText(_update, AppVersion);
    public bool CanInstall => _update?.Latest is not null && !UpdateNotices.Running(_update);
    public bool HasNotes => _update?.Latest is not null;

    /// <summary>After every poll.</summary>
    public void Apply(UiState? state)
    {
        if (state is null) return;
        _update = state.Update;
        _waitingDrafts = state.Approvals.Count;
        foreach (var name in new[] { nameof(Banner), nameof(Mismatch), nameof(CanInstall), nameof(HasNotes) }) Raise(name);

        if (UpdateNotices.ShouldToast(_update) && _update!.Latest is { } latest && _announced.Add(latest.Version))
        {
            Announce?.Invoke(latest);
            _ = _api.MarkUpdateSeenAsync(latest.Version);
        }
        if (UpdateNotices.ResultText(_update) is { } result && _update!.Progress is { } p)
        {
            var key = $"{p.From}>{p.To}:{p.Phase}";
            if (_resultShown != key)
            {
                _resultShown = key;
                Finished?.Invoke(result);
                _ = _api.MarkUpdateResultShownAsync();
            }
        }
    }

    async Task CheckAsync()
    {
        _busy = true;
        try
        {
            var u = await _api.CheckUpdateAsync();
            if (u is null) Say?.Invoke("Couldn't ask the daemon to check for updates.", false);
            else if (u.Latest is { } l) Say?.Invoke($"tgmcp {l.Version} is out.", true);
            else Say?.Invoke($"tgmcp {u.Current} is the latest.", true);
            if (u is not null)
            {
                _update = u;
                foreach (var name in new[] { nameof(Banner), nameof(Mismatch), nameof(CanInstall), nameof(HasNotes) }) Raise(name);
            }
        }
        finally
        {
            _busy = false;
        }
    }

    async Task InstallAsync()
    {
        if (_update?.Latest is not { } latest) return;
        var answer = MessageBox.Show(UpdateNotices.ConfirmText(latest, _waitingDrafts), "Update tgmcp", MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No);
        if (answer != MessageBoxResult.Yes) return;
        _busy = true;
        try
        {
            var r = await _api.InstallUpdateAsync(latest.Version);
            Say?.Invoke(r.Text, r.Ok);
        }
        finally
        {
            _busy = false;
        }
    }
}
