//! A meeting on a made-up computer whose microphones come and go.
use super::*;
use cpal::{
    platform::CustomHost, BuildStreamError, DefaultStreamConfigError, DeviceDescription,
    DeviceDescriptionBuilder, DeviceId, DeviceIdError, DeviceNameError, DevicesError, HostId,
    InputCallbackInfo, InputStreamTimestamp, OutputCallbackInfo, PauseStreamError, PlayStreamError,
    SampleFormat, StreamConfig, StreamError, StreamInstant, SupportedBufferSize,
    SupportedStreamConfig, SupportedStreamConfigRange, SupportedStreamConfigsError,
};
use std::{cell::RefCell, sync::atomic::AtomicBool};

/// One that is plugged in again gets a new id, as on a Mac.
#[derive(Clone, Copy)]
struct Microphone {
    id: usize,
    name: &'static str,
    sample_rate: u32,
}

type OnSound = Box<dyn FnMut(&cpal::Data, &InputCallbackInfo) + Send>;

struct OpenStream {
    microphone: Microphone,
    playing: Arc<AtomicBool>,
    data: OnSound,
    error: Box<dyn FnMut(StreamError) + Send>,
}

#[derive(Default)]
struct Computer {
    /// The first one is the system default.
    microphones: Vec<Microphone>,
    /// Streams stay here after they close, like one that is stuck.
    streams: Vec<OpenStream>,
    plugged_in: usize,
    /// Windows refuses calls for a device that is gone. macOS accepts them.
    refuses_calls: bool,
    /// Closing a stream that opens now will wait for this.
    stuck: Option<Receiver<()>>,
}

thread_local! {
    static COMPUTER: RefCell<Computer> = RefCell::default();
}

fn computer<T>(use_it: impl FnOnce(&mut Computer) -> T) -> T {
    COMPUTER.with_borrow_mut(use_it)
}

fn host() -> cpal::Host {
    cpal::Host::from(CustomHost::from_host(MadeUpHost))
}

#[derive(Clone)]
struct MadeUpHost;

impl HostTrait for MadeUpHost {
    type Devices = std::vec::IntoIter<Microphone>;
    type Device = Microphone;
    fn is_available() -> bool {
        true
    }
    fn devices(&self) -> Result<Self::Devices, DevicesError> {
        Ok(computer(|computer| computer.microphones.clone()).into_iter())
    }
    fn default_input_device(&self) -> Option<Microphone> {
        computer(|computer| computer.microphones.first().copied())
    }
    fn default_output_device(&self) -> Option<Microphone> {
        None
    }
}

impl DeviceTrait for Microphone {
    type SupportedInputConfigs = std::iter::Empty<SupportedStreamConfigRange>;
    type SupportedOutputConfigs = std::iter::Empty<SupportedStreamConfigRange>;
    type Stream = MadeUpStream;
    fn description(&self) -> Result<DeviceDescription, DeviceNameError> {
        Ok(DeviceDescriptionBuilder::new(self.name).build())
    }
    fn id(&self) -> Result<DeviceId, DeviceIdError> {
        Ok(DeviceId(HostId::Custom, self.id.to_string()))
    }
    fn supports_input(&self) -> bool {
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
        let now = computer(|computer| {
            let mut present = computer.microphones.iter();
            present.find(|now| now.id == self.id).copied()
        });
        let now = now.ok_or(DefaultStreamConfigError::DeviceNotAvailable)?;
        let buffer = SupportedBufferSize::Unknown;
        Ok(SupportedStreamConfig::new(
            1,
            now.sample_rate,
            buffer,
            SampleFormat::F32,
        ))
    }
    fn default_output_config(&self) -> Result<SupportedStreamConfig, DefaultStreamConfigError> {
        Err(DefaultStreamConfigError::StreamTypeNotSupported)
    }
    fn build_input_stream_raw<D, E>(
        &self,
        config: &StreamConfig,
        _: SampleFormat,
        data: D,
        error: E,
        _: Option<Duration>,
    ) -> Result<MadeUpStream, BuildStreamError>
    where
        D: FnMut(&cpal::Data, &InputCallbackInfo) + Send + 'static,
        E: FnMut(StreamError) + Send + 'static,
    {
        let playing = Arc::new(AtomicBool::new(false));
        let microphone = Microphone {
            sample_rate: config.sample_rate,
            ..*self
        };
        computer(|computer| {
            computer.streams.push(OpenStream {
                microphone,
                playing: playing.clone(),
                data: Box::new(data),
                error: Box::new(error),
            });
            Ok(MadeUpStream {
                playing,
                stuck: computer.stuck.clone(),
            })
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

struct MadeUpStream {
    playing: Arc<AtomicBool>,
    stuck: Option<Receiver<()>>,
}

impl StreamTrait for MadeUpStream {
    fn play(&self) -> Result<(), PlayStreamError> {
        if computer(|computer| computer.refuses_calls) {
            return Err(PlayStreamError::DeviceNotAvailable);
        }
        self.playing.store(true, Ordering::Relaxed);
        Ok(())
    }
    fn pause(&self) -> Result<(), PauseStreamError> {
        if computer(|computer| computer.refuses_calls) {
            return Err(PauseStreamError::DeviceNotAvailable);
        }
        self.playing.store(false, Ordering::Relaxed);
        Ok(())
    }
}

impl Drop for MadeUpStream {
    fn drop(&mut self) {
        if let Some(stuck) = &self.stuck {
            let _ = stuck.recv();
        }
        self.playing.store(false, Ordering::Relaxed);
    }
}

fn plug_in(name: &'static str, sample_rate: u32) {
    computer(|computer| {
        computer.plugged_in += 1;
        let id = computer.plugged_in;
        computer.microphones.insert(
            0,
            Microphone {
                id,
                name,
                sample_rate,
            },
        );
    });
}

fn unplug(name: &str) {
    computer(|computer| {
        computer
            .microphones
            .retain(|microphone| microphone.name != name)
    });
}

/// Someone speaks for 10 ms. Returns the microphone the meeting hears it through.
fn heard_through(capture: &MicrophoneCapture) -> Option<&'static str> {
    computer(|computer| {
        for stream in &mut computer.streams {
            let microphone = stream.microphone;
            let works = computer
                .microphones
                .iter()
                .any(|now| now.id == microphone.id && now.sample_rate == microphone.sample_rate);
            if !works || !stream.playing.load(Ordering::Relaxed) {
                continue;
            }
            let mut samples =
                vec![microphone.id as f32 / 100.0; microphone.sample_rate as usize / 100];
            let at = StreamInstant::new(0, 0);
            let info = InputCallbackInfo::new(InputStreamTimestamp {
                callback: at,
                capture: at,
            });
            let (first, length) = (samples.as_mut_ptr().cast(), samples.len());
            // SAFETY: `samples` holds this many F32 samples and outlives the call.
            let data = unsafe { cpal::Data::from_parts(first, length, SampleFormat::F32) };
            (stream.data)(&data, &info);
        }
        let frame = capture.receiver.try_iter().last()?;
        let id = (frame.samples[0] * 100.0).round() as usize;
        let mut streams = computer.streams.iter();
        streams
            .find(|stream| stream.microphone.id == id)
            .map(|stream| stream.microphone.name)
    })
}

fn seconds_pass(capture: &MicrophoneCapture, seconds: u64) {
    *capture.heard.lock().unwrap() -= Duration::from_secs(seconds);
}

/// A meeting that listens through the AirPods, with a built-in microphone next to them.
fn meeting_with_airpods(selected: Option<&str>) -> MicrophoneCapture {
    plug_in("Built-in", 48_000);
    plug_in("AirPods", 24_000);
    let mut capture = MicrophoneCapture::new();
    capture.host = host;
    capture
        .configure(selected.map(str::to_owned), None)
        .unwrap();
    capture.start().unwrap();
    capture.resume().unwrap();
    assert_eq!(heard_through(&capture), Some("AirPods"));
    capture
}

#[test]
fn a_microphone_that_falls_silent_is_reported_but_not_while_muted() {
    let mut capture = meeting_with_airpods(None);
    for _ in 0..3 {
        seconds_pass(&capture, 4);
        assert_eq!(heard_through(&capture), Some("AirPods"));
    }
    assert!(capture.level().is_ok(), "it works");
    unplug("AirPods");
    assert_eq!(heard_through(&capture), None, "nothing switches by itself");
    seconds_pass(&capture, 4);
    assert!(capture.level().is_ok());
    seconds_pass(&capture, 1);
    assert!(capture
        .level()
        .unwrap_err()
        .to_string()
        .contains("no sound"));
    capture.pause().unwrap();
    capture.resume().unwrap();
    seconds_pass(&capture, 4);
    assert!(capture.level().is_ok(), "the wait starts again");
    heard_through(&capture);
    capture.pause().unwrap();
    seconds_pass(&capture, 60);
    assert_eq!(capture.level().unwrap(), 0.0);
}

#[test]
fn unmuting_opens_a_lost_microphone_again_or_the_default() {
    for selected in [None, Some("AirPods")] {
        for is_windows in [false, true] {
            COMPUTER.take();
            let mut capture = meeting_with_airpods(selected);
            unplug("AirPods");
            if is_windows {
                computer(|computer| {
                    computer.refuses_calls = true;
                    (computer.streams[0].error)(StreamError::DeviceNotAvailable);
                });
                assert!(capture.level().is_err());
            }
            capture.pause().unwrap();
            computer(|computer| computer.refuses_calls = false);
            capture.resume().unwrap();
            assert_eq!(heard_through(&capture), Some("Built-in"));
            // Whatever the lost stream still says is not about this one.
            computer(|computer| (computer.streams[0].error)(StreamError::DeviceNotAvailable));
            assert!(capture.level().is_ok());
            // Back from the case, they are heard after the next loss.
            plug_in("AirPods", 24_000);
            unplug("Built-in");
            capture.pause().unwrap();
            capture.resume().unwrap();
            assert_eq!(heard_through(&capture), Some("AirPods"));
        }
    }
}

#[test]
fn a_microphone_that_changed_while_muted_is_opened_again() {
    let mut capture = meeting_with_airpods(Some("AirPods"));
    capture.pause().unwrap();
    unplug("AirPods");
    plug_in("AirPods", 24_000);
    capture.resume().unwrap();
    assert_eq!(heard_through(&capture), Some("AirPods"));
    capture.pause().unwrap();
    computer(|computer| computer.microphones[0].sample_rate = 16_000);
    capture.resume().unwrap();
    assert_eq!(heard_through(&capture), Some("AirPods"));
    // The system's audio service restarts: the device is the same, its stream is not.
    capture.pause().unwrap();
    computer(|computer| (computer.streams[2].error)(StreamError::StreamInvalidated));
    capture.resume().unwrap();
    assert_eq!(computer(|computer| computer.streams.len()), 4);
    assert_eq!(heard_through(&capture), Some("AirPods"));
}

#[test]
fn a_working_microphone_stays_open_through_a_mute() {
    let mut capture = meeting_with_airpods(None);
    capture.pause().unwrap();
    // The new default has another format, which would end the recording.
    plug_in("USB headset", 48_000);
    seconds_pass(&capture, 60);
    capture.resume().unwrap();
    assert!(capture.level().is_ok());
    assert_eq!(heard_through(&capture), Some("AirPods"));
    assert_eq!(computer(|computer| computer.streams.len()), 1);
}

#[test]
fn a_silent_microphone_that_is_still_there_is_opened_again() {
    let mut capture = meeting_with_airpods(None);
    seconds_pass(&capture, 5);
    capture.pause().unwrap();
    capture.resume().unwrap();
    assert_eq!(heard_through(&capture), Some("AirPods"));
    assert_eq!(computer(|computer| computer.streams.len()), 2);
}

#[test]
fn a_microphone_that_refuses_to_pause_is_closed() {
    let mut capture = meeting_with_airpods(None);
    computer(|computer| computer.refuses_calls = true);
    capture.pause().unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while heard_through(&capture).is_some() {
        assert!(Instant::now() < deadline, "still listening behind the mute");
        thread::sleep(Duration::from_millis(1));
    }
    computer(|computer| computer.refuses_calls = false);
    capture.resume().unwrap();
    assert_eq!(heard_through(&capture), Some("AirPods"));
}

#[test]
fn unmuting_tries_again_until_there_is_a_microphone() {
    let mut capture = meeting_with_airpods(None);
    unplug("AirPods");
    unplug("Built-in");
    capture.pause().unwrap();
    for _ in 0..2 {
        assert!(capture.resume().is_err());
        assert!(!capture.is_running());
    }
    // The meeting pauses again after a refused unmute.
    capture.pause().unwrap();
    plug_in("USB headset", 48_000);
    capture.resume().unwrap();
    assert_eq!(heard_through(&capture), Some("USB headset"));
}

/// Loses the microphone of a recorded meeting, unmutes and stops. Returns the sample rate and the
/// number of samples in the file, and what the user hears about it. The lost device takes until
/// `stuck` ends to close.
fn record_through_a_loss(
    next: &'static str,
    sample_rate: u32,
    stuck: Option<Receiver<()>>,
) -> (u32, u32, Option<String>) {
    let (done, finished) = flume::unbounded();
    // On a thread of its own, so that a meeting that can't stop fails instead of waiting forever.
    thread::spawn(move || {
        let path = super::tests::recording_path("lost-microphone");
        let (failed, failure) = flume::unbounded();
        plug_in(next, sample_rate);
        plug_in("USB headset", 48_000);
        computer(|computer| computer.stuck = stuck);
        let mut capture = MicrophoneCapture::new();
        capture.host = host;
        let tell = move |message| failed.send(message).unwrap();
        capture.record_to(path.clone(), tell).unwrap();
        capture.start().unwrap();
        assert_eq!(heard_through(&capture), Some("USB headset"));
        computer(|computer| computer.stuck = None);
        unplug("USB headset");
        capture.pause().unwrap();
        capture.resume().unwrap();
        assert_eq!(heard_through(&capture), Some(next));
        let failure = failure.recv_timeout(Duration::from_millis(500)).ok();
        assert_eq!(capture.stop().is_err(), failure.is_some());
        let recording = WavReader::open(&path).unwrap();
        let found = (recording.spec().sample_rate, recording.len(), failure);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
        done.send(found).unwrap();
    });
    let timeout = Duration::from_secs(10);
    finished.recv_timeout(timeout).expect("the meeting stops")
}

#[test]
fn a_recording_goes_on_if_the_next_microphone_has_the_same_format() {
    let recorded = record_through_a_loss("Built-in", 48_000, None);
    assert_eq!(recorded, (48_000, 960, None));
    let (sample_rate, samples, told) = record_through_a_loss("AirPods", 24_000, None);
    assert_eq!((sample_rate, samples), (48_000, 480));
    assert!(told.unwrap().contains("transcription continues"));
}

#[test]
fn a_lost_device_that_never_closes_holds_nothing_up() {
    let (_never, stuck) = flume::unbounded();
    let recorded = record_through_a_loss("Built-in", 48_000, Some(stuck));
    assert_eq!(recorded, (48_000, 960, None));
}
