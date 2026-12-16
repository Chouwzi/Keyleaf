export { LivingEditor } from './LivingEditor';
export {
  createLivingEditor,
  buildLivingEditorExtensions,
  type CreateLivingEditorOptions,
} from './createLivingEditor';
export { EditFormattingBar, type EditFormattingBarProps } from './EditFormattingBar';
export {
  FindHighlightExtension,
  FIND_HIGHLIGHT_PLUGIN_KEY,
  EMPTY_FIND_OPTIONS,
  clearEditorFindState,
  computeFindState,
  findTextRanges,
  getEditorFindState,
  normalizeFindText,
  setEditorFindState,
  type FindHighlightPluginState,
  type FindOccurrence,
  type FindQueryOptions,
  type FindTextRange,
} from './extensions/findHighlightPlugin';
export {
  HighlightMark,
  HIGHLIGHT_COLORS,
  isHighlightColor,
  normalizeHighlightColor,
  type HighlightColor,
} from './extensions/HighlightMark';
export { RichInlineText, type RichInlineTextProps } from './visual/RichInlineText';
export { renderKatexSafe, type KatexRenderResult } from './math/katexGate';
export {
  highlightCodeSync,
  normalizeCodeLang,
  getCodeLangLabel,
  SUPPORTED_CODE_LANGUAGES,
} from './code/shikiHighlighter';
export {
  noteBlocksToDoc,
  blockToTipTapNode,
  parseInlineMarkdown,
  extractBlockContentMd,
  findBlockRange,
  findPrecedingBlockId,
  insertBlockIntoEditor,
  updateBlockInEditor,
  deleteBlockFromEditor,
} from './sync/blockMapper';
export { DiffEngine, type DiffEngineOptions } from './motion/diffEngine';
export { ScrollAnchorController, type ScrollAnchorOptions } from './scroll/scrollAnchor';
export {
  formatTimestampMs,
  type EditorMode,
  type LivingEditorInstance,
  type LivingEditorProps,
} from './types';
export {
  MOBILE_TS_PEEK_CONFIG,
  computeRubberBandPeekPx,
  isInsideHorizontalScrollContainer,
  useMobileTimestampPeek,
  type UseMobileTimestampPeekOptions,
} from './useMobileTimestampPeek';
export { LectureVisuals } from './LectureVisuals';
