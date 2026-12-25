//! Tells the meeting overlay that managed time is about to run out, while buying more can still
//! keep the meeting going.
use crate::{managed, AppState, LivePhase};
use std::{future::Future, sync::Mutex, time::Duration};
use tauri::{AppHandle, Emitter, Manager};
use tokio::time::{sleep, sleep_until, Instant};
use uuid::Uuid;

const MINUTE: Duration = Duration::from_secs(60);
/// What is left when a notice appears, lowest first. Counted in whole minutes, as the Account
/// page does.
const MARKS: [Duration; 2] = [Duration::from_secs(120), Duration::from_secs(600)];
/// The service's count can be five seconds behind, and its answer takes a moment. Asked this long
/// before a mark, it still finds the mark's full minutes.
const LEAD: Duration = Duration::from_secs(10);
/// After a minute the number is no longer true, so the notice leaves.
const SHOWN_FOR: Duration = MINUTE;
/// The wait after a question that the service did not answer.
const RETRY: Duration = Duration::from_secs(15);

/// The meeting that showed the last notice and what it had left, so that resuming it does not
/// repeat the notice.
static LAST: Mutex<Option<(Uuid, Duration)>> = Mutex::new(None);

/// Follows the managed time of a meeting that has just started or resumed, until it is muted or
/// stopped. Time stands still then, and the next resume brings a fresh count.
pub(crate) fn watch(app: &AppHandle, session_id: Uuid) {
    // A meeting with the user's own providers has no hosted session.
    let Some(session) = managed::connected_session(&session_id.to_string()) else {
        return;
    };
    let state = app.state::<AppState>();
    let stop = state
        .live_meeting
        .lock()
        .ok()
        .and_then(|live| match &live.as_ref()?.phase {
            LivePhase::Recording(stream) => Some(stream.stop.subscribe()),
            LivePhase::Paused | LivePhase::Stopping => None,
        });
    let Some(mut stop) = stop else {
        return;
    };
    let last = *LAST.lock().unwrap_or_else(|error| error.into_inner());
    let last = last.and_then(|(id, left)| (id == session_id).then_some(left));
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let show = |left: Option<Duration>| {
            if let Some(left) = left {
                *LAST.lock().unwrap_or_else(|error| error.into_inner()) = Some((session_id, left));
            }
            let _ = app.emit(
                "meeting://time-left",
                serde_json::json!({"sessionId": session_id, "minutesLeft": left.map(minutes)}),
            );
        };
        tokio::select! {
            biased;
            _ = stop.changed() => {}
            () = notices(remaining(&session), last, || ask(session_id), show) => {}
        }
    });
}

fn remaining(session: &managed::SessionView) -> Duration {
    Duration::from_millis(session.meeting_ms_available.max(0).unsigned_abs())
}

/// The number a notice shows. The last minute counts as one.
fn minutes(left: Duration) -> u64 {
    (left.as_secs() / 60).max(1)
}

/// What is left by the service's count. `None` when it gives no answer or has paused the meeting.
async fn ask(session_id: Uuid) -> Option<Duration> {
    let id = session_id.to_string();
    let answer = tauri::async_runtime::spawn_blocking(move || managed::create_session(&id)).await;
    match answer.map_err(|error| error.to_string()).and_then(|r| r) {
        Ok(session) => (session.state == "active").then(|| remaining(&session)),
        Err(error) => {
            log::warn!("remaining managed time could not be checked: {error}");
            None
        }
    }
}

/// The lowest mark that `left` has reached.
fn reached(left: Duration) -> Option<Duration> {
    MARKS.into_iter().find(|mark| left < *mark + MINUTE)
}

/// How long until the service is worth asking again.
fn next_question(left: Duration) -> Duration {
    match MARKS.into_iter().rev().find(|mark| left >= *mark + MINUTE) {
        Some(mark) => left - mark - LEAD,
        // Past the last mark. Still listening a minute after the end means time was added.
        None => left + MINUTE,
    }
}

/// Shows each notice once, and only after the service has confirmed what is left, because time may
/// have been bought or not used up since it was last asked. Runs until it is dropped.
async fn notices<Answer: Future<Output = Option<Duration>>>(
    mut left: Duration,
    last: Option<Duration>,
    ask: impl Fn() -> Answer,
    show: impl Fn(Option<Duration>),
) {
    let mut known = Instant::now();
    let mut shown = last.and_then(reached);
    loop {
        let due = reached(left);
        if due.is_none() || due == shown {
            shown = due;
            sleep_until(known + next_question(left)).await;
        }
        let Some(answer) = ask().await else {
            sleep(RETRY).await;
            continue;
        };
        (left, known) = (answer, Instant::now());
        let due = reached(left);
        if due.is_some() && due != shown {
            shown = due;
            show(Some(left));
            sleep(SHOWN_FOR).await;
            show(None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    /// Listens for `listened` seconds with `left` seconds of managed time. Returns the notices, as
    /// the second and the minutes shown, and how often the service was asked. `added` seconds
    /// are bought, or not used up because the connection was gone.
    async fn listen(
        left: u64,
        last: Option<u64>,
        added: &[(u64, u64)],
        listened: u64,
    ) -> (Vec<(u64, Option<u64>)>, u32) {
        let started = Instant::now();
        let (shown, asked) = (RefCell::new(Vec::new()), Cell::new(0));
        let ask = || async {
            asked.set(asked.get() + 1);
            let now = started.elapsed().as_secs();
            let more = added.iter().filter(|(at, _)| *at <= now);
            let left = left + more.map(|(_, seconds)| seconds).sum::<u64>() - now;
            Some(Duration::from_secs(left))
        };
        let show = |left: Option<Duration>| {
            let second = started.elapsed().as_secs();
            shown.borrow_mut().push((second, left.map(minutes)));
        };
        let last = last.map(Duration::from_secs);
        let meeting = notices(Duration::from_secs(left), last, ask, show);
        let _ = tokio::time::timeout(Duration::from_secs(listened), meeting).await;
        (shown.into_inner(), asked.get())
    }

    #[tokio::test(start_paused = true)]
    async fn a_meeting_says_once_that_ten_and_two_minutes_are_left() {
        let twelve_minutes = [(110, Some(10)), (170, None), (590, Some(2)), (650, None)];
        assert_eq!(
            listen(720, None, &[], 720).await,
            (twelve_minutes.to_vec(), 2)
        );
        // Muted before the first mark, or enough time for the whole meeting.
        assert_eq!(listen(720, None, &[], 100).await, (vec![], 0));
        assert_eq!(listen(3_600, None, &[], 2_900).await, (vec![], 0));
        // Started with less than a mark. The notice says what is left.
        assert_eq!(
            listen(450, None, &[], 450).await.0,
            [(0, Some(7)), (60, None), (320, Some(2)), (380, None)]
        );
        assert_eq!(
            listen(90, None, &[], 90).await.0,
            [(0, Some(1)), (60, None)]
        );
        // Resumed after either notice.
        assert_eq!(
            listen(480, Some(610), &[], 480).await,
            (vec![(350, Some(2)), (410, None)], 1)
        );
        assert_eq!(listen(90, Some(130), &[], 90).await, (vec![], 0));
    }

    #[tokio::test(start_paused = true)]
    async fn more_time_keeps_a_notice_away_until_it_runs_out_too() {
        let three_hours = 10_800;
        assert_eq!(
            listen(720, None, &[(60, three_hours)], 3_600).await,
            (vec![], 1)
        );
        // Bought after either notice, and used up in the same meeting.
        for (bought, expected) in [(300, vec![10, 10, 2]), (700, vec![10, 2, 10, 2])] {
            let added = [(bought, three_hours)];
            let (shown, _) = listen(720, None, &added, 720 + three_hours).await;
            let minutes: Vec<_> = shown.iter().filter_map(|(_, minutes)| *minutes).collect();
            assert_eq!(minutes, expected);
        }
        // Two minutes without a connection, during which no time was used.
        assert_eq!(
            listen(720, None, &[(60, 120)], 300).await.0[0],
            (230, Some(10))
        );
    }

    #[tokio::test(start_paused = true)]
    async fn nothing_is_shown_until_the_service_answers() {
        let (shown, answers) = (Cell::new(None), RefCell::new(vec![610, 0, 0]));
        let ask = || async {
            let seconds = answers.borrow_mut().pop().unwrap();
            (seconds > 0).then(|| Duration::from_secs(seconds))
        };
        let started = Instant::now();
        let show = |left: Option<Duration>| {
            shown.set(left.map(|left| (started.elapsed().as_secs(), minutes(left))));
        };
        let meeting = notices(Duration::from_secs(610), None, ask, show);
        let _ = tokio::time::timeout(Duration::from_secs(40), meeting).await;
        assert_eq!(shown.get(), Some((30, 10)));
    }
}
