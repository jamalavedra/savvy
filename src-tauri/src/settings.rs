use serde::{Deserialize, Serialize};
use std::{fs, io, io::Write, path::Path};

pub const DEFAULT_BRIEF_GENERATION_PROMPT: &str = "Create a concise, source-grounded meeting brief. Apply the reusable guidance to the client evidence. Identify objectives, positions, priorities, a practical discussion outline, desired outcomes, questions, factual talking points with citations, concessions, red lines, prohibited claims, unauthorized commitments, and risks. Never invent client facts. Prefer concrete language that can guide a live conversation.";

/// Who supplies transcription and AI for meetings and briefs.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ServiceMode {
    /// The user's own provider keys and CLIs.
    #[default]
    Byok,
    /// A signed-in Savvy account.
    Managed,
}

impl ServiceMode {
    pub fn is_managed(self) -> bool {
        match self {
            ServiceMode::Managed => true,
            ServiceMode::Byok => false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    pub service_mode: ServiceMode,
    pub managed_funding_preferences: serde_json::Value,
    pub start_listening_shortcut: String,
    pub selected_microphone: Option<String>,
    pub selected_channel: Option<u16>,
    pub microphone_only: bool,
    pub audio_feedback: bool,
    pub selected_output_device: Option<String>,
    pub selected_system_output_device: Option<String>,
    pub audio_feedback_volume: f32,
    pub recommendation_provider: String,
    pub codex_model: String,
    pub codex_service_tier: String,
    pub claude_model: String,
    pub claude_context_window: String,
    pub guidance_folder: Option<String>,
    pub brief_generation_prompt: String,
    pub transcription_provider: String,
    pub transcription_model: String,
    pub transcription_language: String,
    pub start_hidden: bool,
    pub launch_on_startup: bool,
    pub show_tray_icon: bool,
    pub overlay_style: String,
    pub overlay_position: String,
    pub show_live_transcript: bool,
    pub theme: String,
    pub onboarding_completed: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            service_mode: ServiceMode::Byok,
            managed_funding_preferences: serde_json::json!({}),
            start_listening_shortcut: if cfg!(target_os = "windows") {
                "Control+Shift+M"
            } else {
                "Command+Shift+M"
            }
            .into(),
            selected_microphone: None,
            selected_channel: None,
            microphone_only: false,
            audio_feedback: false,
            selected_output_device: None,
            selected_system_output_device: None,
            audio_feedback_volume: 0.5,
            recommendation_provider: "codex".into(),
            codex_model: "gpt-6.2-sol".into(),
            codex_service_tier: "default".into(),
            claude_model: "claude-sonnet-5".into(),
            claude_context_window: "200k".into(),
            guidance_folder: None,
            brief_generation_prompt: DEFAULT_BRIEF_GENERATION_PROMPT.into(),
            transcription_provider: "deepgram".into(),
            transcription_model: "nova-3".into(),
            transcription_language: "multi".into(),
            start_hidden: false,
            launch_on_startup: false,
            show_tray_icon: true,
            overlay_style: "live".into(),
            overlay_position: "bottom".into(),
            show_live_transcript: false,
            theme: "system".into(),
            onboarding_completed: false,
        }
    }
}

/// Loads the saved settings. Without any, or if they cannot be used, setup starts over.
pub fn load(path: &Path) -> AppSettings {
    let fields = match fs::read(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return AppSettings::default(),
        Err(error) => Err(error.to_string()),
        Ok(bytes) => serde_json::from_slice::<serde_json::Map<String, serde_json::Value>>(&bytes)
            .map_err(|error| error.to_string()),
    };
    let fields = match fields {
        Ok(fields) => fields,
        Err(problem) => {
            set_aside(path, &problem);
            return AppSettings::default();
        }
    };
    let has_onboarding_flag = fields.contains_key("onboardingCompleted");
    let whole = serde_json::from_value::<AppSettings>(fields.clone().into());
    let mut settings = whole.unwrap_or_else(|_| {
        let mut recovered = serde_json::Map::new();
        for (key, value) in &fields {
            recovered.insert(key.clone(), value.clone());
            if serde_json::from_value::<AppSettings>(recovered.clone().into()).is_err() {
                recovered.remove(key);
                log::warn!("Ignoring invalid settings field: {key}");
            }
        }
        serde_json::from_value(recovered.into()).unwrap_or_default()
    });
    if !has_onboarding_flag {
        // Settings written before onboarding existed. The install is already in use,
        // so onboarding it now would be a regression for every current user.
        settings.onboarding_completed = true;
    }
    normalize(settings)
}

/// Keeps a settings file that cannot be used, because the next save would replace it.
fn set_aside(path: &Path, problem: &str) {
    let time = chrono::Utc::now().format("%Y%m%d-%H%M%S%3f");
    let name = format!("settings-damaged-{time}.json");
    match fs::rename(path, path.with_file_name(&name)) {
        Ok(()) => log::error!("settings could not be read, so {name} keeps them: {problem}"),
        Err(error) => log::error!("settings could not be read ({problem}) or kept ({error})"),
    }
}

fn normalize(mut settings: AppSettings) -> AppSettings {
    // Setup used to save the name of the entry that stands for no choice.
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    for device in [
        &mut settings.selected_microphone,
        &mut settings.selected_output_device,
        &mut settings.selected_system_output_device,
    ] {
        device.take_if(|name| name == savvy_audio::SYSTEM_DEFAULT);
    }
    if settings.transcription_provider == "assemblyAi"
        && settings.transcription_model == "universal-3-5-pro"
    {
        settings.transcription_model = "u3-rt-pro".into();
        settings.transcription_language = "multi".into();
    }
    // OpenAI retired these in Codex on 23 December 2026 in favor of these successors.
    settings.codex_model = match settings.codex_model.as_str() {
        "gpt-5.6-sol" => "gpt-6.2-sol".into(),
        "gpt-5.6-terra" => "gpt-6.1-terra".into(),
        _ => settings.codex_model,
    };
    settings
}

pub fn save(path: &Path, settings: &AppSettings) -> Result<(), String> {
    let temporary = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(settings).map_err(|error| error.to_string())?;
    let write = || {
        let mut file = fs::File::create(&temporary)?;
        file.write_all(&bytes)?;
        // Otherwise the rename can reach the disk first, and a power loss leaves an empty file.
        file.sync_all()
    };
    write().map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&temporary, fs::Permissions::from_mode(0o600))
            .map_err(|error| error.to_string())?;
    }
    fs::rename(temporary, path).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_settings_receive_transcription_defaults() {
        let settings: AppSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(settings, AppSettings::default());
    }

    #[test]
    fn settings_can_be_replaced_without_losing_the_system_output() {
        let directory =
            std::env::temp_dir().join(format!("savvy-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("settings.json");
        let mut settings = AppSettings::default();
        save(&path, &settings).unwrap();
        settings.selected_system_output_device = Some("Meeting headphones".into());
        save(&path, &settings).unwrap();
        assert_eq!(load(&path), settings);
        assert!(!path.with_extension("json.tmp").exists());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn old_assembly_ai_model_moves_to_current_default() {
        let settings = normalize(AppSettings {
            transcription_provider: "assemblyAi".into(),
            transcription_model: "universal-3-5-pro".into(),
            transcription_language: "nl".into(),
            ..AppSettings::default()
        });
        assert_eq!(settings.transcription_model, "u3-rt-pro");
        assert_eq!(settings.transcription_language, "multi");
    }

    #[test]
    fn invalid_fields_do_not_reset_completed_setup_or_other_preferences() {
        let directory =
            std::env::temp_dir().join(format!("savvy-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("settings.json");
        let stored = br#"{"onboardingCompleted":true,"theme":"dark","selectedMicrophone":"USB mic","audioFeedbackVolume":"bad","selectedChannel":-1,"briefGenerationPrompt":"Keep this prompt","transcriptionProvider":"assemblyAi","transcriptionModel":"universal-3-5-pro"}"#;
        fs::write(&path, stored).unwrap();
        let settings = load(&path);
        assert!(settings.onboarding_completed);
        assert_eq!(settings.service_mode, ServiceMode::Byok);
        assert_eq!(settings.theme, "dark");
        assert_eq!(settings.selected_microphone.as_deref(), Some("USB mic"));
        assert_eq!(settings.audio_feedback_volume, 0.5);
        assert_eq!(settings.selected_channel, None);
        assert_eq!(settings.brief_generation_prompt, "Keep this prompt");
        assert_eq!(settings.transcription_model, "u3-rt-pro");
        assert_eq!(fs::read(&path).unwrap(), stored);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn a_damaged_file_is_kept_when_new_settings_are_saved() {
        let directory =
            std::env::temp_dir().join(format!("savvy-settings-{}", uuid::Uuid::new_v4()));
        for damaged in ["null", "[]", r#"{"briefGenerationPrompt":"Keep this pro"#] {
            fs::create_dir_all(&directory).unwrap();
            let path = directory.join("settings.json");
            fs::write(&path, damaged).unwrap();
            assert_eq!(load(&path), AppSettings::default());
            save(&path, &AppSettings::default()).unwrap();
            let files = fs::read_dir(&directory).unwrap();
            let contents = files.map(|file| fs::read_to_string(file.unwrap().path()).unwrap());
            assert_eq!(contents.filter(|content| content == damaged).count(), 1);
            fs::remove_dir_all(&directory).unwrap();
        }
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    #[test]
    fn the_system_default_is_no_device_choice() {
        let device = |name: &str| Some(name.to_owned());
        let settings = normalize(AppSettings {
            selected_microphone: device("System default"),
            selected_output_device: device("USB headset"),
            selected_system_output_device: device("System default"),
            ..AppSettings::default()
        });
        assert_eq!(settings.selected_microphone, None);
        assert_eq!(settings.selected_output_device, device("USB headset"));
        assert_eq!(settings.selected_system_output_device, None);
    }

    #[test]
    fn service_mode_round_trips_and_recovers_from_invalid_values() {
        let directory =
            std::env::temp_dir().join(format!("savvy-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("settings.json");
        save(
            &path,
            &AppSettings {
                service_mode: ServiceMode::Managed,
                ..AppSettings::default()
            },
        )
        .unwrap();
        assert_eq!(load(&path).service_mode, ServiceMode::Managed);

        // An invalid stored mode falls back to BYOK without resetting other fields.
        for invalid in ["42", r#""cloud""#] {
            let stored =
                format!(r#"{{"serviceMode":{invalid},"theme":"dark","onboardingCompleted":true}}"#);
            fs::write(&path, stored).unwrap();
            let recovered = load(&path);
            assert_eq!(recovered.service_mode, ServiceMode::Byok);
            assert_eq!(recovered.theme, "dark");
            assert!(recovered.onboarding_completed);
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn onboarding_only_runs_for_installs_without_settings() {
        let directory =
            std::env::temp_dir().join(format!("savvy-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).expect("settings directory");
        let path = directory.join("settings.json");

        // Fresh install: no file at all.
        assert!(!load(&path).onboarding_completed);

        // Existing install whose settings predate onboarding. Onboarding it now would
        // interrupt a user who is already set up.
        fs::write(&path, br#"{"startListeningShortcut":"Command+Shift+M"}"#)
            .expect("legacy settings");
        assert!(load(&path).onboarding_completed);

        // Once written, the stored value is respected in both directions.
        fs::write(&path, br#"{"onboardingCompleted":false}"#).expect("pending settings");
        assert!(!load(&path).onboarding_completed);

        fs::remove_dir_all(directory).expect("remove settings directory");
    }
}
