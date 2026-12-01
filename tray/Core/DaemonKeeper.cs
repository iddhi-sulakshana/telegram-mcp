namespace TelegramMCPTray.Core;

public enum KeeperAction { None, Start, GiveUp }

/// <summary>
/// Whether the tray should start the daemon, decided from each poll (did the daemon answer?). On
/// Windows nothing else runs it, and an update stops it so the new version can start: this is what
/// brings it back. Starts after two missed polls in a row, gives a started daemon 15 s to come up,
/// and backs off when one keeps dying within a minute (0, 10, 30 s); after three such quick failures
/// it gives up and says so. Five minutes of a healthy daemon clear all of that.
/// </summary>
public sealed class DaemonKeeper(TimeProvider? time = null)
{
    public const string KeepsStopping = "The daemon keeps stopping: see daemon.log";

    static readonly TimeSpan Grace = TimeSpan.FromSeconds(15);
    static readonly TimeSpan QuickFailure = TimeSpan.FromMinutes(1);
    static readonly TimeSpan HealthyResets = TimeSpan.FromMinutes(5);
    static readonly TimeSpan[] Backoff = [TimeSpan.Zero, TimeSpan.FromSeconds(10), TimeSpan.FromSeconds(30)];
    const int GiveUpAfter = 3;

    readonly TimeProvider _time = time ?? TimeProvider.System;
    int _misses;
    DateTimeOffset? _startedAt;
    bool _cameUp;
    bool _counted;
    int _quick;
    DateTimeOffset _notBefore = DateTimeOffset.MinValue;
    DateTimeOffset? _healthySince;
    bool _gaveUp;

    /// <summary>Set once it has given up; cleared when a daemon then stays up.</summary>
    public string? Problem { get; private set; }

    public KeeperAction Observe(bool healthy)
    {
        var now = _time.GetUtcNow();
        if (healthy)
        {
            _misses = 0;
            if (_startedAt is not null) _cameUp = true;
            _healthySince ??= now;
            if (now - _healthySince >= HealthyResets)
            {
                _quick = 0;
                _notBefore = DateTimeOffset.MinValue;
                _gaveUp = false;
                Problem = null;
            }
            return KeeperAction.None;
        }

        _healthySince = null;
        if (_gaveUp) return KeeperAction.None;
        if (++_misses < 2) return KeeperAction.None;
        if (_startedAt is { } started)
        {
            if (now - started < Grace) return KeeperAction.None;
            if (!_counted)
            {
                _counted = true;
                // It never came up, or it died within a minute of being started.
                if (!_cameUp || now - started < QuickFailure)
                {
                    if (++_quick >= GiveUpAfter)
                    {
                        _gaveUp = true;
                        Problem = KeepsStopping;
                        return KeeperAction.GiveUp;
                    }
                    _notBefore = now + Backoff[Math.Min(_quick, Backoff.Length - 1)];
                }
            }
        }
        if (now < _notBefore) return KeeperAction.None;

        _startedAt = now;
        _cameUp = false;
        _counted = false;
        _misses = 0;
        return KeeperAction.Start;
    }
}
