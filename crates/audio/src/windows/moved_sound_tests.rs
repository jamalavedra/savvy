//! A meeting on a made-up PC whose playback devices come and go.
use super::*;
use cpal::{
    platform::CustomHost, BuildStreamError, DefaultStreamConfigError, DeviceDescription,
    DeviceDescriptionBuilder, DeviceId, DeviceIdError, DeviceNameError, DevicesError, HostId,
    InputCallbackInfo, InputStreamTimestamp, OutputCallbackInfo, PauseStreamError, PlayStreamError,
    SampleFormat, StreamConfig, StreamError, StreamInstant, SupportedBufferSize,
    SupportedStreamConfig, SupportedStreamConfigRange, SupportedStreamConfigsError,
};

const SPEAKERS: usize = 0;
const HEADPHONES: usize = 1;

type OnSound = Box<dyn FnMut(&cpal::Data, &InputCallbackInfo) + Send>;

struct Recording {
    number: usize,
    device: usize,
    data: OnSound,
    error: Box<dyn FnMut(StreamError) + Send>,
}

/// As documented by Microsoft, a recording gets sound only from its own device. It stays open
/// without a word when that is unplugged, and is dead then even if the device comes back.
struct Computer {
    /// The sample rate of each device that is plugged in.
    rates: [Option<u32>; 2],
    default: usize,
    recordings: Vec<Recording>,
    opened: usize,
    /// Opening a device takes until this is free.
    slow: Option<Receiver<()>>,
    /// Another program has the headphones for itself.
    headphones_in_use: bool,
}

/// Each test has a computer of its own, so that they can run side by side.
static COMPUTERS: [Mutex<Computer>; 8] = [const {
    Mutex::new(Computer {
        rates: [Some(48_000), None],
        default: SPEAKERS,
        recordings: Vec::new(),
        opened: 0,
        slow: None,
        headphones_in_use: false,
    })
}; 8];

fn computer<T>(number: usize, use_it: impl FnOnce(&mut Computer) -> T) -> T {
    use_it(&mut COMPUTERS[number].lock().unwrap())
}

fn host<const N: usize>() -> cpal::Host {
    cpal::Host::from(CustomHost::from_host(MadeUpHost(N)))
}

#[derive(Clone)]
struct MadeUpHost(usize);

#[derive(Clone)]
struct Device {
    computer: usize,
    number: usize,
}

/// An open recording.
struct MadeUpStream {
    computer: usize,
    number: usize,
}

impl Drop for MadeUpStream {
    fn drop(&mut self) {
        computer(self.computer, |computer| {
            let number = self.number;
            computer.recordings.retain(|open| open.number != number);
        });
    }
}

impl HostTrait for MadeUpHost {
    type Devices = std::vec::IntoIter<Device>;
    type Device = Device;
    fn is_available() -> bool {
        true
    }
    fn devices(&self) -> Result<Self::Devices, DevicesError> {
        let rates = computer(self.0, |computer| computer.rates);
        let present = (0..2).filter(|number| rates[*number].is_some());
        let device = |number| Device {
            computer: self.0,
            number,
        };
        Ok(present.map(device).collect::<Vec<_>>().into_iter())
    }
    fn default_input_device(&self) -> Option<Device> {
        None
    }
    fn default_output_device(&self) -> Option<Device> {
        let number = computer(self.0, |computer| computer.default);
        self.devices().ok()?.find(|device| device.number == number)
    }
}

impl DeviceTrait for Device {
    type SupportedInputConfigs = std::iter::Empty<SupportedStreamConfigRange>;
    type SupportedOutputConfigs = std::iter::Empty<SupportedStreamConfigRange>;
    type Stream = MadeUpStream;
    fn description(&self) -> Result<DeviceDescription, DeviceNameError> {
        let name = ["Speakers", "Headphones"][self.number];
        Ok(DeviceDescriptionBuilder::new(name).build())
    }
    fn id(&self) -> Result<DeviceId, DeviceIdError> {
        Ok(DeviceId(HostId::Custom, self.number.to_string()))
    }
    fn supports_output(&self) -> bool {
        true
    }
    fn supported_input_configs(
        &self,
    ) -> Result<Self::SupportedInputConfigs, SupportedStreamConfigsError> {
        Ok(std::iter::empty())
    }
    fn supported_output_configs(
        &self,
    ) -> Result<Self::SupportedOutputConfigs, SupportedStreamConfigsError> {
        Ok(std::iter::empty())
    }
    fn default_input_config(&self) -> Result<SupportedStreamConfig, DefaultStreamConfigError> {
        Err(DefaultStreamConfigError::StreamTypeNotSupported)
    }
    fn default_output_config(&self) -> Result<SupportedStreamConfig, DefaultStreamConfigError> {
        let rate = computer(self.computer, |computer| computer.rates[self.number]);
        let rate = rate.ok_or(DefaultStreamConfigError::DeviceNotAvailable)?;
        let buffer = SupportedBufferSize::Unknown;
        Ok(SupportedStreamConfig::new(
            1,
            rate,
            buffer,
            SampleFormat::F32,
        ))
    }
    fn build_input_stream_raw<D, E>(
        &self,
        _: &StreamConfig,
        _: SampleFormat,
        data: D,
        error: E,
        _: Option<Duration>,
    ) -> Result<MadeUpStream, BuildStreamError>
    where
        D: FnMut(&cpal::Data, &InputCallbackInfo) + Send + 'static,
        E: FnMut(StreamError) + Send + 'static,
    {
        if let Some(slow) = computer(self.computer, |computer| computer.slow.clone()) {
            let _ = slow.recv_timeout(Duration::from_secs(10));
        }
        if self.number == HEADPHONES && computer(self.computer, |pc| pc.headphones_in_use) {
            return Err(BuildStreamError::DeviceNotAvailable);
        }
        let number = computer(self.computer, |computer| {
            computer.opened += 1;
            computer.recordings.push(Recording {
                number: computer.opened,
                device: self.number,
                data: Box::new(data),
                error: Box::new(error),
            });
            computer.opened
        });
        Ok(MadeUpStream {
            computer: self.computer,
            number,
        })
    }
    fn build_output_stream_raw<D, E>(
        &self,
        _: &StreamConfig,
        _: SampleFormat,
        _: D,
        _: E,
        _: Option<Duration>,
    ) -> Result<MadeUpStream, BuildStreamError>
    where
        D: FnMut(&mut cpal::Data, &OutputCallbackInfo) + Send + 'static,
        E: FnMut(StreamError) + Send + 'static,
    {
        Err(BuildStreamError::StreamConfigNotSupported)
    }
}

impl StreamTrait for MadeUpStream {
    fn play(&self) -> Result<(), PlayStreamError> {
        Ok(())
    }
    fn pause(&self) -> Result<(), PauseStreamError> {
        Ok(())
    }
}

/// An app plays ten milliseconds of a sound this loud on a device.
fn play(number: usize, device: usize, loudness: f32) {
    computer(number, |computer| {
        let Some(rate) = computer.rates[device] else {
            return;
        };
        let mut samples = vec![loudness; rate as usize / 100];
        let (sound, format) = (samples.as_mut_ptr().cast(), SampleFormat::F32);
        // SAFETY: The samples outlive the packet, and the format is theirs.
        let packet = unsafe { cpal::Data::from_parts(sound, samples.len(), format) };
        let at = StreamInstant::new(0, 0);
        let info = InputCallbackInfo::new(InputStreamTimestamp {
            callback: at,
            capture: at,
        });
        let recordings = computer.recordings.iter_mut();
        for recording in recordings.filter(|recording| recording.device == device) {
            (recording.data)(&packet, &info);
        }
    });
}

fn unplug(number: usize, device: usize, new_default: usize) {
    computer(number, |computer| {
        computer.rates[device] = None;
        computer.default = new_default;
        computer.recordings.retain(|open| open.device != device);
    });
}

fn plug_in(number: usize, device: usize) {
    computer(number, |computer| {
        computer.rates[device] = Some(48_000);
        computer.default = device;
    });
}

fn listening<const N: usize>(chosen: Option<&str>) -> SystemAudioCapture {
    let mut capture = SystemAudioCapture::new();
    capture.host = host::<N>;
    capture.configure(chosen.map(str::to_owned)).unwrap();
    capture.start().unwrap();
    capture
}

/// Tries every ten milliseconds until it is true. A busy computer can take longer than planned.
fn soon(mut is_true: impl FnMut() -> bool) -> bool {
    let patience = Instant::now() + Duration::from_secs(10);
    iter::repeat_with(|| {
        thread::sleep(Duration::from_millis(10));
        is_true()
    })
    .take_while(|_| Instant::now() < patience)
    .any(|now| now)
}

/// Whether the meeting gets the sound that is this loud. Checks that its times count on.
fn hears(capture: &SystemAudioCapture, loudness: f32, last_ms: &mut u64) -> bool {
    capture.frames().drain().fold(false, |heard, frame| {
        assert!(frame.timestamp_ms >= *last_ms, "times count on");
        *last_ms = frame.timestamp_ms;
        heard || frame.samples[0] == loudness
    })
}

#[test]
fn a_call_is_heard_on_new_headphones_and_back_on_the_speakers() {
    let capture = listening::<0>(None);
    let mut last_ms = 0;
    play(0, SPEAKERS, 0.1);
    assert!(hears(&capture, 0.1, &mut last_ms));
    plug_in(0, HEADPHONES);
    assert!(soon(|| {
        play(0, HEADPHONES, 0.2);
        hears(&capture, 0.2, &mut last_ms)
    }));
    unplug(0, HEADPHONES, SPEAKERS);
    assert!(soon(|| {
        play(0, SPEAKERS, 0.3);
        hears(&capture, 0.3, &mut last_ms)
    }));
    assert!(capture.level().is_ok());
}

#[test]
fn a_device_that_is_opened_again_replaces_its_old_recording_without_a_pause() {
    let mut capture = SystemAudioCapture::new();
    capture.host = host::<7>;
    let mut listener = capture.listener();
    listener.follow().unwrap();
    plug_in(7, HEADPHONES);
    listener.follow().unwrap();
    unplug(7, HEADPHONES, SPEAKERS);
    play(7, SPEAKERS, 0.1);
    assert!(
        hears(&capture, 0.1, &mut 0),
        "the old recording still works"
    );
    listener.follow().unwrap();
    play(7, SPEAKERS, 0.1);
    assert_eq!(capture.frames().drain().count(), 1);
    let state = computer(7, |computer| (computer.opened, computer.recordings.len()));
    assert_eq!(state, (3, 1), "opened, still open");
}

/// Webex, for one, plays on the device chosen in its own settings.
#[test]
fn a_call_that_stays_on_its_device_is_not_lost_to_the_new_default() {
    let capture = listening::<1>(None);
    plug_in(1, HEADPHONES);
    let opened = |number| computer(number, |computer| computer.recordings.len() == 2);
    assert!(soon(|| opened(1)), "Savvy listens to both");
    thread::sleep(Duration::from_millis(TURN_MS + 100));
    capture.frames().drain();
    play(1, HEADPHONES, 0.2);
    play(1, SPEAKERS, 0.1);
    play(1, HEADPHONES, 0.2);
    play(1, SPEAKERS, 0.0);
    let heard = capture.frames();
    let heard = heard.drain().map(|frame| frame.samples[0]);
    let heard: Vec<_> = heard.filter(|sample| *sample != 0.0).collect();
    assert_eq!(heard, [0.2, 0.1], "music waits while the call speaks");
}

#[test]
fn the_microphone_goes_on_alone_while_the_chosen_device_is_gone() {
    let capture = listening::<2>(Some("Speakers"));
    unplug(2, SPEAKERS, HEADPHONES);
    computer(2, |computer| computer.rates[HEADPHONES] = Some(48_000));
    assert!(soon(|| capture.level().is_err()), "the user hears of it");
    let error = capture.level().unwrap_err().to_string();
    assert!(error.contains("Speakers"), "{error}");
    let elsewhere = computer(2, |computer| computer.recordings.len());
    assert_eq!(elsewhere, 0, "a chosen device is not replaced");
    // The hosted service ends a meeting that sends nothing at all for five seconds.
    capture.frames().drain();
    assert!(soon(|| !capture.frames().is_empty()), "silence goes on");
    plug_in(2, SPEAKERS);
    assert!(soon(|| {
        play(2, SPEAKERS, 0.1);
        hears(&capture, 0.1, &mut 0)
    }));
    assert!(soon(|| capture.level().is_ok()));
}

#[test]
fn a_device_that_fails_or_changes_its_format_is_opened_again() {
    let capture = listening::<3>(None);
    computer(3, |computer| {
        let mut failed = computer.recordings.remove(0);
        (failed.error)(StreamError::DeviceNotAvailable);
    });
    assert!(soon(|| {
        play(3, SPEAKERS, 0.1);
        hears(&capture, 0.1, &mut 0)
    }));
    computer(3, |computer| {
        computer.rates[SPEAKERS] = Some(16_000);
        computer.recordings.clear();
    });
    assert!(soon(|| {
        play(3, SPEAKERS, 0.2);
        let mut frames = capture.receiver.drain();
        frames.any(|frame| frame.samples[0] == 0.2 && frame.sample_rate == 16_000)
    }));
}

#[test]
fn a_mute_does_not_wait_for_a_device_that_opens_and_nothing_is_heard_after_it() {
    let mut capture = listening::<4>(None);
    let (opened, slow) = flume::bounded(0);
    computer(4, |computer| computer.slow = Some(slow));
    plug_in(4, HEADPHONES);
    // The device is being opened when somebody waits for this.
    thread::sleep(FOLLOW_EVERY + Duration::from_millis(500));
    let muted = Instant::now();
    capture.stop().unwrap();
    assert!(muted.elapsed() < Duration::from_secs(5));
    play(4, SPEAKERS, 0.1);
    assert!(capture.frames().is_empty());
    assert_eq!(capture.level().unwrap(), 0.0);
    assert!(!capture.is_running());
    opened.send_timeout((), Duration::from_secs(5)).unwrap();
    let closed = || {
        computer(4, |computer| {
            (computer.opened, computer.recordings.len()) == (2, 0)
        })
    };
    assert!(soon(closed), "both devices are closed");
}

#[test]
fn a_meeting_without_any_playback_device_says_so_and_catches_up() {
    let capture = listening::<5>(None);
    unplug(5, SPEAKERS, SPEAKERS);
    assert!(soon(|| capture.level().is_err()));
    plug_in(5, HEADPHONES);
    assert!(soon(|| {
        play(5, HEADPHONES, 0.2);
        hears(&capture, 0.2, &mut 0)
    }));
    assert!(soon(|| capture.level().is_ok()));
}

#[test]
fn headphones_that_cannot_be_opened_matter_only_if_the_call_moved_there() {
    let capture = listening::<6>(None);
    computer(6, |computer| computer.headphones_in_use = true);
    plug_in(6, HEADPHONES);
    let checked = Instant::now() + FOLLOW_EVERY * 3;
    while Instant::now() < checked {
        play(6, SPEAKERS, 0.1);
        assert!(capture.level().is_ok(), "the call is still heard");
        thread::sleep(Duration::from_millis(20));
    }
    assert!(soon(|| capture.level().is_err()), "now it is not");
}

#[test]
fn only_one_device_is_heard_at_a_time() {
    let heard = Mutex::default();
    assert!(takes_turn(&heard, 0, false, 0), "silence of the first one");
    assert!(takes_turn(&heard, 0, true, 1_000));
    assert!(!takes_turn(&heard, 1, true, 1_000 + TURN_MS - 1));
    assert!(!takes_turn(&heard, 1, false, 1_000 + TURN_MS));
    assert!(takes_turn(&heard, 1, true, 1_000 + TURN_MS));
    assert!(!takes_turn(&heard, 0, false, 1_000 + TURN_MS));
    assert!(takes_turn(&heard, 0, true, 1_000 + TURN_MS));
    assert!(!takes_turn(&heard, 1, true, 1_001 + TURN_MS));
}
