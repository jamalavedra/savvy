use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use flume::{Receiver, Sender, WeakSender};
use hound::{WavReader, WavSpec, WavWriter};
use serde::{Deserialize, Serialize};
use std::{
    f32::consts::TAU,
    fs,
    io::{self, BufWriter, Seek, Write},
    iter,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc, Mutex,
    },
    thread,
    thread::JoinHandle,
    time::Duration,
    time::Instant,
};
use thiserror::Error;

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub use windows::SystemAudioCapture;

#[cfg(target_os = "macos")]
mod awake;
#[cfg(target_os = "macos")]
use awake::DisplayAwake;
#[cfg(target_os = "macos")]
use screencapturekit::prelude::*;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AudioSource {
    Microphone,
    System,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AudioFrame {
    pub source: AudioSource,
    pub samples: Vec<f32>,
    pub sample_rate: u32,
    pub channels: u16,
    pub timestamp_ms: u64,
}

/// The first entry of both device lists. It stands for no choice, so it is not a device to save.
pub const SYSTEM_DEFAULT: &str = "System default";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AudioDevice {
    pub name: String,
    pub is_default: bool,
    pub channels: u16,
}

#[derive(Debug, Error)]
pub enum AudioError {
    #[error("capture permission is missing for {0}")]
    PermissionMissing(&'static str),
    #[error("audio device is unavailable: {0}")]
    DeviceUnavailable(String),
    #[error("capture failed: {0}")]
    Capture(String),
}

pub trait AudioCapture: Send {
    fn start(&mut self) -> Result<(), AudioError>;
    fn pause(&mut self) -> Result<(), AudioError>;
    fn resume(&mut self) -> Result<(), AudioError>;
    fn stop(&mut self) -> Result<(), AudioError>;
    fn is_running(&self) -> bool;
}

/// The microphone stream and whether it is delivering frames. A paused stream keeps its
/// device open and its recording file, so `resume` continues the same meeting.
enum MicrophoneStream {
    Idle,
    Running(cpal::Stream),
    Paused(cpal::Stream),
    /// The device is closed because it was lost. `resume` opens one for the same recording file.
    Lost,
}

impl MicrophoneStream {
    fn is_open(&self) -> bool {
        match self {
            Self::Idle => false,
            Self::Running(_) | Self::Paused(_) | Self::Lost => true,
        }
    }

    /// Closes the device without waiting for it, because one that is gone may not answer.
    fn close(self) {
        if let Self::Running(stream) | Self::Paused(stream) = self {
            thread::spawn(move || drop(stream));
        }
    }
}

/// A working microphone delivers frames all the time, silence included. The hosted service gives
/// up on a stream after the same time.
const LOST_AFTER: Duration = Duration::from_secs(5);

pub struct MicrophoneCapture {
    /// Where devices come from. Tests replace it.
    host: fn() -> cpal::Host,
    stream: MicrophoneStream,
    /// The open device, and its format when it was opened.
    device: Option<(cpal::Device, cpal::StreamConfig)>,
    selected_device: Option<String>,
    selected_channel: Option<u16>,
    sender: Sender<AudioFrame>,
    receiver: Receiver<AudioFrame>,
    last_error: Arc<Mutex<Option<String>>>,
    level: Arc<AtomicU32>,
    /// When the last frame came, or the microphone was opened or resumed.
    heard: Arc<Mutex<Instant>>,
    recording: Option<(PathBuf, RecordingFailed)>,
    recording_sender: Option<Sender<AudioFrame>>,
    recording_thread: Option<JoinHandle<Result<(), AudioError>>>,
}

/// Takes the message for the user when a recording ends before its meeting.
type RecordingFailed = Arc<dyn Fn(String) + Send + Sync>;

/// How long to wait before system audio is opened again after a try that failed. The hosted service
/// gives up on a silent stream after five seconds.
#[cfg(target_os = "macos")]
const REOPEN_EVERY: Duration = Duration::from_millis(if cfg!(test) { 20 } else { 1_000 });
/// How often macOS may refuse that although a display is there. Without the permission, every try
/// can bring up its dialog.
#[cfg(target_os = "macos")]
const MAX_REFUSALS: u32 = 5;

#[cfg(target_os = "macos")]
pub struct SystemAudioCapture {
    stream: Option<SCStream>,
    display: Option<DisplayAwake>,
    last_error: Arc<Mutex<Option<String>>>,
    level: Arc<AtomicU32>,
    sender: Sender<AudioFrame>,
    receiver: Receiver<AudioFrame>,
    /// When the first stream was opened. The transcription needs times that count on, so a stream
    /// that takes over keeps it.
    started: Option<Instant>,
    ended_by_user: Arc<std::sync::atomic::AtomicBool>,
    /// How to open a stream. Tests replace it.
    open: fn(&mut Self) -> Result<(), AudioError>,
    /// Hands over the capture that takes over from one that macOS ended.
    successor: Option<Receiver<Self>>,
}

#[cfg(target_os = "macos")]
impl Default for SystemAudioCapture {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(target_os = "macos")]
impl SystemAudioCapture {
    /// Explicit user-requested permission probe. ScreenCaptureKit may show the
    /// system prompt, so do not run this during passive startup polling.
    pub fn check_permission() -> Result<(), AudioError> {
        shareable_displays().map(|_| ())
    }

    pub fn new() -> Self {
        let (sender, receiver) = flume::bounded(64);
        Self {
            stream: None,
            display: None,
            last_error: Arc::new(Mutex::new(None)),
            level: Arc::new(AtomicU32::new(0)),
            sender,
            receiver,
            started: None,
            ended_by_user: Arc::default(),
            open: Self::start,
            successor: None,
        }
    }

    pub fn level(&self) -> Result<f32, AudioError> {
        system_audio_level(&self.last_error, &self.level)
    }

    /// Keeps the display on for another half hour if this is capturing, because capture ends when
    /// the display goes to sleep. Call it when a meeting starts to listen and for every sentence.
    pub fn keep_display_on(&mut self) -> Result<(), AudioError> {
        if !self.is_running() {
            self.display = None;
        } else if let Some(display) = &self.display {
            display.extend()?;
        } else {
            self.display = Some(DisplayAwake::new()?);
        }
        Ok(())
    }

    fn error_handler(&self) -> impl SCStreamDelegateTrait {
        let errors = self.last_error.clone();
        let by_user = self.ended_by_user.clone();
        screencapturekit::stream::delegate_trait::ErrorHandler::new(move |error| {
            let user_stopped = screencapturekit::error::SCStreamErrorCode::UserStopped;
            let stopped = error.stream_error_code() == Some(user_stopped);
            by_user.store(stopped, Ordering::Relaxed);
            if let Ok(mut slot) = errors.lock() {
                *slot = Some(error.to_string());
            }
        })
    }

    pub fn frames(&self) -> Receiver<AudioFrame> {
        self.receiver.clone()
    }

    /// Brings the sound back after macOS ended the capture. It does that together with the display
    /// the capture belongs to: a monitor that is unplugged, a closed lid, a dark screen. The sound
    /// is the same on every display that is left. Call this often while a meeting listens. It
    /// never waits for macOS, which can take long, so that the user can mute meanwhile. Returns
    /// whether the sound is back.
    pub fn reopen_if_ended(&mut self) -> bool {
        if self.level().is_ok() || self.ended_by_user.load(Ordering::Relaxed) {
            return false;
        }
        let successor = self
            .successor
            .take()
            .unwrap_or_else(|| self.open_successor());
        let Ok(next) = successor.try_recv() else {
            self.successor = Some(successor);
            return false;
        };
        self.stream = next.stream;
        self.last_error = next.last_error;
        self.level = next.level;
        self.ended_by_user = next.ended_by_user;
        true
    }

    fn open_successor(&self) -> Receiver<Self> {
        let mut next = Self {
            sender: self.sender.clone(),
            receiver: self.receiver.clone(),
            started: self.started,
            open: self.open,
            ..Self::new()
        };
        // There is no queue, so a capture that nobody takes any more comes back and is closed.
        let (hand_over, successor) = flume::bounded(0);
        thread::spawn(move || {
            let (mut tries, mut refusals) = (0, 0);
            while refusals < MAX_REFUSALS && !hand_over.is_disconnected() {
                match (next.open)(&mut next) {
                    Ok(()) => {
                        if let Err(flume::SendError(mut unwanted)) = hand_over.send(next) {
                            let _ = unwanted.stop();
                        }
                        return;
                    }
                    // The screen is dark, or macOS is still arranging its displays.
                    Err(AudioError::DeviceUnavailable(_)) => {}
                    Err(_) => refusals += 1,
                }
                tries += 1;
                // A screen can stay dark for hours.
                thread::sleep(REOPEN_EVERY * if tries > 10 { 10 } else { 1 });
            }
        });
        successor
    }
}

/// System audio needs a display and no windows. macOS can hold thousands of invisible windows that
/// it never closed, and listing those takes seconds, so this asks only for the ones on screen.
#[cfg(target_os = "macos")]
fn shareable_displays() -> Result<Vec<SCDisplay>, AudioError> {
    SCShareableContent::create()
        .with_on_screen_windows_only(true)
        .get()
        .map(|content| content.displays())
        .map_err(|error| AudioError::Capture(error.to_string()))
}

/// macOS always captures the screen along with the sound, by default up to 60 times a second at
/// 1920 x 1080. Nothing reads those pictures, so this asks for a tiny one once a second.
#[cfg(target_os = "macos")]
fn system_audio_configuration() -> SCStreamConfiguration {
    SCStreamConfiguration::new()
        .with_captures_audio(true)
        .with_excludes_current_process_audio(true)
        .with_sample_rate(48_000)
        .with_channel_count(1)
        .with_width(2)
        .with_height(2)
        .with_fps(1)
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn system_audio_level(
    last_error: &Mutex<Option<String>>,
    level: &AtomicU32,
) -> Result<f32, AudioError> {
    let error = last_error
        .lock()
        .map_err(|_| AudioError::Capture("system audio error lock poisoned".into()))?;
    if let Some(error) = error.as_ref() {
        return Err(AudioError::Capture(format!(
            "System audio capture stopped: {error}. If it does not come back by itself, mute and unmute."
        )));
    }
    Ok(f32::from_bits(level.load(Ordering::Relaxed)))
}

/// The microphone level for the meeting's meter, or what to tell the user about a lost device.
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub fn meeting_level(
    microphone: &MicrophoneCapture,
    system_audio: Option<&SystemAudioCapture>,
) -> Result<f32, String> {
    if let Some(system_audio) = system_audio {
        system_audio.level().map_err(|error| error.to_string())?;
    }
    microphone.level().map_err(|error| {
        let error = error.to_string();
        let reason = error.trim_end_matches('.');
        format!("{reason}. Mute and unmute to listen through it again, or through your computer's default microphone if it is gone.")
    })
}

impl Default for MicrophoneCapture {
    fn default() -> Self {
        Self::new()
    }
}

impl MicrophoneCapture {
    pub fn new() -> Self {
        let (sender, receiver) = flume::bounded(64);
        Self {
            host: cpal::default_host,
            stream: MicrophoneStream::Idle,
            device: None,
            selected_device: None,
            selected_channel: None,
            sender,
            receiver,
            last_error: Arc::new(Mutex::new(None)),
            level: Arc::new(AtomicU32::new(0)),
            heard: Arc::new(Mutex::new(Instant::now())),
            recording: None,
            recording_sender: None,
            recording_thread: None,
        }
    }

    pub fn frames(&self) -> Receiver<AudioFrame> {
        self.receiver.clone()
    }

    pub fn last_error(&self) -> Option<String> {
        self.last_error.lock().ok().and_then(|value| value.clone())
    }

    pub fn level(&self) -> Result<f32, AudioError> {
        if let Some(error) = self.last_error() {
            return Err(AudioError::Capture(format!(
                "Microphone capture stopped: {error}"
            )));
        }
        // Nothing reports the loss of a Mac's default microphone.
        let silent = self
            .heard
            .lock()
            .is_ok_and(|heard| heard.elapsed() >= LOST_AFTER);
        if self.is_running() && silent {
            return Err(AudioError::Capture(
                "Microphone capture stopped: no sound arrives from it".into(),
            ));
        }
        Ok(f32::from_bits(self.level.load(Ordering::Relaxed)))
    }

    /// Whether the open device is still there with the format it was opened with. Neither system
    /// says so about a paused stream.
    fn device_is_unchanged(&self) -> bool {
        let Some((device, opened)) = &self.device else {
            return false;
        };
        let now = device.default_input_config();
        self.last_error().is_none() && now.is_ok_and(|now| now.config() == *opened)
    }

    pub fn configure(
        &mut self,
        selected_device: Option<String>,
        selected_channel: Option<u16>,
    ) -> Result<(), AudioError> {
        if self.stream.is_open() {
            return Err(AudioError::Capture(
                "stop listening before changing the microphone".into(),
            ));
        }
        self.selected_device = selected_device;
        self.selected_channel = selected_channel;
        Ok(())
    }

    /// Records what the microphone hears to `path`. If that fails while it is still listening,
    /// `on_failure` gets a message for the user at once.
    pub fn record_to(
        &mut self,
        path: PathBuf,
        on_failure: impl Fn(String) + Send + Sync + 'static,
    ) -> Result<(), AudioError> {
        if self.stream.is_open() {
            return Err(AudioError::Capture(
                "stop listening before changing the recording path".into(),
            ));
        }
        self.recording = Some((path, Arc::new(on_failure)));
        Ok(())
    }

    /// Opens the selected microphone, or the system default if it is not there.
    fn build_stream(
        &mut self,
        recording_sender: Option<Sender<AudioFrame>>,
    ) -> Result<cpal::Stream, AudioError> {
        // A lost stream keeps its own, so that it can't report on this one.
        self.last_error = Arc::default();
        self.heard = Arc::new(Mutex::new(Instant::now()));
        let device = find_device(&(self.host)(), self.selected_device.as_deref(), true)?;
        let supported = device
            .default_input_config()
            .map_err(|error| AudioError::DeviceUnavailable(error.to_string()))?;
        let sample_format = supported.sample_format();
        let config: cpal::StreamConfig = supported.into();
        let sample_rate = config.sample_rate;
        let channels = config.channels;
        let started = Instant::now();
        let sender = self.sender.clone();
        let errors = self.last_error.clone();
        let level = self.level.clone();
        let heard = self.heard.clone();
        let selected_channel = self.selected_channel;
        // A lost stream that never closes must not keep the recording open.
        let recording_sender = recording_sender.map(|sender| sender.downgrade());

        let stream = match sample_format {
            cpal::SampleFormat::F32 => {
                let recording_sender = recording_sender.clone();
                device.build_input_stream(
                    &config,
                    move |data: &[f32], _| {
                        send_input_frame(
                            (&sender, recording_sender.as_ref()),
                            data.to_vec(),
                            sample_rate,
                            channels,
                            selected_channel,
                            started,
                            (&level, &heard),
                        )
                    },
                    capture_error(errors),
                    None,
                )
            }
            cpal::SampleFormat::I16 => {
                let recording_sender = recording_sender.clone();
                device.build_input_stream(
                    &config,
                    move |data: &[i16], _| {
                        let samples = data
                            .iter()
                            .map(|sample| f32::from(*sample) / f32::from(i16::MAX))
                            .collect();
                        send_input_frame(
                            (&sender, recording_sender.as_ref()),
                            samples,
                            sample_rate,
                            channels,
                            selected_channel,
                            started,
                            (&level, &heard),
                        );
                    },
                    capture_error(errors),
                    None,
                )
            }
            cpal::SampleFormat::U16 => {
                let recording_sender = recording_sender.clone();
                device.build_input_stream(
                    &config,
                    move |data: &[u16], _| {
                        let samples = data
                            .iter()
                            .map(|sample| (f32::from(*sample) / f32::from(u16::MAX)) * 2.0 - 1.0)
                            .collect();
                        send_input_frame(
                            (&sender, recording_sender.as_ref()),
                            samples,
                            sample_rate,
                            channels,
                            selected_channel,
                            started,
                            (&level, &heard),
                        );
                    },
                    capture_error(errors),
                    None,
                )
            }
            format => {
                return Err(AudioError::DeviceUnavailable(format!(
                    "unsupported microphone sample format: {format:?}"
                )))
            }
        }
        .map_err(|error| AudioError::Capture(error.to_string()))?;
        self.device = Some((device, config));
        Ok(stream)
    }
}

pub fn input_devices() -> Result<Vec<AudioDevice>, AudioError> {
    list_devices(true)
}

pub fn output_devices() -> Result<Vec<AudioDevice>, AudioError> {
    list_devices(false)
}

pub fn play_feedback(device_name: Option<String>, volume: f32, started: bool) {
    thread::spawn(move || {
        let _ = play_tone(
            device_name.as_deref(),
            volume.clamp(0.0, 1.0),
            if started { 660.0 } else { 440.0 },
        );
    });
}

fn play_tone(device_name: Option<&str>, volume: f32, frequency: f32) -> Result<(), AudioError> {
    let host = cpal::default_host();
    let device = find_device(&host, device_name, false)?;
    let supported = device
        .default_output_config()
        .map_err(|error| AudioError::DeviceUnavailable(error.to_string()))?;
    let format = supported.sample_format();
    let config: cpal::StreamConfig = supported.into();
    let sample_rate = config.sample_rate as f32;
    let channels = usize::from(config.channels);
    let frames = (sample_rate * 0.09) as usize;
    let error = |error| eprintln!("Savvy audio feedback failed: {error}");

    let stream = match format {
        cpal::SampleFormat::F32 => {
            let mut cursor = 0;
            device.build_output_stream(
                &config,
                move |data: &mut [f32], _| {
                    write_tone(
                        data,
                        channels,
                        &mut cursor,
                        frames,
                        sample_rate,
                        frequency,
                        volume,
                    )
                },
                error,
                None,
            )
        }
        cpal::SampleFormat::I16 => {
            let mut cursor = 0;
            device.build_output_stream(
                &config,
                move |data: &mut [i16], _| {
                    let mut buffer = vec![0.0; data.len()];
                    write_tone(
                        &mut buffer,
                        channels,
                        &mut cursor,
                        frames,
                        sample_rate,
                        frequency,
                        volume,
                    );
                    data.iter_mut().zip(buffer).for_each(|(output, sample)| {
                        *output = (sample * f32::from(i16::MAX)) as i16
                    });
                },
                error,
                None,
            )
        }
        cpal::SampleFormat::U16 => {
            let mut cursor = 0;
            device.build_output_stream(
                &config,
                move |data: &mut [u16], _| {
                    let mut buffer = vec![0.0; data.len()];
                    write_tone(
                        &mut buffer,
                        channels,
                        &mut cursor,
                        frames,
                        sample_rate,
                        frequency,
                        volume,
                    );
                    data.iter_mut().zip(buffer).for_each(|(output, sample)| {
                        *output = ((sample * 0.5 + 0.5) * f32::from(u16::MAX)) as u16
                    });
                },
                error,
                None,
            )
        }
        format => {
            return Err(AudioError::DeviceUnavailable(format!(
                "unsupported output sample format: {format:?}"
            )))
        }
    }
    .map_err(|error| AudioError::Capture(error.to_string()))?;
    stream
        .play()
        .map_err(|error| AudioError::Capture(error.to_string()))?;
    thread::sleep(Duration::from_millis(120));
    Ok(())
}

fn write_tone(
    data: &mut [f32],
    channels: usize,
    cursor: &mut usize,
    frames: usize,
    sample_rate: f32,
    frequency: f32,
    volume: f32,
) {
    for frame in data.chunks_mut(channels) {
        let progress = *cursor as f32 / frames as f32;
        let envelope = (progress * 10.0).min(1.0) * ((1.0 - progress) * 10.0).clamp(0.0, 1.0);
        let sample = if *cursor < frames {
            (TAU * frequency * *cursor as f32 / sample_rate).sin() * volume * 0.2 * envelope
        } else {
            0.0
        };
        frame.fill(sample);
        *cursor += 1;
    }
}

fn list_devices(input: bool) -> Result<Vec<AudioDevice>, AudioError> {
    let host = cpal::default_host();
    let default = if input {
        host.default_input_device()
    } else {
        host.default_output_device()
    };
    let default_channels = default
        .as_ref()
        .and_then(|device| {
            if input {
                device.default_input_config().ok()
            } else {
                device.default_output_config().ok()
            }
        })
        .map_or(1, |config| config.channels());
    let mut result = vec![AudioDevice {
        name: SYSTEM_DEFAULT.into(),
        is_default: true,
        channels: default_channels,
    }];
    let devices = if input {
        host.input_devices()
    } else {
        host.output_devices()
    }
    .map_err(|error| AudioError::DeviceUnavailable(error.to_string()))?;
    for device in devices {
        let name = device
            .description()
            .map_err(|error| AudioError::DeviceUnavailable(error.to_string()))?
            .name()
            .to_owned();
        let channels = if input {
            device.default_input_config().ok()
        } else {
            device.default_output_config().ok()
        }
        .map_or(1, |config| config.channels());
        result.push(AudioDevice {
            name,
            is_default: false,
            channels,
        });
    }
    Ok(result)
}

fn find_device(
    host: &cpal::Host,
    selected: Option<&str>,
    input: bool,
) -> Result<cpal::Device, AudioError> {
    let devices = if selected.is_some() {
        let devices = if input {
            host.input_devices()
        } else {
            host.output_devices()
        }
        .map_err(|error| AudioError::DeviceUnavailable(error.to_string()))?;
        devices
            .filter_map(|device| {
                device
                    .description()
                    .ok()
                    .map(|description| (description.name().to_owned(), device))
            })
            .collect()
    } else {
        Vec::new()
    };
    resolve_device(
        selected,
        devices,
        || {
            if input {
                host.default_input_device()
            } else {
                host.default_output_device()
            }
        },
        input,
    )
}

fn resolve_device<T>(
    selected: Option<&str>,
    devices: Vec<(String, T)>,
    default: impl FnOnce() -> Option<T>,
    input: bool,
) -> Result<T, AudioError> {
    if let Some(selected) = selected {
        if let Some((_, device)) = devices.into_iter().find(|(name, _)| name == selected) {
            return Ok(device);
        }
        if !input {
            return Err(AudioError::DeviceUnavailable(selected.into()));
        }
    }
    default().ok_or_else(|| {
        AudioError::DeviceUnavailable("no system default device is configured".into())
    })
}

fn send_input_frame(
    senders: (&Sender<AudioFrame>, Option<&WeakSender<AudioFrame>>),
    samples: Vec<f32>,
    sample_rate: u32,
    channels: u16,
    selected_channel: Option<u16>,
    started: Instant,
    (level, heard): (&AtomicU32, &Mutex<Instant>),
) {
    let (samples, channels) = select_channel(samples, channels, selected_channel);
    level.store(rms_level(&samples).to_bits(), Ordering::Relaxed);
    if let Ok(mut heard) = heard.lock() {
        *heard = Instant::now();
    }
    let frame = AudioFrame {
        source: AudioSource::Microphone,
        samples,
        sample_rate,
        channels,
        timestamp_ms: started.elapsed().as_millis() as u64,
    };
    if let Some(recording_sender) = senders.1.and_then(WeakSender::upgrade) {
        let _ = recording_sender.try_send(frame.clone());
    }
    let _ = senders.0.try_send(frame);
}

pub fn rms_level(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    (samples.iter().map(|sample| sample * sample).sum::<f32>() / samples.len() as f32).sqrt()
}

fn select_channel(
    samples: Vec<f32>,
    channels: u16,
    selected_channel: Option<u16>,
) -> (Vec<f32>, u16) {
    let Some(channel) = selected_channel.filter(|channel| *channel < channels) else {
        return (samples, channels);
    };
    (
        samples
            .chunks(usize::from(channels))
            .filter_map(|frame| frame.get(usize::from(channel)).copied())
            .collect(),
        1,
    )
}

impl AudioCapture for MicrophoneCapture {
    fn start(&mut self) -> Result<(), AudioError> {
        if self.stream.is_open() {
            self.level()?;
            return Ok(());
        }
        let recording = self.recording.clone().map(|target| {
            let (sender, receiver) = flume::unbounded();
            (target, sender, receiver)
        });
        let recording_sender = recording.as_ref().map(|(_, sender, _)| sender.clone());
        let stream = self.build_stream(recording_sender.clone())?;
        let recording_thread = recording.map(|((path, on_failure), _, receiver)| {
            thread::spawn(move || record(&path, &receiver, MAX_WAV_BYTES, &*on_failure))
        });
        if let Err(error) = stream.play() {
            drop(stream);
            drop(recording_sender);
            if let Some(handle) = recording_thread {
                let _ = handle.join();
            }
            return Err(AudioError::Capture(error.to_string()));
        }
        self.stream = MicrophoneStream::Running(stream);
        self.recording_sender = recording_sender;
        self.recording_thread = recording_thread;
        Ok(())
    }

    /// A microphone that was lost or cannot pause is closed instead, so that nothing can be
    /// recorded behind a paused meeting.
    fn pause(&mut self) -> Result<(), AudioError> {
        let lost = self.level().is_err();
        self.stream = match std::mem::replace(&mut self.stream, MicrophoneStream::Lost) {
            MicrophoneStream::Idle => {
                self.stream = MicrophoneStream::Idle;
                return Err(AudioError::Capture("microphone is not running".into()));
            }
            MicrophoneStream::Running(stream) | MicrophoneStream::Paused(stream)
                if !lost && stream.pause().is_ok() =>
            {
                MicrophoneStream::Paused(stream)
            }
            stream => {
                stream.close();
                MicrophoneStream::Lost
            }
        };
        self.level.store(0, Ordering::Relaxed);
        Ok(())
    }

    /// Opens the microphone again if its device was lost or changed its format, by now or while
    /// paused. If that fails, the next call tries again.
    fn resume(&mut self) -> Result<(), AudioError> {
        if !self.stream.is_open() {
            return Err(AudioError::Capture("microphone is not running".into()));
        }
        let stream = match std::mem::replace(&mut self.stream, MicrophoneStream::Lost) {
            MicrophoneStream::Running(stream) => stream,
            MicrophoneStream::Paused(stream) if self.device_is_unchanged() => stream,
            lost => {
                lost.close();
                self.build_stream(self.recording_sender.clone())?
            }
        };
        stream
            .play()
            .map_err(|error| AudioError::Capture(error.to_string()))?;
        if let Ok(mut heard) = self.heard.lock() {
            *heard = Instant::now();
        }
        self.stream = MicrophoneStream::Running(stream);
        Ok(())
    }

    fn stop(&mut self) -> Result<(), AudioError> {
        let pause_error = match std::mem::replace(&mut self.stream, MicrophoneStream::Idle) {
            MicrophoneStream::Idle | MicrophoneStream::Lost => None,
            MicrophoneStream::Running(stream) | MicrophoneStream::Paused(stream) => stream
                .pause()
                .err()
                .map(|error| AudioError::Capture(error.to_string())),
        };
        drop(self.recording_sender.take());
        let write_result = if let Some(handle) = self.recording_thread.take() {
            handle
                .join()
                .map_err(|_| AudioError::Capture("recording writer stopped unexpectedly".into()))?
        } else {
            Ok(())
        };
        self.recording = None;
        self.level.store(0, Ordering::Relaxed);
        write_result?;
        pause_error.map_or(Ok(()), Err)
    }

    fn is_running(&self) -> bool {
        match self.stream {
            MicrophoneStream::Running(_) => true,
            MicrophoneStream::Idle | MicrophoneStream::Paused(_) | MicrophoneStream::Lost => false,
        }
    }
}

#[cfg(target_os = "macos")]
impl AudioCapture for SystemAudioCapture {
    fn start(&mut self) -> Result<(), AudioError> {
        self.level()?;
        if self.stream.is_some() {
            return Ok(());
        }
        let display = shareable_displays()?
            .into_iter()
            .next()
            .ok_or_else(|| AudioError::DeviceUnavailable("no display is available".into()))?;
        let filter = SCContentFilter::create()
            .with_display(&display)
            .with_excluding_windows(&[])
            .build();
        let configuration = system_audio_configuration();
        self.level = Arc::new(AtomicU32::new(0));
        let level = self.level.clone();
        let sender = self.sender.clone();
        let started = *self.started.get_or_insert_with(Instant::now);
        let mut stream = SCStream::new_with_delegate(&filter, &configuration, self.error_handler());
        stream
            .add_output_handler(
                move |sample: CMSampleBuffer, output_type: SCStreamOutputType| {
                    if output_type != SCStreamOutputType::Audio {
                        return;
                    }
                    let Some(buffers) = sample.audio_buffer_list() else {
                        return;
                    };
                    for buffer in &buffers {
                        let samples = buffer
                            .data()
                            .chunks_exact(std::mem::size_of::<f32>())
                            .map(|bytes| {
                                f32::from_le_bytes(bytes.try_into().expect("four-byte chunk"))
                            })
                            .collect::<Vec<_>>();
                        if samples.is_empty() {
                            continue;
                        }
                        publish_system_frame(
                            &sender,
                            &level,
                            AudioFrame {
                                source: AudioSource::System,
                                samples,
                                sample_rate: 48_000,
                                channels: buffer.number_channels.max(1) as u16,
                                timestamp_ms: started.elapsed().as_millis() as u64,
                            },
                        );
                    }
                },
                SCStreamOutputType::Audio,
            )
            .ok_or_else(|| AudioError::Capture("system audio output registration failed".into()))?;
        stream
            .start_capture()
            .map_err(|error| AudioError::Capture(error.to_string()))?;
        self.stream = Some(stream);
        Ok(())
    }

    fn pause(&mut self) -> Result<(), AudioError> {
        self.stream
            .as_mut()
            .ok_or_else(|| AudioError::Capture("system audio is not running".into()))?
            .stop_capture()
            .map_err(|error| AudioError::Capture(error.to_string()))
    }

    fn resume(&mut self) -> Result<(), AudioError> {
        self.level()?;
        self.stream
            .as_mut()
            .ok_or_else(|| AudioError::Capture("system audio is not running".into()))?
            .start_capture()
            .map_err(|error| AudioError::Capture(error.to_string()))
    }

    fn stop(&mut self) -> Result<(), AudioError> {
        self.display = None;
        self.last_error = Arc::new(Mutex::new(None));
        self.level = Arc::new(AtomicU32::new(0));
        self.started = None;
        self.ended_by_user = Arc::default();
        self.successor = None;
        let Some(stream) = self.stream.take() else {
            return Ok(());
        };
        system_stop_result(stream.stop_capture())
    }

    fn is_running(&self) -> bool {
        self.stream.is_some() && self.level().is_ok()
    }
}

#[cfg(target_os = "macos")]
fn system_stop_result(
    result: Result<(), screencapturekit::error::SCError>,
) -> Result<(), AudioError> {
    match result {
        Ok(()) => Ok(()),
        // shortcut: SDK 8 erases NSError codes; use the terminal message until codes are exposed.
        Err(screencapturekit::error::SCError::CaptureStopFailed(message))
            if message
                == "Stream error: Failed to stop a stream that is already stopped or does not exist" =>
        {
            Ok(())
        }
        Err(error) => Err(AudioError::Capture(error.to_string())),
    }
}

#[cfg(target_os = "macos")]
fn publish_system_frame(sender: &Sender<AudioFrame>, level: &AtomicU32, frame: AudioFrame) {
    level.store(rms_level(&frame.samples).to_bits(), Ordering::Relaxed);
    let _ = sender.try_send(frame);
}

/// WAV counts its size in 32 bits. This leaves room for the header.
const MAX_WAV_BYTES: u64 = u32::MAX as u64 - 1_024;

/// Records until the microphone stops. A failure before that ends the recording but not the
/// meeting, so the user hears about it now, and again at the end: by then the first message can
/// be gone from the screen.
fn record(
    path: &Path,
    receiver: &Receiver<AudioFrame>,
    max_bytes: u64,
    on_failure: &dyn Fn(String),
) -> Result<(), AudioError> {
    let Err(reason) = write_recording(path, receiver, max_bytes) else {
        return Ok(());
    };
    let partly_saved = path.is_file();
    if !receiver.is_disconnected() {
        let outcome = if partly_saved {
            "The part until now is saved, and transcription continues."
        } else {
            "Transcription continues."
        };
        on_failure(format!(
            "Recording stopped: {reason}. {outcome} To record again, start a new meeting."
        ));
    }
    let lost = if partly_saved {
        "the end of the recording"
    } else {
        "the recording"
    };
    Err(AudioError::Capture(format!(
        "{lost} could not be saved: {reason}"
    )))
}

fn write_recording(
    path: &Path,
    receiver: &Receiver<AudioFrame>,
    max_bytes: u64,
) -> Result<(), String> {
    let first = receiver
        .recv()
        .map_err(|_| "recording contained no audio".to_owned())?;
    let parent = path
        .parent()
        .ok_or_else(|| "recording directory is unavailable".to_owned())?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let temporary = path.with_extension("wav.part");
    let written = create_wav(&temporary, &first)
        .and_then(|writer| write_frames(writer, iter::once(first).chain(receiver), max_bytes));
    publish_recording(&temporary, path, written)
}

fn create_wav(path: &Path, first: &AudioFrame) -> Result<WavWriter<BufWriter<fs::File>>, String> {
    let spec = WavSpec {
        channels: first.channels,
        sample_rate: first.sample_rate,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let writer = WavWriter::create(path, spec).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|error| error.to_string())?;
    }
    Ok(writer)
}

/// Writes every frame and returns the number of samples. The header is brought up to date once a
/// second, so a file that cannot be finished still plays up to there.
fn write_frames<W: Write + Seek>(
    mut writer: WavWriter<W>,
    frames: impl Iterator<Item = AudioFrame>,
    max_bytes: u64,
) -> Result<usize, String> {
    let spec = writer.spec();
    let second = spec.sample_rate as usize * usize::from(spec.channels);
    let mut sample_count = 0;
    let mut playable = 0;
    for frame in frames {
        if frame.sample_rate != spec.sample_rate || frame.channels != spec.channels {
            return Err("microphone format changed during recording".into());
        }
        sample_count += frame.samples.len();
        if sample_count as u64 * 2 > max_bytes {
            return Err("the file reached the 4 GB limit of the WAV format".into());
        }
        // One write per frame, so the size in the header never ends inside a frame.
        let mut samples = writer.get_i16_writer(frame.samples.len() as u32);
        for sample in &frame.samples {
            samples.write_sample((sample.clamp(-1.0, 1.0) * f32::from(i16::MAX)) as i16);
        }
        samples.flush().map_err(|error| error.to_string())?;
        if sample_count - playable >= second {
            writer.flush().map_err(|error| error.to_string())?;
            playable = sample_count;
        }
    }
    writer.finalize().map_err(|error| error.to_string())?;
    Ok(sample_count)
}

/// Moves the recording to `path` if it can be played. After a failure that is the part recorded
/// so far.
fn publish_recording(
    temporary: &Path,
    path: &Path,
    written: Result<usize, String>,
) -> Result<(), String> {
    let playable = WavReader::open(temporary).map_or(0, |reader| reader.len() as usize);
    let mut failure = match written {
        Ok(expected) if expected == playable => None,
        Ok(expected) => Some(format!(
            "recording verification failed: expected {expected} samples, found {playable}"
        )),
        Err(reason) => Some(reason),
    };
    if playable > 0 {
        match fs::rename(temporary, path) {
            Ok(()) => return failure.map_or(Ok(()), Err),
            Err(error) => failure = failure.or(Some(error.to_string())),
        }
    }
    let reason = failure.unwrap_or_else(|| "recording contained no audio".into());
    match fs::remove_file(temporary) {
        Err(cleanup) if cleanup.kind() != io::ErrorKind::NotFound => Err(format!(
            "{reason}; partial recording cleanup failed: {cleanup}"
        )),
        Ok(()) | Err(_) => Err(reason),
    }
}

fn capture_error(
    destination: Arc<Mutex<Option<String>>>,
) -> impl FnMut(cpal::StreamError) + Send + 'static {
    move |error| {
        if let Ok(mut value) = destination.lock() {
            *value = Some(error.to_string());
        }
    }
}

pub fn downmix_to_mono(frame: &AudioFrame) -> Vec<f32> {
    let channels = usize::from(frame.channels.max(1));
    if channels == 1 {
        return frame.samples.clone();
    }

    frame
        .samples
        .chunks(channels)
        .map(|sample| sample.iter().copied().sum::<f32>() / channels as f32)
        .collect()
}

#[cfg(test)]
mod lost_microphone_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn system_stop_accepts_only_the_known_already_stopped_error() {
        use screencapturekit::error::SCError;

        let terminal =
            "Stream error: Failed to stop a stream that is already stopped or does not exist";
        assert!(system_stop_result(Ok(())).is_ok());
        assert!(system_stop_result(Err(SCError::CaptureStopFailed(terminal.into()))).is_ok());
        assert!(
            system_stop_result(Err(SCError::CaptureStopFailed("permission denied".into())))
                .unwrap_err()
                .to_string()
                .contains("permission denied")
        );
        assert!(system_stop_result(Err(SCError::CaptureStartFailed(terminal.into()))).is_err());
        assert!(system_stop_result(Err(SCError::stream_error(terminal))).is_err());
    }

    /// macOS keeps the settings, so this reads back what it accepted.
    #[cfg(target_os = "macos")]
    #[test]
    fn system_audio_asks_macos_for_sound_and_hardly_any_pictures() {
        let settings = system_audio_configuration();
        assert_eq!((settings.width(), settings.height()), (2, 2));
        assert_eq!(settings.minimum_frame_interval().as_seconds(), Some(1.0));
        assert!(settings.captures_audio());
        assert!(settings.excludes_current_process_audio());
        assert_eq!(settings.sample_rate(), 48_000);
        assert_eq!(settings.channel_count(), 1);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn system_meter_does_not_consume_transcription_frames() {
        let mut capture = SystemAudioCapture::new();
        let transcript_frames = capture.frames();
        publish_system_frame(
            &capture.sender,
            &capture.level,
            AudioFrame {
                source: AudioSource::System,
                samples: vec![0.5, -0.5],
                sample_rate: 48000,
                channels: 1,
                timestamp_ms: 1,
            },
        );
        assert_eq!(capture.level().unwrap(), 0.5);
        assert_eq!(capture.level().unwrap(), 0.5);
        assert_eq!(
            transcript_frames.try_recv().unwrap().samples,
            vec![0.5, -0.5]
        );
        assert!(transcript_frames.try_recv().is_err());
        let old_level = capture.level.clone();
        capture.stop().unwrap();
        old_level.store(1.0_f32.to_bits(), Ordering::Relaxed);
        assert_eq!(capture.level().unwrap(), 0.0);
    }

    /// The only test that keeps the display on, because it reads what macOS lists for the process.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_display_stays_on_for_half_an_hour_at_most_and_not_after_capture_ended() {
        let listed = || {
            let pmset = std::process::Command::new("/usr/bin/pmset")
                .args(["-g", "assertions"])
                .output()
                .unwrap();
            let text = String::from_utf8(pmset.stdout).unwrap();
            let own = format!("pid {}(", std::process::id());
            let mut lines = text.lines().skip_while(|line| !line.contains(&own));
            let request = lines.next()?.to_owned();
            let seconds = lines.next()?.split(' ').find_map(|word| word.parse().ok());
            Some((request, seconds.expect("the request has a time limit")))
        };
        let mut capture = SystemAudioCapture::new();
        let display = DisplayAwake::new().unwrap();
        thread::sleep(Duration::from_secs(2));
        let (request, left): (_, u32) = listed().expect("macOS lists the request");
        assert!(request.contains("PreventUserIdleDisplaySleep"), "{request}");
        assert!(request.contains("Savvy is listening"), "{request}");
        display.extend().unwrap();
        let (_, extended) = listed().expect("macOS lists the request");
        assert!((1_700..1_800).contains(&left) && (left + 1..=1_800).contains(&extended));

        capture.display = Some(display);
        capture.keep_display_on().unwrap();
        assert_eq!(listed(), None, "a capture that ended needs no display");
        capture.display = Some(DisplayAwake::new().unwrap());
        capture.stop().unwrap();
        assert_eq!(listed(), None, "neither does a muted or stopped meeting");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn system_capture_errors_require_explicit_restart() {
        let mut capture = SystemAudioCapture::new();
        let handler = capture.error_handler();
        handler.did_stop_with_error(screencapturekit::error::SCError::internal_error(
            "disconnected",
        ));
        assert!(capture
            .level()
            .unwrap_err()
            .to_string()
            .contains("disconnected"));
        assert!(!capture.is_running());
        assert!(capture.start().is_err());
        assert!(capture.resume().is_err());
        capture.stop().unwrap();
        handler.did_stop_with_error(screencapturekit::error::SCError::internal_error(
            "late error",
        ));
        assert_eq!(capture.level().unwrap(), 0.0);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_lost_system_audio_device_reaches_the_meeting() {
        let microphone = MicrophoneCapture::new();
        let system_audio = SystemAudioCapture::new();
        assert_eq!(
            meeting_level(&microphone, Some(&system_audio)).unwrap(),
            0.0
        );
        *system_audio.last_error.lock().unwrap() = Some("device unplugged".into());
        let lost = meeting_level(&microphone, Some(&system_audio)).unwrap_err();
        assert!(lost.to_string().contains("device unplugged"));
        assert!(meeting_level(&microphone, None).is_ok());
    }

    /// A capture that macOS ended while a meeting was listening, and what the next one meets.
    #[cfg(target_os = "macos")]
    fn ended_capture(
        open: fn(&mut SystemAudioCapture) -> Result<(), AudioError>,
    ) -> SystemAudioCapture {
        let mut capture = SystemAudioCapture::new();
        capture.started = Some(Instant::now());
        capture.open = open;
        *capture.last_error.lock().unwrap() = Some("monitor unplugged".into());
        capture
    }

    /// Whether it becomes true while the meeting looks every ten milliseconds.
    #[cfg(target_os = "macos")]
    fn within(tries: u32, mut is_true: impl FnMut() -> bool) -> bool {
        (0..tries).any(|_| {
            thread::sleep(Duration::from_millis(10));
            is_true()
        })
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn sound_that_macos_ended_comes_back_without_holding_up_the_meeting() {
        static MACOS: Mutex<Option<Receiver<()>>> = Mutex::new(None);
        let (answer, waiting) = flume::unbounded();
        *MACOS.lock().unwrap() = Some(waiting);
        let mut capture = ended_capture(|next| {
            let waiting = MACOS.lock().unwrap().take().expect("one try is enough");
            let _ = waiting.recv_timeout(Duration::from_secs(5));
            next.level.store(0.5_f32.to_bits(), Ordering::Relaxed);
            next.sender.send(second_of_sound(100)).unwrap();
            assert!(next.started.is_some(), "times count on");
            Ok(())
        });
        assert!(!capture.reopen_if_ended() && !capture.reopen_if_ended());
        assert!(capture.level().is_err(), "macOS has not answered yet");
        answer.send(()).unwrap();
        assert!(within(500, || capture.reopen_if_ended()));
        assert_eq!(capture.level().unwrap(), 0.5);
        assert_eq!(capture.frames().len(), 1, "it feeds the same transcription");
        assert!(!capture.reopen_if_ended(), "nothing ended since");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn sound_that_comes_back_after_a_mute_is_closed_again() {
        static MACOS: Mutex<Option<Receiver<()>>> = Mutex::new(None);
        let (answer, waiting) = flume::unbounded();
        *MACOS.lock().unwrap() = Some(waiting);
        let mut capture = ended_capture(|_| {
            let waiting = MACOS.lock().unwrap().take().expect("one try is enough");
            let _ = waiting.recv_timeout(Duration::from_secs(5));
            Ok(())
        });
        assert!(!capture.reopen_if_ended());
        assert!(within(500, || MACOS.lock().unwrap().is_none()), "asked");
        capture.stop().unwrap();
        assert_eq!(capture.sender.sender_count(), 2, "one is being opened");
        answer.send(()).unwrap();
        assert!(within(500, || capture.sender.sender_count() == 1));
        assert!(!capture.reopen_if_ended());
        assert_eq!(capture.level().unwrap(), 0.0);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_dark_screen_is_waited_out_but_a_refusal_is_not_asked_about_for_ever() {
        static DARK: AtomicU32 = AtomicU32::new(0);
        static REFUSED: AtomicU32 = AtomicU32::new(0);
        let mut dark = ended_capture(|_| match DARK.fetch_add(1, Ordering::Relaxed) {
            0..10 => Err(AudioError::DeviceUnavailable("no display".into())),
            _ => Ok(()),
        });
        assert!(within(500, || dark.reopen_if_ended()));
        let mut refused = ended_capture(|_| {
            REFUSED.fetch_add(1, Ordering::Relaxed);
            Err(AudioError::Capture("declined".into()))
        });
        assert!(!within(50, || refused.reopen_if_ended()));
        assert_eq!(REFUSED.load(Ordering::Relaxed), MAX_REFUSALS);
        assert!(refused.level().is_err(), "the user still sees why");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_meeting_that_is_muted_in_the_dark_does_not_go_on_trying() {
        static TRIES: AtomicU32 = AtomicU32::new(0);
        let mut capture = ended_capture(|_| {
            TRIES.fetch_add(1, Ordering::Relaxed);
            Err(AudioError::DeviceUnavailable("no display".into()))
        });
        assert!(!capture.reopen_if_ended());
        assert!(within(500, || TRIES.load(Ordering::Relaxed) > 2));
        capture.stop().unwrap();
        let last = TRIES.load(Ordering::Relaxed) + 1;
        assert!(!within(50, || TRIES.load(Ordering::Relaxed) > last));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn sound_that_the_user_ended_in_the_menu_bar_stays_off() {
        use screencapturekit::error::{SCError, SCStreamErrorCode::*};
        static REOPENED: Mutex<Option<Box<dyn SCStreamDelegateTrait>>> = Mutex::new(None);

        let mut capture = ended_capture(|next| {
            *REOPENED.lock().unwrap() = Some(Box::new(next.error_handler()));
            Ok(())
        });
        let macos = capture.error_handler();
        macos.did_stop_with_error(SCError::from_stream_error_code(UserStopped));
        assert!(!within(20, || capture.reopen_if_ended()));
        macos.did_stop_with_error(SCError::from_stream_error_code(NoCaptureSource));
        assert!(within(500, || capture.reopen_if_ended()));
        let macos = REOPENED.lock().unwrap().take().unwrap();
        macos.did_stop_with_error(SCError::from_stream_error_code(UserStopped));
        assert!(!within(20, || capture.reopen_if_ended()), "nor later");
    }

    #[test]
    fn idle_microphone_is_not_running_and_refuses_pause_and_resume() {
        let mut capture = MicrophoneCapture::new();
        assert!(!capture.is_running());
        assert!(capture.pause().is_err());
        assert!(capture.resume().is_err());
        assert!(
            !capture.is_running(),
            "a refused resume must not report running"
        );
        capture.stop().unwrap();
        assert!(!capture.is_running());
    }

    #[test]
    fn missing_microphone_falls_back_but_output_selection_stays_explicit() {
        assert_eq!(
            resolve_device(Some("USB"), vec![("USB".into(), 1)], || Some(2), true).unwrap(),
            1
        );
        assert_eq!(
            resolve_device(Some("USB"), vec![], || Some(2), true).unwrap(),
            2
        );
        assert!(resolve_device::<i32>(Some("USB"), vec![], || None, true).is_err());
        assert!(resolve_device(Some("USB"), vec![], || Some(2), false).is_err());
        assert_eq!(
            resolve_device(None, vec![("USB".into(), 1)], || Some(2), false).unwrap(),
            2
        );
        let mut capture = MicrophoneCapture::new();
        *capture.last_error.lock().unwrap() = Some("device disconnected".into());
        assert!(capture.level().is_err());
        assert!(capture.resume().is_err());
    }

    #[test]
    fn stereo_frames_are_downmixed_without_crossing_frames() {
        let frame = AudioFrame {
            source: AudioSource::System,
            samples: vec![1.0, 0.0, 0.5, -0.5],
            sample_rate: 48_000,
            channels: 2,
            timestamp_ms: 0,
        };
        assert_eq!(downmix_to_mono(&frame), vec![0.5, 0.0]);
    }

    #[test]
    fn selected_microphone_channel_is_extracted() {
        assert_eq!(
            select_channel(vec![1.0, 2.0, 3.0, 4.0], 2, Some(1)),
            (vec![2.0, 4.0], 1)
        );
    }

    #[test]
    fn microphone_level_is_rms() {
        assert_eq!(rms_level(&[1.0, -1.0]), 1.0);
        assert_eq!(rms_level(&[]), 0.0);
    }

    /// A new folder for one test, and a path in it for its recording.
    pub(super) fn recording_path(test: &str) -> PathBuf {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let folder = format!("savvy-{test}-{}-{unique}", std::process::id());
        let root = std::env::temp_dir().join(folder);
        fs::create_dir_all(&root).unwrap();
        root.join("meeting.wav")
    }

    /// One second of sound.
    fn second_of_sound(sample_rate: u32) -> AudioFrame {
        AudioFrame {
            source: AudioSource::Microphone,
            samples: vec![0.5; sample_rate as usize],
            sample_rate,
            channels: 1,
            timestamp_ms: 0,
        }
    }

    #[test]
    fn a_recording_that_fails_during_the_meeting_is_kept_and_reported_at_once() {
        let path = recording_path("failed-recording");
        let (microphone, receiver) = flume::unbounded();
        let (failed, failure) = flume::unbounded();
        let target = path.clone();
        // The file has room for two seconds.
        let recorder = thread::spawn(move || {
            record(&target, &receiver, 400, &|message| {
                failed.send(message).unwrap()
            })
        });
        for _ in 0..3 {
            microphone.send(second_of_sound(100)).unwrap();
        }
        let message = failure
            .recv_timeout(Duration::from_secs(5))
            .expect("the user hears about it while the microphone is still on");
        assert!(message.contains("4 GB limit") && message.contains("is saved"));
        assert_eq!(WavReader::open(&path).unwrap().len(), 200);
        assert!(!path.with_extension("wav.part").exists());
        drop(microphone);
        // The message can be gone from the screen by the time the meeting stops.
        let repeated = recorder.join().unwrap().unwrap_err().to_string();
        assert!(repeated.contains("the end of the recording could not be saved"));
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn a_recording_that_fails_when_the_meeting_stops_is_reported_by_the_stop() {
        let path = recording_path("failed-stop");
        let stop_after = |sample_rates: &[u32]| {
            let (sender, receiver) = flume::unbounded();
            for sample_rate in sample_rates {
                sender.send(second_of_sound(*sample_rate)).unwrap();
            }
            drop(sender);
            record(&path, &receiver, MAX_WAV_BYTES, &|_| panic!("told twice"))
                .unwrap_err()
                .to_string()
        };
        assert!(stop_after(&[]).contains("no audio"));
        assert!(!path.exists());
        assert!(stop_after(&[100, 200]).contains("the end of the recording could not be saved"));
        assert_eq!(WavReader::open(&path).unwrap().len(), 100);
        // Something is in the way of the finished file.
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        stop_after(&[100]);
        assert!(path.is_dir());
        assert!(!path.with_extension("wav.part").exists());
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    /// A file on a disk that has room for this many bytes.
    struct FullDisk(fs::File, u64);

    impl Write for FullDisk {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if self.0.stream_position()? + bytes.len() as u64 > self.1 {
                return Err(io::ErrorKind::StorageFull.into());
            }
            self.0.write(bytes)
        }

        fn flush(&mut self) -> io::Result<()> {
            self.0.flush()
        }
    }

    impl Seek for FullDisk {
        fn seek(&mut self, position: io::SeekFrom) -> io::Result<u64> {
            self.0.seek(position)
        }
    }

    #[test]
    fn a_recording_on_a_full_disk_plays_up_to_the_last_second() {
        let path = recording_path("full-disk");
        let spec = WavSpec {
            channels: 1,
            sample_rate: 100,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let disk = BufWriter::new(FullDisk(fs::File::create(&path).unwrap(), 500));
        let writer = WavWriter::new(disk, spec).unwrap();
        let frames = iter::repeat_with(|| second_of_sound(100)).take(4);
        write_frames(writer, frames, MAX_WAV_BYTES).unwrap_err();
        let mut recording = WavReader::open(&path).unwrap();
        assert_eq!(
            recording.samples::<i16>().filter_map(Result::ok).count(),
            200
        );
        drop(recording);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn recording_is_verified_before_the_final_wav_is_published() {
        let path = std::env::temp_dir().join(format!(
            "savvy-audio-test-{}-{}.wav",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        let (sender, receiver) = flume::unbounded();
        sender
            .send(AudioFrame {
                source: AudioSource::Microphone,
                samples: vec![0.0, 0.5, -0.5],
                sample_rate: 16_000,
                channels: 1,
                timestamp_ms: 0,
            })
            .expect("send frame");
        drop(sender);

        write_recording(&path, &receiver, MAX_WAV_BYTES).expect("write recording");
        let reader = WavReader::open(&path).expect("read recording");
        assert_eq!(reader.spec().sample_rate, 16_000);
        assert_eq!(reader.len(), 3);
        assert!(!path.with_extension("wav.part").exists());
        drop(reader);
        fs::remove_file(path).expect("remove recording");
    }
}
