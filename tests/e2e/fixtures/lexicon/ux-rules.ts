import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface JargonRule {
  term: string;
  pattern: RegExp;
}

export interface TabletViewport {
  name: 'landscape' | 'splitScreen' | 'portrait';
  width: number;
  height: number;
}

interface RawUxRulesFile {
  version: number;
  bannedJargon: ReadonlyArray<{
    term: string;
    source: string;
    flags: string;
    category?: string;
  }>;
  bannedEmoji: {
    source: string;
    flags: string;
  };
  tabletViewports: ReadonlyArray<TabletViewport>;
  approvedControlText: {
    readonly appTitle: 'Lecture Notes';
    readonly emptyHeadline: 'Ready for your first lecture';
    readonly emptySubtitle: 'Your notes and audio stay saved on this tablet.';
    readonly emptyCourseHeadline: 'No lectures yet';
    readonly emptyLectureListening: 'Listening for speech...';
    readonly newCourse: 'New Course';
    readonly createCourse: 'Create Course';
    readonly startLecture: 'Start Lecture';
    readonly pause: 'Pause';
    readonly resume: 'Resume';
    readonly end: 'End';
    readonly endLectureConfirmTitle: 'End this lecture?';
    readonly endLectureConfirmAction: 'End Lecture';
    readonly keepRecording: 'Keep Recording';
    readonly readMode: 'Read';
    readonly editMode: 'Edit';
    readonly jumpToLive: 'Jump to live';
    readonly liveHearingIdle: 'Listening quietly...';
    readonly settingsTitle: 'Settings';
    readonly testConnection: 'Test Connection';
    readonly serverAddressLabel: 'Server Address';
    readonly accessKeyLabel: 'Access Key';
    readonly fastNoteModeLabel: 'Fast Note Mode';
    readonly deepSummaryModeLabel: 'Deep Summary Mode';
    readonly privateAccessLabel: 'Private Access';
    readonly serviceIdLabel: 'Service ID';
    readonly serviceSecretLabel: 'Service Secret';
    readonly searchPlaceholder: 'Search notes...';
    readonly exportButton: 'Export';
    readonly copyNotes: 'Copy Notes';
    readonly saveNoteFile: 'Save Note File';
    readonly missedAudioCard: 'Audio saved — tap to listen';
  };
}

export const CANONICAL_UX_RULES_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../contracts/lexicon/ux-rules.json',
);

const rawRules = JSON.parse(
  fs.readFileSync(CANONICAL_UX_RULES_PATH, 'utf8'),
) as RawUxRulesFile;

export const BANNED_JARGON_RULES: readonly JargonRule[] = Object.freeze(
  rawRules.bannedJargon.map((entry) =>
    Object.freeze({
      term: entry.term,
      pattern: new RegExp(entry.source, entry.flags),
    }),
  ),
);

export const BANNED_EMOJI_REGEX = new RegExp(
  rawRules.bannedEmoji.source,
  rawRules.bannedEmoji.flags,
);

export const TABLET_VIEWPORTS: readonly TabletViewport[] = Object.freeze(
  rawRules.tabletViewports.map((vp) => Object.freeze({ ...vp })),
);

export const APPROVED_CONTROL_TEXT = Object.freeze({
  ...rawRules.approvedControlText,
});
