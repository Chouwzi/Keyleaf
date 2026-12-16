import type { CourseQaTurn } from '../bridge-client/courseQaTypes';

export type AiChatScope =
  | { kind: 'general' }
  | { kind: 'library' }
  | { kind: 'course'; courseId: string }
  | { kind: 'lecture'; courseId: string; lectureId: string };

export type AiChatThinkingPreset = 'auto' | 'fast' | 'deep';

export interface AiChatLaunchIntent {
  scope: AiChatScope;
  /** Existing sidebar turns transferred verbatim when expanding to full chat. */
  seedTurns?: readonly CourseQaTurn[];
  /** Optional stable key identifying the sidebar origin to deduplicate repeated expands. */
  seedFromKey?: string;
  /** Optional prompt prefilled (or auto-submitted) from another workspace surface. */
  prefillPrompt?: string;
  autoSubmit?: boolean;
  /** Optional origin so AiChatView displays a calm Back pill. */
  returnTo?: { view: 'home' | 'course' | 'lecture'; courseId?: string; lectureId?: string };
}

export type PostSessionTool = 'mindmap' | 'tasks' | 'practice' | 'report';
/** Alias aligned with Post-Session Studio spec (M3). */
export type StudioToolKind = PostSessionTool;

export interface StudioLaunchIntent {
  target:
    | { kind: 'lecture'; courseId: string; lectureId: string }
    | { kind: 'course'; courseId: string };
  tool: PostSessionTool;
}

export function areAiChatScopesEqual(a: AiChatScope, b: AiChatScope): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'course' && b.kind === 'course') {
    return a.courseId === b.courseId;
  }
  if (a.kind === 'lecture' && b.kind === 'lecture') {
    return a.courseId === b.courseId && a.lectureId === b.lectureId;
  }
  return true;
}

const VALID_POST_SESSION_TOOLS: ReadonlySet<string> = new Set<PostSessionTool>([
  'mindmap',
  'tasks',
  'practice',
  'report',
]);

export function isPostSessionTool(value: unknown): value is PostSessionTool {
  return typeof value === 'string' && VALID_POST_SESSION_TOOLS.has(value);
}

export function parsePostSessionTool(raw: string | null | undefined): PostSessionTool | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  return isPostSessionTool(trimmed) ? trimmed : null;
}
