namespace TelegramMCPTray.Core;

/// <summary>A release newer than the daemon (UpdateView.latest in src/update/checker.ts).</summary>
public sealed record UiRelease(string Version, string NotesUrl, string PublishedAt);

/// <summary>An update running or just finished (update.json, src/update/state.ts). Phase: checking … restarting, done, failed.</summary>
public sealed record UiUpdateProgress(string From, string To, string Phase, string Message, bool Shown);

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
