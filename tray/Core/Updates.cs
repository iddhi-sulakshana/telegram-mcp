namespace TelegramMCPTray.Core;

/// <summary>A release newer than the daemon (UpdateView.latest in src/update/checker.ts).</summary>
public sealed record UiRelease(string Version, string NotesUrl, string PublishedAt);

/// <summary>An update running or just finished (update.json, src/update/state.ts). Phase: checking … restarting, done, failed.</summary>
/// <param name="StartedAt">When that update started: two attempts that end the same way are still two.</param>
public sealed record UiUpdateProgress(string From, string To, string Phase, string Message, bool Shown, string? StartedAt = null);

/// <summary>The daemon's update check (GET /ui/state "update"). Null from a daemon older than the updater.</summary>
public sealed record UiUpdate(string Current, bool ReleaseBuild, UiRelease? Latest, string? CheckedAt, bool Announce, UiUpdateProgress? Progress);

/// <summary>The app as the daemon last saw it (GET /ui/state "app").</summary>
public sealed record UiAppSeen(string Kind, string Version, string SeenAt);

/// <summary>What the tray shows and says about updates: the panel's line, the notifications, the confirmation.</summary>
public static class UpdateNotices
{
    static bool Finished(UiUpdateProgress p) => p.Phase is "done" or "failed";

    public static bool Running(UiUpdate? u) => u?.Progress is { } p && !Finished(p);

    /// <summary>The panel's update line: the progress while one runs, else the newer release; null for none.</summary>
    public static string? BannerText(UiUpdate? u)
    {
        if (u?.Progress is { } p && !Finished(p)) return p.Message;
        return u?.Latest is { } l ? $"tgmcp {l.Version} is out" : null;
    }

    /// <summary>One notification per version: the daemon says announce until the app marks it seen.</summary>
    public static bool ShouldToast(UiUpdate? u) => u is { Announce: true, Latest: not null };

    /// <summary>How the last update ended, once (until the app marks it shown).</summary>
    public static string? ResultText(UiUpdate? u) => u?.Progress is { Shown: false } p && Finished(p) ? p.Message : null;

    /// <summary>Which finished update ResultText is about, so each attempt is told once; null when there is nothing to tell.</summary>
    public static string? ResultKey(UiUpdate? u) =>
        ResultText(u) is null || u?.Progress is not { } p ? null : $"{p.StartedAt}|{p.From}>{p.To}:{p.Phase}";

    /// <summary>
    /// What Check for updates found. The daemon answers with what it knows even when GitHub can't be
    /// reached; its check time says whether this check got through.
    /// </summary>
    public static string CheckResultText(UiUpdate u, DateTimeOffset askedAt)
    {
        if (u.Latest is { } l) return $"tgmcp {l.Version} is out.";
        var checkedNow = DateTimeOffset.TryParse(u.CheckedAt, System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.AssumeUniversal, out var at)
                         && at >= askedAt - TimeSpan.FromSeconds(1);
        return checkedNow ? $"tgmcp {u.Current} is the latest." : "Couldn't reach GitHub just now. No newer release is known.";
    }

    public static string? MismatchText(UiUpdate? u, string appVersion) =>
        u is null || u.Current == appVersion ? null : $"The tray app is {appVersion}, the daemon is {u.Current}: update them together.";

    /// <summary>The confirmation before an update (src/update/cli.ts updateWarnings says the same).</summary>
    public static string ConfirmText(UiRelease latest, int? waitingDrafts)
    {
        var drafts = waitingDrafts is { } n ? $" ({n} waiting now)" : "";
        return $"Update to tgmcp {latest.Version}?\n\nRelease notes: {latest.NotesUrl}\n\n"
               + $"Updating restarts the daemon: drafts waiting for approval are dropped{drafts}, and open Claude sessions reconnect by themselves but keep their old tgmcp until they restart.";
    }
}
