import type { KotlinToWebMessage, WebToKotlinMessage } from './types';

export type AudioCaptureMode = 'mic' | 'meeting';

export interface QaCitation {
  label: string;
  blockId?: string | null;
  audioStartMs?: number | null;
}

export interface QaTurn {
  id: string;
  lectureId: string;
  role: 'user' | 'assistant';
  contentMd: string;
  createdAt: number;
  citations?: readonly QaCitation[];
}

export interface TransportPort {
  send(message: WebToKotlinMessage): void;
  subscribe(listener: (message: KotlinToWebMessage) => void): () => void;
  start?(): void;
  dispose?(): void;
  polishLecture?(lectureId: string): Promise<boolean>;
  rebuildLectureFromAudio?(lectureId: string): Promise<boolean>;
  supportsLectureQa?(): boolean;
  getLectureQaTurns?(lectureId: string): QaTurn[];
  askLectureQuestion?(lectureId: string, question: string): Promise<QaTurn[]>;
  clearLectureQa?(lectureId: string): void;
  supportsMeetingAudio?(): boolean;
  getCaptureMode?(): AudioCaptureMode;
  setCaptureMode?(mode: AudioCaptureMode): void;
}
