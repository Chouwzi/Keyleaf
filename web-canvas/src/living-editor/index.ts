export {
  LivingEditor,
  createLivingEditor,
  buildLivingEditorExtensions,
  type CreateLivingEditorOptions,
} from './LivingEditor';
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
export { formatTimestampMs, type EditorMode, type LivingEditorProps } from './types';
