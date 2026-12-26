//! Holds off display sleep, because macOS ends system audio capture when the display goes to sleep.
use crate::AudioError;
use objc2_core_foundation::{CFNumber, CFString};
use std::time::Duration;

/// How long the display stays on without being asked again. After that the user's own settings
/// count, so that a forgotten meeting does not leave the Mac unlocked all night.
const LIMIT: Duration = Duration::from_secs(30 * 60);

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IOPMAssertionCreateWithDescription(
        assertion_type: &CFString,
        name: &CFString,
        details: Option<&CFString>,
        reason: Option<&CFString>,
        localization_path: Option<&CFString>,
        timeout_seconds: f64,
        timeout_action: Option<&CFString>,
        id: &mut u32,
    ) -> i32;
    fn IOPMAssertionSetProperty(id: u32, property: &CFString, value: &CFNumber) -> i32;
    fn IOPMAssertionRelease(id: u32) -> i32;
}

/// The display does not go to sleep by itself until this is dropped or `LIMIT` is over. macOS also
/// ends it with the app, even after a crash. Locking the Mac or closing its lid works as always.
pub(crate) struct DisplayAwake(u32);

impl DisplayAwake {
    pub(crate) fn new() -> Result<Self, AudioError> {
        let mut id = 0;
        // SAFETY: Every reference is valid during the call, and the rest may be null.
        let status = unsafe {
            IOPMAssertionCreateWithDescription(
                &CFString::from_static_str("PreventUserIdleDisplaySleep"),
                &CFString::from_static_str("Savvy is listening to a meeting"),
                None,
                None,
                None,
                LIMIT.as_secs_f64(),
                None,
                &mut id,
            )
        };
        accepted(status).map(|()| Self(id))
    }

    /// Starts `LIMIT` over, also after it ended. Unlike a new request, this leaves no line in the
    /// system's power log.
    pub(crate) fn extend(&self) -> Result<(), AudioError> {
        let seconds = CFNumber::new_f64(LIMIT.as_secs_f64());
        // SAFETY: The ID is valid until `drop`, and both references are during the call.
        accepted(unsafe {
            IOPMAssertionSetProperty(
                self.0,
                &CFString::from_static_str("TimeoutSeconds"),
                &seconds,
            )
        })
    }
}

impl Drop for DisplayAwake {
    fn drop(&mut self) {
        // SAFETY: The ID is valid until here.
        unsafe { IOPMAssertionRelease(self.0) };
    }
}

fn accepted(status: i32) -> Result<(), AudioError> {
    if status == 0 {
        return Ok(());
    }
    Err(AudioError::Capture(format!(
        "macOS refused to keep the display on ({status:#x})"
    )))
}
