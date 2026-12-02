//! Noticing that the user left with a timer running, to ask about that time on return.
//! Pure logic over what the shell sees on each look, so it can be tested without a computer
//! being left alone for it.

/// Input within this long means the user is back at the computer.
const BACK_WITHIN_MS: i64 = 20_000;

/// The running timer as far as this logic needs it. `start_ms` tells timers apart: the id of
/// one started offline changes once Toggl has it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Running {
    pub id: i64,
    pub start_ms: i64,
}

/// An absence to ask about: the user left at `since` (ms since the epoch) with this timer running.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Away {
    pub since: i64,
    pub timer: Running,
}

#[derive(Default)]
pub struct IdleWatch {
    /// When the user walked away, while they are still gone.
    away_since: Option<i64>,
    /// The last look: a long silence means the computer was asleep or hibernating.
    seen_at: Option<i64>,
    /// The question not yet answered. A later absence does not replace it: the first moment the
    /// user left is what the timer has to be cut back to.
    pending: Option<Away>,
}

impl IdleWatch {
    /// One look at the computer: `idle_ms` since the last input; `away_after_ms` of it counts as
    /// being away (0 switches detection off). Returns true when a new question has come up.
    pub fn look(&mut self, now: i64, idle_ms: i64, away_after_ms: i64, timer: Option<Running>) -> bool {
        let last = self.seen_at.replace(now);
        // The question was about a timer that has been stopped or changed since.
        if self.pending.is_some_and(|away| !timer.is_some_and(|timer| same(timer, away.timer))) {
            self.pending = None;
        }
        if away_after_ms <= 0 {
            self.away_since = None;
            self.pending = None;
            return false;
        }
        // The app did not run for a long time: the computer slept with the timer going. The key
        // that woke it has already reset the idle time, so the gap itself tells.
        if let Some(last) = last.filter(|last| now - last >= away_after_ms) {
            if self.away_since.is_none() && timer.is_some() {
                self.away_since = Some(last.min(now - idle_ms));
            }
        }
        match self.away_since {
            None => {
                if timer.is_some() && idle_ms >= away_after_ms {
                    self.away_since = Some(now - idle_ms);
                }
                false
            }
            Some(since) if idle_ms < BACK_WITHIN_MS => {
                self.away_since = None;
                // Only for a timer that was already running when the user left.
                match timer.filter(|timer| timer.start_ms < since) {
                    Some(timer) if self.pending.is_none() => {
                        self.pending = Some(Away { since, timer });
                        true
                    }
                    _ => false,
                }
            }
            Some(_) => false,
        }
    }

    /// The question waiting for an answer.
    pub fn pending(&self) -> Option<Away> {
        self.pending
    }

    /// The user answered it, one way or another.
    pub fn answered(&mut self) {
        self.pending = None;
    }
}

fn same(a: Running, b: Running) -> bool {
    a.id == b.id || (a.start_ms - b.start_ms).abs() < 1_000
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: i64 = 60_000;
    const AFTER: i64 = 5 * MIN;
    const TIMER: Running = Running { id: 7, start_ms: 1_000_000 };

    /// Looks every five seconds from `from` to `to`, with no input since `left`.
    fn leave(watch: &mut IdleWatch, left: i64, from: i64, to: i64, timer: Option<Running>) {
        let mut now = from;
        while now <= to {
            assert!(!watch.look(now, now - left, AFTER, timer), "nothing to ask while away");
            now += 5_000;
        }
    }

    #[test]
    fn asks_when_the_user_comes_back() {
        let mut watch = IdleWatch::default();
        let left = 2_000_000;
        leave(&mut watch, left, left, left + 20 * MIN, Some(TIMER));
        assert!(watch.look(left + 20 * MIN + 5_000, 1_000, AFTER, Some(TIMER)));
        assert_eq!(watch.pending(), Some(Away { since: left, timer: TIMER }));
    }

    #[test]
    fn a_short_break_is_not_asked_about() {
        let mut watch = IdleWatch::default();
        let left = 2_000_000;
        leave(&mut watch, left, left, left + 4 * MIN, Some(TIMER));
        assert!(!watch.look(left + 4 * MIN + 5_000, 1_000, AFTER, Some(TIMER)));
        assert_eq!(watch.pending(), None);
    }

    #[test]
    fn sleep_counts_even_though_the_wake_up_key_reset_the_idle_time() {
        let mut watch = IdleWatch::default();
        let slept_at = 2_000_000;
        assert!(!watch.look(slept_at, 2_000, AFTER, Some(TIMER)));
        // Three hours later, woken by a key press one second ago.
        assert!(watch.look(slept_at + 180 * MIN, 1_000, AFTER, Some(TIMER)));
        assert_eq!(watch.pending().map(|away| away.since), Some(slept_at));
    }

    #[test]
    fn a_second_absence_keeps_the_first_moment_of_leaving() {
        let mut watch = IdleWatch::default();
        let first = 2_000_000;
        leave(&mut watch, first, first, first + 10 * MIN, Some(TIMER));
        assert!(watch.look(first + 10 * MIN + 5_000, 1_000, AFTER, Some(TIMER)));
        // The question is left unanswered, and the user goes away again.
        let second = first + 12 * MIN;
        leave(&mut watch, second, second, second + 10 * MIN, Some(TIMER));
        assert!(!watch.look(second + 10 * MIN + 5_000, 1_000, AFTER, Some(TIMER)));
        assert_eq!(watch.pending().map(|away| away.since), Some(first));
        watch.answered();
        assert_eq!(watch.pending(), None);
    }

    #[test]
    fn the_question_goes_away_with_its_timer_but_survives_a_new_id() {
        let mut watch = IdleWatch::default();
        let offline = Running { id: -1, start_ms: 1_000_000 };
        let left = 2_000_000;
        leave(&mut watch, left, left, left + 6 * MIN, Some(offline));
        assert!(watch.look(left + 6 * MIN + 5_000, 0, AFTER, Some(offline)));
        // Toggl gave it its real id.
        watch.look(left + 6 * MIN + 10_000, 0, AFTER, Some(Running { id: 99, ..offline }));
        assert!(watch.pending().is_some());
        watch.look(left + 6 * MIN + 15_000, 0, AFTER, None);
        assert_eq!(watch.pending(), None);
    }

    #[test]
    fn a_timer_started_after_leaving_or_detection_off_asks_nothing() {
        let mut watch = IdleWatch::default();
        let left = 2_000_000;
        leave(&mut watch, left, left, left + 6 * MIN, Some(TIMER));
        let later = Running { id: 8, start_ms: left + 3 * MIN };
        assert!(!watch.look(left + 6 * MIN + 5_000, 0, AFTER, Some(later)));
        let mut off = IdleWatch::default();
        assert!(!off.look(left, 0, 0, Some(TIMER)));
        assert!(!off.look(left + 180 * MIN, 0, 0, Some(TIMER)));
    }
}
