//! Desktop system tray state & menu model derived strictly from `desktop_core::CaptureState`.
//!
//! Zero emojis, zero banned internal jargon, and automatic omission of update controls
//! in Microsoft Store (`--no-default-features`) builds.

use desktop_core::CaptureState;

use crate::updater::is_direct_updater_enabled;

pub const TRAY_TOOLTIP_IDLE: &str = "Keyleaf";
pub const TRAY_TOOLTIP_RECORDING: &str = "Keyleaf - Recording";
pub const TRAY_TOOLTIP_PAUSED: &str = "Keyleaf - Paused";
pub const TRAY_TOOLTIP_FINISHING: &str = "Keyleaf - Saving lecture";

pub const TRAY_LABEL_OPEN: &str = "Open Keyleaf";
pub const TRAY_LABEL_START_LECTURE: &str = "Start Lecture";
pub const TRAY_LABEL_PAUSE: &str = "Pause";
pub const TRAY_LABEL_RESUME: &str = "Resume";
pub const TRAY_LABEL_END_LECTURE: &str = "End Lecture";
pub const TRAY_LABEL_CHECK_UPDATES: &str = "Check for Updates";
pub const TRAY_LABEL_QUIT: &str = "Quit Keyleaf";

/// Exhaustive catalog of tray strings verified against `contracts/lexicon/ux-rules.json`.
pub const ALL_TRAY_USER_STRINGS: &[&str] = &[
    TRAY_TOOLTIP_IDLE,
    TRAY_TOOLTIP_RECORDING,
    TRAY_TOOLTIP_PAUSED,
    TRAY_TOOLTIP_FINISHING,
    TRAY_LABEL_OPEN,
    TRAY_LABEL_START_LECTURE,
    TRAY_LABEL_PAUSE,
    TRAY_LABEL_RESUME,
    TRAY_LABEL_END_LECTURE,
    TRAY_LABEL_CHECK_UPDATES,
    TRAY_LABEL_QUIT,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayState {
    Idle,
    Recording,
    Paused,
    Finishing,
}

impl From<CaptureState> for TrayState {
    fn from(value: CaptureState) -> Self {
        match value {
            CaptureState::Idle => Self::Idle,
            CaptureState::Recording => Self::Recording,
            CaptureState::Paused => Self::Paused,
            CaptureState::Finalizing => Self::Finishing,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
    OpenWindow,
    StartLecture,
    PauseCapture,
    ResumeCapture,
    EndLecture,
    CheckForUpdates,
    Quit,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayMenuItem {
    pub id: &'static str,
    pub label: &'static str,
    pub enabled: bool,
    pub action: TrayAction,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayMenuModel {
    pub state: TrayState,
    pub tooltip: &'static str,
    pub items: Vec<TrayMenuItem>,
}

impl TrayMenuModel {
    pub fn from_capture_state(capture_state: CaptureState) -> Self {
        let state = TrayState::from(capture_state);
        let tooltip = match state {
            TrayState::Idle => TRAY_TOOLTIP_IDLE,
            TrayState::Recording => TRAY_TOOLTIP_RECORDING,
            TrayState::Paused => TRAY_TOOLTIP_PAUSED,
            TrayState::Finishing => TRAY_TOOLTIP_FINISHING,
        };

        let mut items = vec![TrayMenuItem {
            id: "open_window",
            label: TRAY_LABEL_OPEN,
            enabled: true,
            action: TrayAction::OpenWindow,
        }];

        match state {
            TrayState::Idle => {
                items.push(TrayMenuItem {
                    id: "start_lecture",
                    label: TRAY_LABEL_START_LECTURE,
                    enabled: true,
                    action: TrayAction::StartLecture,
                });
            }
            TrayState::Recording => {
                items.push(TrayMenuItem {
                    id: "pause_capture",
                    label: TRAY_LABEL_PAUSE,
                    enabled: true,
                    action: TrayAction::PauseCapture,
                });
                items.push(TrayMenuItem {
                    id: "end_lecture",
                    label: TRAY_LABEL_END_LECTURE,
                    enabled: true,
                    action: TrayAction::EndLecture,
                });
            }
            TrayState::Paused => {
                items.push(TrayMenuItem {
                    id: "resume_capture",
                    label: TRAY_LABEL_RESUME,
                    enabled: true,
                    action: TrayAction::ResumeCapture,
                });
                items.push(TrayMenuItem {
                    id: "end_lecture",
                    label: TRAY_LABEL_END_LECTURE,
                    enabled: true,
                    action: TrayAction::EndLecture,
                });
            }
            TrayState::Finishing => {
                items.push(TrayMenuItem {
                    id: "end_lecture",
                    label: TRAY_LABEL_END_LECTURE,
                    enabled: false,
                    action: TrayAction::EndLecture,
                });
            }
        }

        if is_direct_updater_enabled() {
            items.push(TrayMenuItem {
                id: "check_updates",
                label: TRAY_LABEL_CHECK_UPDATES,
                enabled: state == TrayState::Idle,
                action: TrayAction::CheckForUpdates,
            });
        }

        items.push(TrayMenuItem {
            id: "quit",
            label: TRAY_LABEL_QUIT,
            enabled: state != TrayState::Finishing,
            action: TrayAction::Quit,
        });

        Self {
            state,
            tooltip,
            items,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_menu_tracks_capture_state_and_updater_policy() {
        let idle = TrayMenuModel::from_capture_state(CaptureState::Idle);
        assert_eq!(idle.state, TrayState::Idle);
        assert_eq!(idle.tooltip, TRAY_TOOLTIP_IDLE);
        assert!(
            idle.items
                .iter()
                .any(|i| i.action == TrayAction::StartLecture)
        );
        assert_eq!(
            idle.items
                .iter()
                .any(|i| i.action == TrayAction::CheckForUpdates),
            is_direct_updater_enabled()
        );

        let recording = TrayMenuModel::from_capture_state(CaptureState::Recording);
        assert_eq!(recording.state, TrayState::Recording);
        assert!(
            recording
                .items
                .iter()
                .any(|i| i.action == TrayAction::PauseCapture)
        );
        assert!(
            recording
                .items
                .iter()
                .any(|i| i.action == TrayAction::EndLecture)
        );

        let paused = TrayMenuModel::from_capture_state(CaptureState::Paused);
        assert_eq!(paused.state, TrayState::Paused);
        assert!(
            paused
                .items
                .iter()
                .any(|i| i.action == TrayAction::ResumeCapture)
        );

        let finishing = TrayMenuModel::from_capture_state(CaptureState::Finalizing);
        assert_eq!(finishing.state, TrayState::Finishing);
        assert!(
            finishing
                .items
                .iter()
                .find(|i| i.action == TrayAction::Quit)
                .is_some_and(|i| !i.enabled)
        );
    }
}
