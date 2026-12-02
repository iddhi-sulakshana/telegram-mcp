using TelegramMCPTray.Core;
using Xunit;

namespace TelegramMCPTray.Tests;

public class DaemonKeeperTests
{
    readonly ManualTime _time = new(new DateTimeOffset(2026, 12, 2, 8, 0, 0, TimeSpan.Zero));

    DaemonKeeper Keeper() => new(_time);

    void Wait(int seconds) => _time.Now += TimeSpan.FromSeconds(seconds);

    [Fact]
    public void Starts_after_two_failed_polls_not_one()
    {
        var k = Keeper();
        Assert.Equal(KeeperAction.None, k.Observe(healthy: false));
        Wait(2);
        Assert.Equal(KeeperAction.Start, k.Observe(healthy: false));
    }

    [Fact]
    public void A_daemon_already_answering_is_never_started()
    {
        var k = Keeper();
        for (var i = 0; i < 100; i++)
        {
            Assert.Equal(KeeperAction.None, k.Observe(healthy: true));
            Wait(2);
        }
        Assert.Null(k.Problem);
    }

    [Fact]
    public void One_failed_poll_between_good_ones_starts_nothing()
    {
        var k = Keeper();
        for (var i = 0; i < 10; i++)
        {
            Assert.Equal(KeeperAction.None, k.Observe(healthy: true));
            Wait(2);
            Assert.Equal(KeeperAction.None, k.Observe(healthy: false));
            Wait(2);
        }
    }

    [Fact]
    public void A_started_daemon_gets_time_to_come_up()
    {
        var k = Keeper();
        k.Observe(false);
        Assert.Equal(KeeperAction.Start, k.Observe(false));
        for (var i = 0; i < 7; i++)
        {
            Wait(2);
            Assert.Equal(KeeperAction.None, k.Observe(false));
        }
    }

    [Fact]
    public void Backs_off_and_gives_up_after_three_quick_failures()
    {
        var k = Keeper();
        k.Observe(false);
        Assert.Equal(KeeperAction.Start, k.Observe(false));

        // It came up, then died within a minute: a quick failure, so the next start waits 10 s.
        Wait(5);
        k.Observe(true);
        Wait(20);
        k.Observe(false);
        Assert.Equal(KeeperAction.None, k.Observe(false));
        Wait(5);
        Assert.Equal(KeeperAction.None, k.Observe(false));
        Wait(6);
        Assert.Equal(KeeperAction.Start, k.Observe(false));

        // Never came up at all: the second quick failure waits 30 s.
        Wait(20);
        k.Observe(false);
        Assert.Equal(KeeperAction.None, k.Observe(false));
        Wait(20);
        Assert.Equal(KeeperAction.None, k.Observe(false));
        Wait(11);
        Assert.Equal(KeeperAction.Start, k.Observe(false));

        // The third: give up, and say why.
        Wait(20);
        k.Observe(false);
        Assert.Equal(KeeperAction.GiveUp, k.Observe(false));
        Assert.Equal("The daemon keeps stopping: see daemon.log", k.Problem);
        for (var i = 0; i < 50; i++)
        {
            Wait(30);
            Assert.Equal(KeeperAction.None, k.Observe(false));
        }
    }

    [Fact]
    public void A_daemon_that_ran_for_a_while_is_started_again_at_once()
    {
        var k = Keeper();
        k.Observe(false);
        k.Observe(false);
        Wait(5);
        k.Observe(true);
        Wait(600);
        k.Observe(true);
        Wait(2);
        k.Observe(false);
        Wait(2);
        Assert.Equal(KeeperAction.Start, k.Observe(false));
    }

    [Fact]
    public void A_healthy_daemon_resets_the_counters()
    {
        var k = Keeper();
        // Two quick failures.
        k.Observe(false);
        k.Observe(false);
        Wait(20);
        k.Observe(false);
        k.Observe(false);
        Wait(11);
        Assert.Equal(KeeperAction.Start, k.Observe(false));
        Wait(20);
        k.Observe(false);
        k.Observe(false);
        Wait(31);
        Assert.Equal(KeeperAction.Start, k.Observe(false));

        // Then it runs for five minutes: the slate is clean.
        Wait(5);
        k.Observe(true);
        Wait(300);
        k.Observe(true);

        // Three more quick failures are needed before it gives up again.
        Wait(2);
        k.Observe(false);
        Assert.Equal(KeeperAction.Start, k.Observe(false));
        Wait(20);
        k.Observe(false);
        k.Observe(false);
        Wait(11);
        Assert.Equal(KeeperAction.Start, k.Observe(false));
        Wait(20);
        k.Observe(false);
        k.Observe(false);
        Wait(31);
        Assert.Equal(KeeperAction.Start, k.Observe(false));
        Assert.Null(k.Problem);
    }

    [Fact]
    public void After_giving_up_a_daemon_that_comes_back_clears_the_problem()
    {
        var k = Keeper();
        k.Observe(false);
        k.Observe(false);
        for (var i = 0; i < 3; i++)
        {
            Wait(20);
            k.Observe(false);
            k.Observe(false);
            Wait(61);
            k.Observe(false);
        }
        Assert.NotNull(k.Problem);

        // The person started it by hand, and it stays up.
        k.Observe(true);
        Wait(300);
        k.Observe(true);
        Assert.Null(k.Problem);
        Wait(2);
        k.Observe(false);
        Assert.Equal(KeeperAction.Start, k.Observe(false));
    }
}
