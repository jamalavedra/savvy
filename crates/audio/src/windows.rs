use super::*;
use flume::RecvTimeoutError;
use std::sync::atomic::{AtomicBool, AtomicU64};

/// How often to look where Windows plays sound now.
const FOLLOW_EVERY: Duration = Duration::from_secs(1);
/// How long the devices opened earlier must be silent before a later one is heard.
const TURN_MS: u64 = 500;
/// Below -80 dB, 16-bit transcription audio is silent.
const SILENCE: f32 = 0.0001;

pub struct SystemAudioCapture {
    /// Where devices come from. Tests replace it.
    host: fn() -> cpal::Host,
    /// Dropping it closes every device.
    listening: Option<Sender<()>>,
    silence_stop: Option<Arc<AtomicBool>>,
    silence_thread: Option<JoinHandle<()>>,
    selected_device: Option<String>,
    sender: Sender<AudioFrame>,
    receiver: Receiver<AudioFrame>,
    last_error: Arc<Mutex<Option<String>>>,
    level: Arc<AtomicU32>,
    last_data_ms: Arc<AtomicU64>,
}

impl Default for SystemAudioCapture {
    fn default() -> Self {
        Self::new()
    }
}

impl SystemAudioCapture {
    pub fn new() -> Self {
        let (sender, receiver) = flume::bounded(64);
        Self {
            host: cpal::default_host,
            listening: None,
            silence_stop: None,
            silence_thread: None,
            selected_device: None,
            sender,
            receiver,
            last_error: Arc::new(Mutex::new(None)),
            level: Arc::new(AtomicU32::new(0)),
            last_data_ms: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn level(&self) -> Result<f32, AudioError> {
        system_audio_level(&self.last_error, &self.level)
    }

    pub fn configure(&mut self, selected_device: Option<String>) -> Result<(), AudioError> {
        if self.is_running() {
            return Err(AudioError::Capture(
                "stop the meeting before changing system audio output".into(),
            ));
        }
        self.selected_device = selected_device;
        Ok(())
    }

    pub fn frames(&self) -> Receiver<AudioFrame> {
        self.receiver.clone()
    }

    pub fn take_error(&self) -> Option<String> {
        self.last_error.lock().ok()?.take()
    }

    fn listener(&self) -> Listener {
        Listener {
            host: self.host,
            selected_device: self.selected_device.clone(),
            sender: self.sender.clone(),
            level: self.level.clone(),
            last_data_ms: self.last_data_ms.clone(),
            stopped: Arc::default(),
            started: Instant::now(),
            heard: Arc::default(),
            opened: 0,
            devices: Vec::new(),
        }
    }
}

/// A playback device that Savvy records.
struct OpenDevice {
    number: u64,
    id: Option<cpal::DeviceId>,
    config: cpal::StreamConfig,
    failed: Arc<AtomicBool>,
    _stream: cpal::Stream,
}

/// Which device was heard last, counted in the order of opening, and when.
#[derive(Default)]
struct Heard {
    device: u64,
    at_ms: u64,
}

/// Whether `device` may be heard now. Of several devices with sound the one opened first wins, so
/// a call that did not move to the new headphones is never lost to them.
fn takes_turn(heard: &Mutex<Heard>, device: u64, has_sound: bool, now_ms: u64) -> bool {
    let Ok(mut heard) = heard.lock() else {
        return false;
    };
    let waits = device > heard.device && now_ms < heard.at_ms + TURN_MS;
    if has_sound && !waits {
        *heard = Heard {
            device,
            at_ms: now_ms,
        };
    }
    heard.device == device
}

/// Records the devices that Windows plays sound on during one listening period.
struct Listener {
    host: fn() -> cpal::Host,
    selected_device: Option<String>,
    sender: Sender<AudioFrame>,
    level: Arc<AtomicU32>,
    last_data_ms: Arc<AtomicU64>,
    stopped: Arc<AtomicBool>,
    /// The transcription needs times that count on, whichever device a sound comes from.
    started: Instant,
    heard: Arc<Mutex<Heard>>,
    opened: u64,
    /// In the order of opening.
    devices: Vec<OpenDevice>,
}

impl Listener {
    /// Opens the device that Windows plays sound on now, or the chosen one, unless it is open. A
    /// recording stays on its device: Windows leaves it there, silent, when a call moves to new
    /// headphones, and may not report that a device is gone or has another format.
    fn follow(&mut self) -> Result<(), AudioError> {
        let device = find_device(&(self.host)(), self.selected_device.as_deref(), false)
            .inspect_err(|_| self.devices.clear())?;
        let supported = device
            .default_output_config()
            .map_err(|error| AudioError::DeviceUnavailable(error.to_string()))?;
        let id = device.id().ok();
        self.devices
            .retain(|open| !open.failed.load(Ordering::Relaxed));
        let newest = self.devices.last();
        if newest.is_some_and(|open| open.id == id && open.config == supported.config()) {
            return Ok(());
        }
        let opened = self.open(&device, id, &supported)?;
        self.devices.retain(|open| open.id != opened.id);
        let number = opened.number;
        self.devices.push(opened);
        self.opened += 1;
        // Nobody has to wait for a device that is closed.
        if let Ok(mut heard) = self.heard.lock() {
            if !self.devices.iter().any(|open| open.number == heard.device) {
                *heard = Heard {
                    device: number,
                    at_ms: 0,
                };
            }
        }
        Ok(())
    }

    fn open(
        &self,
        device: &cpal::Device,
        id: Option<cpal::DeviceId>,
        supported: &cpal::SupportedStreamConfig,
    ) -> Result<OpenDevice, AudioError> {
        let config = supported.config();
        let failed = Arc::new(AtomicBool::new(false));
        let stream = match supported.sample_format() {
            cpal::SampleFormat::F32 => self.build_stream::<f32>(device, &config, &failed),
            cpal::SampleFormat::F64 => self.build_stream::<f64>(device, &config, &failed),
            cpal::SampleFormat::I16 => self.build_stream::<i16>(device, &config, &failed),
            cpal::SampleFormat::I32 => self.build_stream::<i32>(device, &config, &failed),
            cpal::SampleFormat::U16 => self.build_stream::<u16>(device, &config, &failed),
            format => Err(AudioError::DeviceUnavailable(format!(
                "unsupported system audio format: {format:?}"
            ))),
        }?;
        stream
            .play()
            .map_err(|error| AudioError::Capture(error.to_string()))?;
        Ok(OpenDevice {
            number: self.opened,
            id,
            config,
            failed,
            _stream: stream,
        })
    }

    fn build_stream<T>(
        &self,
        device: &cpal::Device,
        config: &cpal::StreamConfig,
        failed: &Arc<AtomicBool>,
    ) -> Result<cpal::Stream, AudioError>
    where
        T: cpal::SizedSample,
        f32: cpal::FromSample<T>,
    {
        let sender = self.sender.clone();
        let sample_rate = config.sample_rate;
        let channels = config.channels;
        let level = self.level.clone();
        let last_data_ms = self.last_data_ms.clone();
        let stopped = self.stopped.clone();
        let started = self.started;
        let heard = self.heard.clone();
        let number = self.opened;
        let failed = failed.clone();
        // CPAL enables WASAPI loopback when an output device is opened for input.
        device
            .build_input_stream(
                config,
                move |data: &[T], _| {
                    if data.is_empty() || stopped.load(Ordering::Relaxed) {
                        return;
                    }
                    let frame = loopback_frame(
                        data,
                        sample_rate,
                        channels,
                        started.elapsed().as_millis() as u64,
                    );
                    let loudness = rms_level(&frame.samples);
                    if !takes_turn(&heard, number, loudness > SILENCE, frame.timestamp_ms) {
                        return;
                    }
                    level.store(loudness.to_bits(), Ordering::Relaxed);
                    last_data_ms.store(frame.timestamp_ms, Ordering::Relaxed);
                    let _ = sender.try_send(frame);
                },
                move |_| failed.store(true, Ordering::Relaxed),
                None,
            )
            .map_err(|error| AudioError::Capture(error.to_string()))
    }
}

fn send_idle_silence(
    sender: &Sender<AudioFrame>,
    sample_rate: u32,
    channels: u16,
    now_ms: u64,
    last_data_ms: u64,
) -> bool {
    if now_ms.saturating_sub(last_data_ms) < 100 {
        return false;
    }
    sender
        .try_send(AudioFrame {
            source: AudioSource::System,
            samples: vec![0.0; sample_rate as usize * channels as usize / 20],
            sample_rate,
            channels,
            timestamp_ms: now_ms,
        })
        .is_ok()
}

fn loopback_frame<T: cpal::Sample>(
    data: &[T],
    sample_rate: u32,
    channels: u16,
    timestamp_ms: u64,
) -> AudioFrame
where
    f32: cpal::FromSample<T>,
{
    AudioFrame {
        source: AudioSource::System,
        samples: data
            .iter()
            .map(|sample| sample.to_sample::<f32>())
            .collect(),
        sample_rate,
        channels,
        timestamp_ms,
    }
}

impl AudioCapture for SystemAudioCapture {
    fn start(&mut self) -> Result<(), AudioError> {
        if self.is_running() {
            return Ok(());
        }
        // Discard frames from a stopped/paused stream before reopening it.
        while self.receiver.try_recv().is_ok() {}
        self.take_error();
        self.level.store(0, Ordering::Relaxed);
        self.last_data_ms.store(0, Ordering::Relaxed);
        let mut listener = self.listener();
        listener.follow()?;
        let started = listener.started;
        let stop = listener.stopped.clone();
        let config = listener.devices[0].config.clone();
        let (listening, stopped) = flume::bounded::<()>(0);
        let last_error = self.last_error.clone();
        // Opening a device can take seconds, so this neither holds up the silence nor a mute.
        thread::spawn(move || {
            while let Err(RecvTimeoutError::Timeout) = stopped.recv_timeout(FOLLOW_EVERY) {
                let now_ms = started.elapsed().as_millis() as u64;
                let last_ms = listener.last_data_ms.load(Ordering::Relaxed);
                let quiet = now_ms.saturating_sub(last_ms) >= 1_000;
                let problem = listener.follow().err().filter(|_| quiet);
                if let Ok(mut slot) = last_error.lock() {
                    *slot = problem.map(|error| error.to_string());
                }
            }
        });
        let thread_stop = stop.clone();
        let sender = self.sender.clone();
        let last_data_ms = self.last_data_ms.clone();
        let level = self.level.clone();
        let silence_thread = thread::spawn(move || {
            while !thread_stop.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(50));
                if thread_stop.load(Ordering::Relaxed) {
                    break;
                }
                let now_ms = started.elapsed().as_millis() as u64;
                if send_idle_silence(
                    &sender,
                    config.sample_rate,
                    config.channels,
                    now_ms,
                    last_data_ms.load(Ordering::Relaxed),
                ) {
                    level.store(0, Ordering::Relaxed);
                }
            }
        });
        self.listening = Some(listening);
        self.silence_stop = Some(stop);
        self.silence_thread = Some(silence_thread);
        Ok(())
    }

    fn pause(&mut self) -> Result<(), AudioError> {
        self.stop()
    }
    fn resume(&mut self) -> Result<(), AudioError> {
        self.start()
    }
    fn stop(&mut self) -> Result<(), AudioError> {
        if let Some(stop) = self.silence_stop.take() {
            stop.store(true, Ordering::Relaxed);
        }
        self.listening = None;
        self.last_error = Arc::default();
        if let Some(thread) = self.silence_thread.take() {
            thread
                .join()
                .map_err(|_| AudioError::Capture("system audio silence worker stopped".into()))?;
        }
        while self.receiver.try_recv().is_ok() {}
        self.level.store(0, Ordering::Relaxed);
        Ok(())
    }
    fn is_running(&self) -> bool {
        self.listening.is_some()
    }
}

impl Drop for SystemAudioCapture {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

#[cfg(test)]
mod moved_sound_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_preserves_channels_timing_and_reports_errors_without_hardware() {
        let frame = loopback_frame(&[i16::MIN, 0, 0, i16::MAX], 48_000, 2, 125);
        assert_eq!(frame.source, AudioSource::System);
        assert_eq!(
            (frame.sample_rate, frame.channels, frame.timestamp_ms),
            (48_000, 2, 125)
        );
        assert_eq!(frame.samples[0], -1.0);
        assert!(frame.samples[3] > 0.99);
        let mut capture = SystemAudioCapture::new();
        capture.configure(Some("Headphones".into())).unwrap();
        capture.sender.send(frame).unwrap();
        *capture.last_error.lock().unwrap() = Some("device disconnected".into());
        let lost = meeting_level(&MicrophoneCapture::new(), Some(&capture)).unwrap_err();
        assert!(lost.to_string().contains("device disconnected"));
        assert_eq!(capture.take_error().as_deref(), Some("device disconnected"));
        assert!(meeting_level(&MicrophoneCapture::new(), Some(&capture)).is_ok());
        assert_eq!(capture.take_error(), None);
        capture.stop().unwrap();
        capture.pause().unwrap();
        assert!(!capture.is_running());
        assert!(capture.frames().is_empty());

        let (sender, receiver) = flume::bounded(2);
        assert!(!send_idle_silence(&sender, 48_000, 2, 99, 0));
        assert!(send_idle_silence(&sender, 48_000, 2, 100, 0));
        let silence = receiver.recv().unwrap();
        assert_eq!(silence.samples.len(), 4_800);
        assert!(silence.samples.iter().all(|sample| *sample == 0.0));
    }
}
