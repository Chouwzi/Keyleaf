import { mergeAttributes, Node } from '@tiptap/core';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { PrivateBlockIds } from '../privateBlockIds';
import type { AppTheme, BlockType } from '../../bridge-client/types';
import {
  CustomButton,
  CustomSelect,
  CustomTextarea,
  Icon,
  Popover,
} from '../../ui-primitives';
import {
  getCodeLangLabel,
  highlightCodeSync,
  normalizeCodeLang,
  SUPPORTED_CODE_LANGUAGES,
} from '../code/shikiHighlighter';
import { formatTimestampMs } from '../types';
import { createBlockIdGuardedNodeView } from './blockIdGuardedNodeView';
import { stopInteractiveNodeViewEvent } from './stopInteractiveEvent';
import { useEditorEditable } from './useEditorEditable';
import { useEditorTheme } from './useEditorTheme';

export interface CodeBlockNodeOptions {
  onSeekAudio: (audioStartMs: number) => void;
  onSlashPopoverDismiss?: (blockId: string) => void;
  getTheme: () => AppTheme;
  onEditBlock?: (input: {
    blockId: string;
    type?: BlockType | null;
    contentMd: string;
    codeLang?: string | null;
  }) => void;
}

function CodeBlockView({ node, editor, extension, updateAttributes }: NodeViewProps) {
  const code = String(node.attrs.code ?? '');
  const language = String(node.attrs.language ?? 'plaintext');
  const blockId = String(node.attrs.blockId ?? '');
  const isPrivate = useContext(PrivateBlockIds).has(blockId);
  const audioStartMs = Number(node.attrs.audioStartMs ?? 0);
  const status = String(node.attrs.status ?? 'stable');
  const opts = extension.options as CodeBlockNodeOptions;
  const dismissSlashPopover = () => opts.onSlashPopoverDismiss?.(blockId);
  const theme = useEditorTheme(editor, opts.getTheme);

  const [copied, setCopied] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [draftCode, setDraftCode] = useState(code);
  const [draftLang, setDraftLang] = useState(() => normalizeCodeLang(language));
  const editTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setDraftCode(code);
    setDraftLang(normalizeCodeLang(language));
  }, [code, language]);

  const highlightedHtml = useMemo(
    () => highlightCodeSync(code, language, theme),
    [code, language, theme],
  );

  const formattedTs = formatTimestampMs(audioStartMs);
  const langLabel = getCodeLangLabel(language);
  const editable = useEditorEditable(editor);

  const handleCopy = () => {
    if (isPrivate) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(code).catch(() => {});
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const handleSave = () => {
    const normalizedLang = normalizeCodeLang(draftLang);
    updateAttributes({ code: draftCode, language: normalizedLang });
    if (blockId) {
      opts.onEditBlock?.({
        blockId,
        type: 'code',
        contentMd: draftCode,
        codeLang: normalizedLang === 'plaintext' ? null : normalizedLang,
      });
    }
    setPopoverOpen(false);
  };

  return (
    <NodeViewWrapper
      as="div"
      className="vn-block"
      data-block-id={blockId}
      data-block-status={status}
      data-audio-start-ms={String(audioStartMs)}
    >
      <div className="vn-block-content">
        <div className="vn-code-card">
          <div className="vn-code-header" data-code-header="true">
            <span
              className="text-[12px] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              {langLabel}
            </span>
            <div className="flex items-center gap-1">
              {editable ? (
                <CustomButton
                  ref={editTriggerRef}
                  variant="ghost"
                  size="sm"
                  aria-label="Edit code block"
                  onClick={() => {
                    setDraftCode(code);
                    setDraftLang(normalizeCodeLang(language));
                    setPopoverOpen(true);
                  }}
                >
                  <Icon name="pencil" size={15} />
                  <span>Edit</span>
                </CustomButton>
              ) : null}
              <CustomButton
                variant="ghost"
                size="sm"
                aria-label="Copy code"
                onClick={handleCopy}
              >
                <Icon name={copied ? 'check' : 'copy'} size={15} />
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </CustomButton>
            </div>
          </div>
          <div
            className="vn-code-pre-wrap"
            dangerouslySetInnerHTML={{ __html: highlightedHtml }}
          />
        </div>
      </div>

      <button
        type="button"
        contentEditable={false}
        className="vn-ts-chip"
        aria-label={`Play audio from ${formattedTs}`}
        onClick={() => opts.onSeekAudio(audioStartMs)}
      >
        {formattedTs}
      </button>

      <Popover
        open={popoverOpen}
        onClose={() => setPopoverOpen(false)}
        onEscapeDismiss={dismissSlashPopover}
        anchorRef={editTriggerRef}
        ariaLabel="Edit Code"
        align="end"
        className={isPrivate ? 'w-[420px] vn-private-note-surface' : 'w-[420px]'}
      >
        <div className="flex flex-col gap-3">
          <h3 className="m-0 text-[15px] font-semibold">Edit Code</h3>
          <CustomSelect
            id={`code-lang-${blockId}`}
            label="Language"
            value={draftLang}
            options={SUPPORTED_CODE_LANGUAGES}
            onChange={setDraftLang}
          />
          <CustomTextarea
            id={`code-body-${blockId}`}
            label="Code"
            autoFocus
            monospace
            rows={6}
            spellCheck={false}
            autoCorrect="off"
            value={draftCode}
            onChange={(e) => setDraftCode(e.target.value)}
          />
          <div className="flex items-center justify-end gap-2">
            <CustomButton variant="secondary" size="sm" onClick={() => {
              setPopoverOpen(false);
              dismissSlashPopover();
            }}>
              Cancel
            </CustomButton>
            <CustomButton variant="primary" size="sm" onClick={() => {
              handleSave();
              dismissSlashPopover();
            }}>
              Done
            </CustomButton>
          </div>
        </div>
      </Popover>
    </NodeViewWrapper>
  );
}

export const CodeBlockNode = Node.create<CodeBlockNodeOptions>({
  name: 'codeBlock',
  group: 'block',
  atom: true,

  addOptions() {
    return {
      onSeekAudio: () => {},
      getTheme: () => 'light',
    };
  },

  addAttributes() {
    return {
      language: {
        default: 'plaintext',
        parseHTML: (el) => el.getAttribute('data-language') ?? 'plaintext',
        renderHTML: (attrs) => ({ 'data-language': String(attrs.language ?? 'plaintext') }),
      },
      code: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-code') ?? '',
        renderHTML: (attrs) => ({ 'data-code': String(attrs.code ?? '') }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-code-block]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-code-block': 'true' })];
  },

  addNodeView() {
    return createBlockIdGuardedNodeView(CodeBlockView, {
      stopEvent: stopInteractiveNodeViewEvent,
    });
  },
});
