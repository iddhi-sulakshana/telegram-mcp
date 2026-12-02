using TelegramMCPTray.Core;
using Xunit;

namespace TelegramMCPTray.Tests;

public class UpdatesTests
{
    static readonly UiRelease Release = new("1.4.0", "https://github.com/iddhi-sulakshana/telegram-mcp/releases/tag/v1.4.0", "2026-12-01T00:00:00Z");

    static UiUpdate Update(UiRelease? latest = null, bool announce = false, UiUpdateProgress? progress = null) =>
        new("1.3.0", true, latest, "2026-12-02T08:00:00Z", announce, progress);

    [Fact]
    public void The_banner_names_the_newer_release()
    {
        Assert.Equal("tgmcp 1.4.0 is out", UpdateNotices.BannerText(Update(Release)));
        Assert.Null(UpdateNotices.BannerText(Update()));
    }

    [Fact]
    public void While_an_update_runs_the_banner_shows_its_progress()
    {
        var running = new UiUpdateProgress("1.3.0", "1.4.0", "downloading", "Downloading tgmcp 1.4.0…", false);
        Assert.Equal("Downloading tgmcp 1.4.0…", UpdateNotices.BannerText(Update(Release, progress: running)));
        Assert.True(UpdateNotices.Running(Update(Release, progress: running)));
        var done = running with { Phase = "done", Message = "Updated to tgmcp 1.4.0." };
        Assert.False(UpdateNotices.Running(Update(progress: done)));
    }

    [Fact]
    public void ShouldToast_only_when_announce_is_true()
    {
        Assert.True(UpdateNotices.ShouldToast(Update(Release, announce: true)));
        Assert.False(UpdateNotices.ShouldToast(Update(Release, announce: false)));
        Assert.False(UpdateNotices.ShouldToast(Update(null, announce: true)));
    }

    [Fact]
    public void A_finished_update_is_told_once()
    {
        var done = new UiUpdateProgress("1.2.0", "1.3.0", "done", "Updated to tgmcp 1.3.0.", false);
        Assert.Equal("Updated to tgmcp 1.3.0.", UpdateNotices.ResultText(Update(progress: done)));
        Assert.Null(UpdateNotices.ResultText(Update(progress: done with { Shown = true })));
        Assert.Null(UpdateNotices.ResultText(Update(progress: done with { Phase = "installing" })));
        var failed = done with { Phase = "failed", Message = "The update stopped: no space left." };
        Assert.Equal("The update stopped: no space left.", UpdateNotices.ResultText(Update(progress: failed)));
    }

    [Fact]
    public void The_tray_and_the_daemon_on_different_versions_are_flagged()
    {
        Assert.Equal("The tray app is 1.2.0, the daemon is 1.3.0: update them together.", UpdateNotices.MismatchText(Update(), "1.2.0"));
        Assert.Null(UpdateNotices.MismatchText(Update(), "1.3.0"));
        Assert.Null(UpdateNotices.MismatchText(null, "1.2.0"));
    }

    [Fact]
    public void The_confirmation_says_what_updating_costs()
    {
        var text = UpdateNotices.ConfirmText(Release, waitingDrafts: 2);
        Assert.Contains("Update to tgmcp 1.4.0?", text);
        Assert.Contains(Release.NotesUrl, text);
        Assert.Contains("Updating restarts the daemon: drafts waiting for approval are dropped (2 waiting now), and open Claude sessions reconnect by themselves but keep their old tgmcp until they restart.", text);
        Assert.DoesNotContain("Keychain", text);
    }

    [Fact]
    public void The_state_reads_update_and_app()
    {
        var json = """
            {"telegram":{"phase":"connected","me":null,"reconnects":0,"lastError":null,"since":0},"configError":null,"footer":"",
             "approvals":[],"sessions":[],"recent":[],
             "update":{"current":"1.3.0","releaseBuild":true,"latest":{"version":"1.4.0","notesUrl":"u","publishedAt":"p"},"checkedAt":"c","announce":true,
                       "progress":{"from":"1.3.0","to":"1.4.0","phase":"done","message":"m","startedAt":"s","finishedAt":"f","shown":false}},
             "app":{"kind":"tray","version":"1.3.0","seenAt":"2026-12-02T08:00:00Z"}}
            """;
        var s = Json.ParseState(json);
        Assert.Equal("1.4.0", s.Update!.Latest!.Version);
        Assert.True(s.Update.Announce);
        Assert.Equal("done", s.Update.Progress!.Phase);
        Assert.Equal("tray", s.App!.Kind);
    }

    [Fact]
    public void A_retried_update_that_fails_the_same_way_is_told_again()
    {
        var first = new UiUpdateProgress("1.3.0", "1.4.0", "failed", "The update stopped.", false, "2026-12-02T08:00:00.000Z");
        var retry = first with { StartedAt = "2026-12-02T08:05:00.000Z" };
        Assert.NotEqual(UpdateNotices.ResultKey(Update(progress: first)), UpdateNotices.ResultKey(Update(progress: retry)));
        Assert.Equal(UpdateNotices.ResultKey(Update(progress: first)), UpdateNotices.ResultKey(Update(progress: first)));
        Assert.Null(UpdateNotices.ResultKey(Update(progress: first with { Shown = true })));
    }

    [Fact]
    public void A_check_that_could_not_reach_GitHub_does_not_say_latest()
    {
        var asked = new DateTimeOffset(2026, 12, 2, 8, 0, 0, TimeSpan.Zero);
        Assert.Equal("tgmcp 1.4.0 is out.", UpdateNotices.CheckResultText(Update(Release) with { CheckedAt = "2026-12-02T08:00:01.000Z" }, asked));
        Assert.Equal("tgmcp 1.3.0 is the latest.", UpdateNotices.CheckResultText(Update() with { CheckedAt = "2026-12-02T08:00:01.000Z" }, asked));
        // The check failed: the last good check is older than the ask.
        Assert.Equal("Couldn't reach GitHub just now. No newer release is known.", UpdateNotices.CheckResultText(Update() with { CheckedAt = "2026-12-01T20:00:00.000Z" }, asked));
        Assert.Equal("Couldn't reach GitHub just now. No newer release is known.", UpdateNotices.CheckResultText(Update() with { CheckedAt = null }, asked));
    }
}
