import type { KotlinToWebMessage, WebToKotlinMessage } from './types';
import type { FileSummaryProgress } from '../shared/fileSummary';

export type AudioCaptureMode = 'mic' | 'meeting';

export type RefinementPhase =
  | 'idle'
  | 'refining_window'
  | 'finishing_audio'
  | 'deep_review'
  | 'completed';

export interface RefinementStatus {
  lectureId: string | null;
  phase: RefinementPhase;
  label: string;
  progress: number;
}

export interface QaCitation {
  label: string;
  blockId?: string | null;
  audioStartMs?: number | null;
}

export interface QaAppliedEditSummary {
  actionId: string;
  summary: string;
  changedCount: number;
  undone?: boolean;
}

export interface QaTurn {
  id: string;
  lectureId: string;
  role: 'user' | 'assistant';
  contentMd: string;
  createdAt: number;
  citations?: readonly QaCitation[];
  appliedEdit?: QaAppliedEditSummary | null;
}

export interface TransportPort {
  send(message: WebToKotlinMessage): void;
  subscribe(listener: (message: KotlinToWebMessage) => void): () => void;
  start?(): void;
  dispose?(): void;
  polishLecture?(lectureId: string): Promise<boolean>;
  rebuildLectureFromAudio?(lectureId: string): Promise<boolean>;
  importLectureFile?(
    lectureId: string,
    file: File,
    signal: AbortSignal,
    onProgress?: (progress: FileSummaryProgress) => void,
  ): Promise<void>;
  supportsLectureQa?(): boolean;
  getLectureQaTurns?(lectureId: string): QaTurn[];
  askLectureQuestion?(lectureId: string, question: string): Promise<QaTurn[]>;
  undoLectureQaEdit?(lectureId: string, actionId: string): boolean;
  clearLectureQa?(lectureId: string): void;
  supportsMeetingAudio?(): boolean;
  getCaptureMode?(): AudioCaptureMode;
  setCaptureMode?(mode: AudioCaptureMode): void;
  getRefinementStatus?(): RefinementStatus;
  subscribeRefinementStatus?(listener: (status: RefinementStatus) => void): () => void;
}
