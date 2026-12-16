import '@xyflow/react/dist/base.css';
import './mindmapStudio.css';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  Background,
  BackgroundVariant,
  MiniMap,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useReactFlow,
  type EdgeTypes,
  type NodeTypes,
  type OnNodeDrag,
  type OnNodesChange,
} from '@xyflow/react';
import type {
  AppTheme,
  BlockType,
  IntentReply,
  MindmapBranchAction,
  NoteBlock,
  StudioArtifactsBridge,
} from '../../../bridge-client';
import { useI18n } from '../../../i18n';
import {
  addMindmapChild,
  addMindmapSibling,
  buildMindmapChildrenIndex,
  buildMindmapFromOutline,
  createBlankMindmap,
  createMindmapIdFactory,
  deleteMindmapBranch,
  EMPTY_MINDMAP_HISTORY,
  isMindmapAncestor,
  moveMindmapSibling,
  normalizeMindmapDocument,
  recordMindmapHistory,
  redoMindmapHistory,
  reparentMindmapNode,
  toggleMindmapCollapsed,
  undoMindmapHistory,
  updateMindmapNode,
  type MindmapHistoryState,
  type MindmapNodePatch,
} from '../../../shared/mindmapDocument';
import {
  auditMindmapSvg,
  buildMindmapFileName,
  buildMindmapNoteVisual,
  buildMindmapSvg,
  rasterizeMindmapSvgToPng,
  serializeMindmapOutline,
} from '../../../shared/mindmapExport';
import {
  computeMindmapLayout,
  type MindmapLayoutResult,
  type MindmapSize,
} from '../../../shared/mindmapLayout';
import { resolveMindmapTheme, type MindmapTheme } from '../../../shared/mindmapTheme';
import type { NoteLanguage } from '../../../shared/noteLanguage';
import type {
  ArtifactSourceRef,
  MindmapDocument,
  MindmapLayout,
  MindmapNode,
  MindmapStylePreset,
  StudioScopeKind,
  StudioScopePrivacyInfo,
} from '../../../shared/studioArtifactTypes';
import { CustomButton, Icon, useToast } from '../../../ui-primitives';
import { MindmapBranchEdge } from './MindmapBranchEdge';
import {
  projectMindmapToReactFlow,
  type MindmapNodeActions,
  type MindmapRfEdge,
  type MindmapRfNode,
} from './mindmapFlowTypes';
import { MindmapNodeCard } from './MindmapNodeCard';
import { MindmapOutlineView } from './MindmapOutlineView';
import { MindmapSelectionBar } from './MindmapSelectionBar';
import { MindmapToolbar } from './MindmapToolbar';
import { MindmapZoomControls } from './MindmapZoomControls';

const NODE_TYPES: NodeTypes = {
  mindmapNode: MindmapNodeCard,
};

const EDGE_TYPES: EdgeTypes = {
  mindmapBranch: MindmapBranchEdge,
};

const MINIMAP_AUTO_NODE_THRESHOLD = 14;
const MINIMAP_AUTO_MIN_WIDTH_PX = 860;
const DROP_TARGET_HALO_PX = 42;

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(mql.matches);
    update();
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', update);
      return () => mql.removeEventListener('change', update);
    }
    return undefined;
  }, []);
  return reduced;
}

function downloadBlob(blob: Blob, fileName: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface MindmapStudioProps {
  scopeKind: StudioScopeKind;
  scopeId: string;
  scopeTitle: string;
  /** Cloud account isolation key (changes on sign-out / account switch). */
  accountScopeKey?: string;
  theme: AppTheme;
  isCompact: boolean;
  privacy: StudioScopePrivacyInfo;
  studioArtifacts?: StudioArtifactsBridge;
  noteLanguage?: NoteLanguage;
  fallbackPublicBlocks?: readonly NoteBlock[];
  onCreateBlock?: (input: {
    lectureId: string;
    type: BlockType;
    contentMd: string;
    codeLang?: string | null;
  }) => Promise<IntentReply>;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onExploreNodeInAi?: (node: MindmapNode) => void;
  onMindmapCountChange?: (count: number) => void;
}

interface InnerCanvasProps {
  doc: MindmapDocument;
  layoutResult: MindmapLayoutResult;
  theme: MindmapTheme;
  colorMode: AppTheme;
  isCompact: boolean;
  prefersReducedMotion: boolean;
  morphing: boolean;
  selectedId: string | null;
  editingId: string | null;
  dropTargetId: string | null;
  nodeActions: MindmapNodeActions;
  fitToken: number;
  minimapOpen: boolean;
  showMinimapToggle: boolean;
  onToggleMinimap: () => void;
  onCanvasWidthChange: (width: number) => void;
  onMeasuredSizes: (updates: ReadonlyArray<{ id: string; width: number; height: number }>) => void;
  onClearSelection: () => void;
  onNodeSelect: (nodeId: string) => void;
  onDragHoverTarget: (targetId: string | null) => void;
  onDropReparent: (draggedId: string, targetId: string) => void;
  onAutoTidy: () => void;
  selectionBar: React.ReactNode;
}

function MindmapFlowCanvas({
  doc,
  layoutResult,
  theme,
  colorMode,
  isCompact,
  prefersReducedMotion,
  morphing,
  selectedId,
  editingId,
  dropTargetId,
  nodeActions,
  fitToken,
  minimapOpen,
  showMinimapToggle,
  onToggleMinimap,
  onCanvasWidthChange,
  onMeasuredSizes,
  onClearSelection,
  onNodeSelect,
  onDragHoverTarget,
  onDropReparent,
  onAutoTidy,
  selectionBar,
}: InnerCanvasProps) {
  const { t } = useI18n();
  const { fitView, getNodes } = useReactFlow();
  const nodesInitialized = useNodesInitialized();
  const stageRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef<string | null>(null);
  const dropTargetRef = useRef<string | null>(null);
  dropTargetRef.current = dropTargetId;

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const report = (width: number) => {
      if (Number.isFinite(width) && width > 0) onCanvasWidthChange(width);
    };
    report(el.clientWidth);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width ?? el.clientWidth;
      report(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [onCanvasWidthChange]);

  const projected = useMemo(
    () =>
      projectMindmapToReactFlow({
        doc,
        layoutResult,
        theme,
        selectedId,
        editingId,
        dropTargetId,
        isCompact,
        actions: nodeActions,
      }),
    [doc, dropTargetId, editingId, isCompact, layoutResult, nodeActions, selectedId, theme],
  );

  const [rfNodes, setRfNodes] = useState<MindmapRfNode[]>(() => projected.nodes);
  const [rfEdges, setRfEdges] = useState<MindmapRfEdge[]>(() => projected.edges);

  useEffect(() => {
    setRfNodes((prev) => {
      const prevById = new Map(prev.map((n) => [n.id, n]));
      return projected.nodes.map((next) => {
        const existing = prevById.get(next.id);
        if (!existing) return next;
        const preserveDraggingPos = draggingRef.current === next.id;
        return {
          ...next,
          position: preserveDraggingPos ? existing.position : next.position,
          ...(existing.measured ? { measured: existing.measured } : {}),
        };
      });
    });
    setRfEdges(projected.edges);
  }, [projected]);

  const onNodesChange = useCallback<OnNodesChange<MindmapRfNode>>(
    (changes) => {
      const dimUpdates: Array<{ id: string; width: number; height: number }> = [];
      for (const dim of changes.getByType('dimensions')) {
        if (
          dim.dimensions &&
          Number.isFinite(dim.dimensions.width) &&
          Number.isFinite(dim.dimensions.height) &&
          dim.dimensions.width > 0 &&
          dim.dimensions.height > 0
        ) {
          dimUpdates.push({
            id: dim.id,
            width: dim.dimensions.width,
            height: dim.dimensions.height,
          });
        }
      }
      setRfNodes((prev) => changes.applyTo(prev));
      if (dimUpdates.length > 0) {
        onMeasuredSizes(dimUpdates);
      }
    },
    [onMeasuredSizes],
  );

  const sweepMeasuredNodes = useCallback(() => {
    const measured: Array<{ id: string; width: number; height: number }> = [];
    const seen = new Set<string>();
    const stageEl = stageRef.current;
    if (stageEl) {
      const domNodes = stageEl.querySelectorAll<HTMLElement>('[data-testid^="mindmap-node-"]');
      for (const el of domNodes) {
        const testId = el.getAttribute('data-testid') ?? '';
        const id = testId.slice('mindmap-node-'.length);
        if (!id || id.startsWith('input-') || id.startsWith('note-') || id.startsWith('ts-')) continue;
        const w = Math.max(el.offsetWidth, el.scrollWidth);
        const h = Math.max(el.offsetHeight, el.scrollHeight);
        if (w > 0 && h > 0) {
          measured.push({ id, width: w, height: h });
          seen.add(id);
        }
      }
    }
    for (const n of getNodes()) {
      if (seen.has(n.id)) continue;
      const w = n.measured?.width;
      const h = n.measured?.height;
      if (typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0) {
        measured.push({ id: n.id, width: w, height: h });
      }
    }
    if (measured.length > 0) {
      onMeasuredSizes(measured);
    }
  }, [getNodes, onMeasuredSizes]);

  // Pass-2 settled measurement sweep once all DOM nodes report real dimensions.
  const settledFitRef = useRef<string>('');
  const layoutFitKey = `${doc.id}:${doc.layout}:${fitToken}:${isCompact ? 'c' : 'w'}`;
  useEffect(() => {
    if (!nodesInitialized) return;
    sweepMeasuredNodes();
    if (settledFitRef.current !== layoutFitKey) {
      settledFitRef.current = layoutFitKey;
      const frame = requestAnimationFrame(() => {
        sweepMeasuredNodes();
        void fitView({ padding: '10%', duration: prefersReducedMotion ? 0 : 220 });
      });
      return () => cancelAnimationFrame(frame);
    }
    return undefined;
  }, [fitView, layoutFitKey, nodesInitialized, prefersReducedMotion, sweepMeasuredNodes]);

  // Re-sweep measured dimensions once IBM Plex Sans / KaTeX webfonts finish loading.
  useEffect(() => {
    if (!nodesInitialized || typeof document === 'undefined') {
      return undefined;
    }
    const fontSet = document.fonts;
    if (!fontSet) return undefined;
    let active = true;
    void fontSet.ready.then(() => {
      if (active) sweepMeasuredNodes();
    });
    return () => {
      active = false;
    };
  }, [nodesInitialized, sweepMeasuredNodes]);

  const findNearestDropTarget = useCallback(
    (dragged: MindmapRfNode): string | null => {
      const w = dragged.measured?.width ?? layoutResult.boxes.get(dragged.id)?.width ?? 140;
      const h = dragged.measured?.height ?? layoutResult.boxes.get(dragged.id)?.height ?? 44;
      const cx = dragged.position.x + w / 2;
      const cy = dragged.position.y + h / 2;
      let bestId: string | null = null;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const [candidateId, box] of layoutResult.boxes) {
        if (candidateId === dragged.id) continue;
        if (isMindmapAncestor(doc, dragged.id, candidateId)) continue;
        const withinHalo =
          cx >= box.x - DROP_TARGET_HALO_PX &&
          cx <= box.x + box.width + DROP_TARGET_HALO_PX &&
          cy >= box.y - DROP_TARGET_HALO_PX &&
          cy <= box.y + box.height + DROP_TARGET_HALO_PX;
        if (!withinHalo) continue;
        const dist = Math.hypot(cx - (box.x + box.width / 2), cy - (box.y + box.height / 2));
        if (dist < bestDist) {
          bestDist = dist;
          bestId = candidateId;
        }
      }
      return bestId;
    },
    [doc, layoutResult.boxes],
  );

  const handleNodeDragStart = useCallback<OnNodeDrag<MindmapRfNode>>((_e, node) => {
    draggingRef.current = node.id;
  }, []);

  const handleNodeDrag = useCallback<OnNodeDrag<MindmapRfNode>>(
    (_e, node) => {
      const target = findNearestDropTarget(node);
      if (target !== dropTargetRef.current) {
        onDragHoverTarget(target);
      }
    },
    [findNearestDropTarget, onDragHoverTarget],
  );

  const handleNodeDragStop = useCallback<OnNodeDrag<MindmapRfNode>>(
    (_e, node) => {
      draggingRef.current = null;
      const target = findNearestDropTarget(node);
      onDragHoverTarget(null);
      if (target && target !== doc.nodes[node.id]?.parentId) {
        onDropReparent(node.id, target);
      } else {
        // Snap smoothly back to tidy layout position.
        const box = layoutResult.boxes.get(node.id);
        if (box) {
          setRfNodes((prev) =>
            prev.map((n) => (n.id === node.id ? { ...n, position: { x: box.x, y: box.y } } : n)),
          );
        }
      }
    },
    [doc.nodes, findNearestDropTarget, layoutResult.boxes, onDragHoverTarget, onDropReparent],
  );

  const stageStyle = useMemo(
    () =>
      ({
        '--mm-canvas': theme.canvas,
        '--mm-focus': theme.focusRing,
      }) as CSSProperties,
    [theme.canvas, theme.focusRing],
  );

  return (
    <div
      ref={stageRef}
      data-testid="mindmap-canvas-stage"
      data-mindmap-layout={doc.layout}
      data-mindmap-style={doc.stylePreset}
      data-morphing={morphing ? 'true' : undefined}
      className="kl-mindmap-stage flex-1"
      style={stageStyle}
    >
      <ReactFlow<MindmapRfNode, MindmapRfEdge>
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
        onNodesChange={onNodesChange}
        onNodeClick={(_e, node) => onNodeSelect(node.id)}
        onPaneClick={onClearSelection}
        onNodeDragStart={handleNodeDragStart}
        onNodeDrag={handleNodeDrag}
        onNodeDragStop={handleNodeDragStop}
        forceColorMode={colorMode}
        fitView
        fitViewOptions={{ padding: '10%', duration: prefersReducedMotion ? 0 : 240 }}
        minZoom={0.25}
        maxZoom={2.0}
        nodeDragThreshold={5}
        nodesConnectable={false}
        edgesFocusable={false}
        deleteKeyCode={null}
        zoomOnDoubleClick={false}
        proOptions={{ hideAttribution: true }}
        ariaLabelConfig={{
          'minimap.ariaLabel': t('studio.mindmap.toggleMinimap'),
        }}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={20}
          size={1.2}
          color={theme.grid}
        />

        <MindmapZoomControls
          isCompact={isCompact}
          prefersReducedMotion={prefersReducedMotion}
          showMinimapToggle={showMinimapToggle}
          minimapOpen={minimapOpen}
          onToggleMinimap={onToggleMinimap}
          onAutoTidy={onAutoTidy}
        />

        {showMinimapToggle && minimapOpen ? (
          <MiniMap<MindmapRfNode>
            position="bottom-right"
            pannable
            zoomable
            style={{ width: 132, height: 84 }}
            bgColor={theme.canvas}
            maskColor={colorMode === 'dark' ? 'rgba(11, 13, 18, 0.55)' : 'rgba(241, 245, 249, 0.65)'}
            nodeColor={(n) => {
              const d = n.data;
              if (!d) return theme.connector;
              if (d.depth === 0) return theme.rootFill;
              return theme.branches[d.colorKey]?.stroke ?? theme.connector;
            }}
            ariaLabel={t('studio.mindmap.toggleMinimap')}
          />
        ) : null}

        {!isCompact && selectionBar ? (
          <Panel position="top-center" className="!mt-2.5 !max-w-[calc(100%-24px)]">
            {selectionBar}
          </Panel>
        ) : null}
      </ReactFlow>
    </div>
  );
}

export function MindmapStudio({
  scopeKind,
  scopeId,
  scopeTitle,
  accountScopeKey,
  theme: colorMode,
  isCompact,
  privacy,
  studioArtifacts,
  noteLanguage = 'auto',
  fallbackPublicBlocks,
  onCreateBlock,
  onSeekAudio,
  onPeekSource,
  onExploreNodeInAi,
  onMindmapCountChange,
}: MindmapStudioProps) {
  const { t } = useI18n();
  const { pushToast } = useToast();
  const prefersReducedMotion = usePrefersReducedMotion();
  const idFactoryRef = useRef(createMindmapIdFactory('mmn'));

  const [doc, setDoc] = useState<MindmapDocument | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<MindmapHistoryState>(EMPTY_MINDMAP_HISTORY);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'canvas' | 'outline'>('canvas');
  const [morphing, setMorphing] = useState(false);
  const [fitToken, setFitToken] = useState(0);
  const [minimapManual, setMinimapManual] = useState<boolean | null>(null);
  const [canvasWidth, setCanvasWidth] = useState(0);
  const [liveStatus, setLiveStatus] = useState('');
  const [measuredSizes, setMeasuredSizes] = useState<Map<string, MindmapSize>>(() => new Map());

  const morphTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeScopeEpochRef = useRef(0);
  const docRef = useRef<MindmapDocument | null>(doc);
  docRef.current = doc;
  const historyRef = useRef<MindmapHistoryState>(history);
  historyRef.current = history;

  // Load persisted mindmap whenever scope or signed-in account changes.
  useEffect(() => {
    let cancelled = false;
    activeScopeEpochRef.current += 1;
    const loadEpoch = activeScopeEpochRef.current;
    setLoading(true);
    setBusy(false);
    setDoc(null);
    setSelectedId(null);
    setEditingId(null);
    setHistory(EMPTY_MINDMAP_HISTORY);
    setMeasuredSizes(new Map());
    setMinimapManual(null);

    if (!studioArtifacts) {
      setDoc(null);
      setLoading(false);
      return undefined;
    }
    void studioArtifacts
      .listMindmaps({ scopeKind, scopeId })
      .then((list) => {
        if (cancelled || activeScopeEpochRef.current !== loadEpoch) return;
        const sorted = [...list].sort((a, b) => b.updatedAt - a.updatedAt);
        const latest = sorted[0] ? normalizeMindmapDocument(sorted[0]) : null;
        setDoc(latest);
        onMindmapCountChange?.(list.length);
      })
      .catch(() => {
        if (!cancelled && activeScopeEpochRef.current === loadEpoch) setDoc(null);
      })
      .finally(() => {
        if (!cancelled && activeScopeEpochRef.current === loadEpoch) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [accountScopeKey, onMindmapCountChange, scopeId, scopeKind, studioArtifacts]);

  useEffect(() => {
    return () => {
      if (morphTimerRef.current) clearTimeout(morphTimerRef.current);
    };
  }, []);

  const triggerMorph = useCallback(() => {
    if (prefersReducedMotion) return;
    setMorphing(true);
    if (morphTimerRef.current) clearTimeout(morphTimerRef.current);
    morphTimerRef.current = setTimeout(() => setMorphing(false), 260);
  }, [prefersReducedMotion]);

  const persistDoc = useCallback(
    (next: MindmapDocument) => {
      setDoc(next);
      onMindmapCountChange?.(1);
      if (studioArtifacts) {
        void studioArtifacts.saveMindmap(next);
      }
    },
    [onMindmapCountChange, studioArtifacts],
  );

  const commitChange = useCallback(
    (next: MindmapDocument, actionLabel: string) => {
      const current = docRef.current;
      if (current) {
        setHistory((prev) => recordMindmapHistory(prev, current, actionLabel));
      }
      persistDoc(next);
      setLiveStatus(actionLabel);
    },
    [persistDoc],
  );

  const handleUndo = useCallback(() => {
    const current = docRef.current;
    if (!current) return;
    const undone = undoMindmapHistory(historyRef.current, current);
    if (!undone) return;
    setHistory(undone.history);
    persistDoc(undone.doc);
    setEditingId(null);
    setLiveStatus(t('studio.mindmap.undoAction', { action: undone.label }));
  }, [persistDoc, t]);

  const handleRedo = useCallback(() => {
    const current = docRef.current;
    if (!current) return;
    const redone = redoMindmapHistory(historyRef.current, current);
    if (!redone) return;
    setHistory(redone.history);
    persistDoc(redone.doc);
    setEditingId(null);
    setLiveStatus(t('studio.mindmap.redoAction', { action: redone.label }));
  }, [persistDoc, t]);

  const handleMeasuredSizes = useCallback(
    (updates: ReadonlyArray<{ id: string; width: number; height: number }>) => {
      setMeasuredSizes((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const u of updates) {
          const nextW = Math.ceil(u.width + 2);
          const nextH = Math.ceil(u.height + 2);
          const existing = prev.get(u.id);
          if (
            !existing ||
            Math.abs(existing.width - nextW) >= 1 ||
            Math.abs(existing.height - nextH) >= 1
          ) {
            next.set(u.id, { width: nextW, height: nextH });
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    },
    [],
  );

  const mindmapTheme = useMemo(
    () => resolveMindmapTheme(doc?.stylePreset ?? 'color-branches', colorMode),
    [colorMode, doc?.stylePreset],
  );

  const layoutResult = useMemo<MindmapLayoutResult | null>(() => {
    if (!doc) return null;
    return computeMindmapLayout(doc, doc.layout, {
      sizes: measuredSizes,
      timelineOrientation: isCompact ? 'vertical' : 'horizontal',
    });
  }, [doc, isCompact, measuredSizes]);

  const handleGenerate = useCallback(
    async (useAi: boolean) => {
      if (busy) return;
      const startEpoch = activeScopeEpochRef.current;
      setBusy(true);
      try {
        let generated: MindmapDocument | null = null;
        let usedAi = false;
        let fallbackReason: string | undefined;

        if (studioArtifacts) {
          const res = await studioArtifacts.generateMindmap(
            { scopeKind, scopeId },
            {
              useAi,
              language: noteLanguage,
              layout: docRef.current?.layout,
              stylePreset: docRef.current?.stylePreset,
            },
          );
          if (activeScopeEpochRef.current !== startEpoch) return;
          generated = res.doc;
          usedAi = res.usedAi;
          fallbackReason = res.fallbackReason;
        } else if (fallbackPublicBlocks && fallbackPublicBlocks.length > 0) {
          generated = buildMindmapFromOutline({
            scopeKind,
            scopeId,
            title: scopeTitle,
            lectures: [
              {
                lectureId: scopeId,
                lectureTitle: scopeTitle,
                blocks: fallbackPublicBlocks,
              },
            ],
            now: Date.now(),
            sourceSignature: privacy.sourceSignature,
          });
        }

        if (activeScopeEpochRef.current !== startEpoch || !generated) return;
        const normalized = normalizeMindmapDocument(generated);
        if (docRef.current) {
          setHistory((prev) =>
            recordMindmapHistory(prev, docRef.current!, t('studio.mindmap.create')),
          );
        } else {
          setHistory(EMPTY_MINDMAP_HISTORY);
        }
        setMeasuredSizes(new Map());
        setSelectedId(null);
        setEditingId(null);
        persistDoc(normalized);
        setFitToken((n) => n + 1);
        if (useAi && !usedAi && fallbackReason) {
          pushToast({
            kind: 'info',
            icon: 'info',
            title: t('studio.mindmap.fallbackOutlineToast'),
          });
        }
      } finally {
        if (activeScopeEpochRef.current === startEpoch) {
          setBusy(false);
        }
      }
    },
    [
      busy,
      fallbackPublicBlocks,
      noteLanguage,
      persistDoc,
      privacy.sourceSignature,
      pushToast,
      scopeId,
      scopeKind,
      scopeTitle,
      studioArtifacts,
      t,
    ],
  );

  const handleStartBlank = useCallback(() => {
    const blank = createBlankMindmap({
      scopeKind,
      scopeId,
      title: scopeTitle,
      now: Date.now(),
      sourceSignature: privacy.sourceSignature,
      idFactory: idFactoryRef.current,
    });
    setMeasuredSizes(new Map());
    setHistory(EMPTY_MINDMAP_HISTORY);
    setSelectedId(null);
    setEditingId(null);
    persistDoc(blank);
    setFitToken((n) => n + 1);
  }, [persistDoc, privacy.sourceSignature, scopeId, scopeKind, scopeTitle]);

  const handleChangeLayout = useCallback(
    (layout: MindmapLayout) => {
      const current = docRef.current;
      if (!current || current.layout === layout) return;
      triggerMorph();
      persistDoc({ ...current, layout, updatedAt: Date.now() });
      setFitToken((n) => n + 1);
    },
    [persistDoc, triggerMorph],
  );

  const handleChangeStyle = useCallback(
    (stylePreset: MindmapStylePreset) => {
      const current = docRef.current;
      if (!current || current.stylePreset === stylePreset) return;
      setMeasuredSizes(new Map());
      persistDoc({ ...current, stylePreset, updatedAt: Date.now() });
    },
    [persistDoc],
  );

  const handleAddChild = useCallback(
    (parentId: string) => {
      const current = docRef.current;
      if (!current) return;
      const res = addMindmapChild(current, parentId, {
        label: t('studio.mindmap.newTopic'),
        now: Date.now(),
        idFactory: idFactoryRef.current,
      });
      if (!res) return;
      commitChange(res.doc, t('studio.mindmap.actionAddChild'));
      setSelectedId(res.nodeId);
      setEditingId(res.nodeId);
    },
    [commitChange, t],
  );

  const handleAddSibling = useCallback(
    (nodeId: string) => {
      const current = docRef.current;
      if (!current) return;
      const res = addMindmapSibling(current, nodeId, {
        label: t('studio.mindmap.newTopic'),
        now: Date.now(),
        idFactory: idFactoryRef.current,
      });
      if (!res) return;
      commitChange(res.doc, t('studio.mindmap.actionAddSibling'));
      setSelectedId(res.nodeId);
      setEditingId(res.nodeId);
    },
    [commitChange, t],
  );

  const handleCommitEdit = useCallback(
    (nodeId: string, nextLabel: string) => {
      setEditingId(null);
      const current = docRef.current;
      if (!current) return;
      const next = updateMindmapNode(current, nodeId, { label: nextLabel }, Date.now());
      if (!next) return;
      commitChange(next, t('studio.mindmap.actionEditNode'));
    },
    [commitChange, t],
  );

  const handleUpdateNode = useCallback(
    (nodeId: string, patch: MindmapNodePatch) => {
      const current = docRef.current;
      if (!current) return;
      const next = updateMindmapNode(current, nodeId, patch, Date.now());
      if (!next) return;
      commitChange(next, t('studio.mindmap.actionUpdateNode'));
    },
    [commitChange, t],
  );

  const handleToggleCollapse = useCallback(
    (nodeId: string) => {
      const current = docRef.current;
      if (!current) return;
      const next = toggleMindmapCollapsed(current, nodeId, Date.now());
      if (!next) return;
      triggerMorph();
      persistDoc(next);
    },
    [persistDoc, triggerMorph],
  );

  const handleDeleteBranch = useCallback(
    (nodeId: string) => {
      const current = docRef.current;
      if (!current || nodeId === current.rootId) return;
      const parentId = current.nodes[nodeId]?.parentId ?? current.rootId;
      const next = deleteMindmapBranch(current, nodeId, Date.now());
      if (!next) return;
      commitChange(next, t('studio.mindmap.actionDeleteBranch'));
      setSelectedId(parentId);
      setEditingId(null);
      pushToast({
        kind: 'info',
        icon: 'info',
        title: t('studio.mindmap.deletedBranchToast'),
        action: {
          label: t('studio.mindmap.undo'),
          onClick: handleUndo,
        },
      });
    },
    [commitChange, handleUndo, pushToast, t],
  );

  const handleReparent = useCallback(
    (nodeId: string, newParentId: string) => {
      const current = docRef.current;
      if (!current) return;
      const next = reparentMindmapNode(current, nodeId, newParentId, Date.now());
      if (!next) return;
      triggerMorph();
      commitChange(next, t('studio.mindmap.actionMoveBranch'));
      setSelectedId(nodeId);
    },
    [commitChange, t, triggerMorph],
  );

  const handleMoveSibling = useCallback(
    (nodeId: string, delta: number) => {
      const current = docRef.current;
      if (!current) return;
      const next = moveMindmapSibling(current, nodeId, delta, Date.now());
      if (!next) return;
      triggerMorph();
      commitChange(next, t('studio.mindmap.actionReorder'));
    },
    [commitChange, t, triggerMorph],
  );

  const handleRunBranchAction = useCallback(
    async (action: MindmapBranchAction) => {
      const current = docRef.current;
      const targetId = selectedId ?? current?.rootId ?? null;
      if (!current || !targetId || busy || !studioArtifacts) return;
      const startEpoch = activeScopeEpochRef.current;
      setBusy(true);
      try {
        const res = await studioArtifacts.transformMindmapBranch(
          { scopeKind, scopeId },
          current,
          targetId,
          action,
          { language: noteLanguage, useAi: true },
        );
        if (activeScopeEpochRef.current !== startEpoch) return;
        if (res.changed) {
          triggerMorph();
          commitChange(res.doc, t('studio.mindmap.actionAiBranch'));
          setFitToken((n) => n + 1);
          pushToast({
            kind: res.usedAi ? 'success' : 'info',
            icon: res.usedAi ? 'check' : 'info',
            title: res.usedAi
              ? t('studio.mindmap.aiBranchUpdatedToast')
              : t('studio.mindmap.aiBranchOfflineToast'),
          });
        } else {
          pushToast({
            kind: 'info',
            icon: 'info',
            title: t('studio.mindmap.aiBranchNoChangeToast'),
          });
        }
      } finally {
        if (activeScopeEpochRef.current === startEpoch) {
          setBusy(false);
        }
      }
    },
    [busy, commitChange, noteLanguage, pushToast, scopeId, scopeKind, selectedId, studioArtifacts, t, triggerMorph],
  );

  const handleAutoTidy = useCallback(() => {
    setMeasuredSizes(new Map());
    triggerMorph();
    setFitToken((n) => n + 1);
  }, [triggerMorph]);

  const handleExportSvg = useCallback(() => {
    if (!doc || !layoutResult) return;
    const exported = buildMindmapSvg(doc, layoutResult, mindmapTheme);
    if (!auditMindmapSvg(exported.svg).ok) {
      pushToast({ kind: 'error', icon: 'error', title: t('studio.mindmap.exportFailedToast') });
      return;
    }
    downloadBlob(
      new Blob([exported.svg], { type: 'image/svg+xml;charset=utf-8' }),
      buildMindmapFileName(doc.title, 'svg'),
    );
    pushToast({ kind: 'success', icon: 'export', title: t('studio.mindmap.exportedSvgToast') });
  }, [doc, layoutResult, mindmapTheme, pushToast, t]);

  const handleExportPng = useCallback(async () => {
    if (!doc || !layoutResult) return;
    try {
      const exported = buildMindmapSvg(doc, layoutResult, mindmapTheme);
      if (!auditMindmapSvg(exported.svg).ok) {
        throw new Error('unsafe svg');
      }
      const pngBlob = await rasterizeMindmapSvgToPng(exported, 2);
      downloadBlob(pngBlob, buildMindmapFileName(doc.title, 'png'));
      pushToast({ kind: 'success', icon: 'export', title: t('studio.mindmap.exportedPngToast') });
    } catch {
      pushToast({ kind: 'error', icon: 'error', title: t('studio.mindmap.exportFailedToast') });
    }
  }, [doc, layoutResult, mindmapTheme, pushToast, t]);

  const handleExportOutline = useCallback(() => {
    if (!doc) return;
    const md = serializeMindmapOutline(doc);
    downloadBlob(
      new Blob([md], { type: 'text/plain;charset=utf-8' }),
      buildMindmapFileName(doc.title, 'md'),
    );
    pushToast({ kind: 'success', icon: 'export', title: t('studio.mindmap.exportedOutlineToast') });
  }, [doc, pushToast, t]);

  const handleInsertIntoNotes = useCallback(async () => {
    if (!doc || !layoutResult || !onCreateBlock || scopeKind !== 'lecture') return;
    const exported = buildMindmapSvg(doc, layoutResult, mindmapTheme);
    const visual = buildMindmapNoteVisual(exported);
    if (!visual) {
      pushToast({ kind: 'error', icon: 'error', title: t('studio.mindmap.exportFailedToast') });
      return;
    }
    const reply = await onCreateBlock({
      lectureId: scopeId,
      type: 'code',
      codeLang: visual.codeLang,
      contentMd: visual.contentMd,
    });
    if (reply.ok) {
      pushToast({ kind: 'success', icon: 'check', title: t('studio.mindmap.insertedNotesToast') });
    } else {
      pushToast({ kind: 'error', icon: 'error', title: t('studio.mindmap.exportFailedToast') });
    }
  }, [doc, layoutResult, mindmapTheme, onCreateBlock, pushToast, scopeId, scopeKind, t]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!doc || editingId !== null) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }

      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (mod && event.key.toLowerCase() === 'y') {
        event.preventDefault();
        handleRedo();
        return;
      }
      if (mod && event.key === '0') {
        event.preventDefault();
        setFitToken((n) => n + 1);
        return;
      }

      const activeId = selectedId ?? doc.rootId;
      const activeNode = doc.nodes[activeId];
      if (!activeNode) return;

      if (mod && event.key === '/') {
        if (activeId !== doc.rootId) {
          event.preventDefault();
          handleToggleCollapse(activeId);
        }
        return;
      }

      if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        if (activeId !== doc.rootId) {
          event.preventDefault();
          handleMoveSibling(activeId, event.key === 'ArrowUp' ? -1 : 1);
        }
        return;
      }

      if (event.key === 'Tab') {
        event.preventDefault();
        handleAddChild(activeId);
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        if (activeId === doc.rootId) handleAddChild(activeId);
        else handleAddSibling(activeId);
        return;
      }
      if (event.key === 'F2' || event.key === ' ') {
        if (target?.tagName === 'BUTTON') return;
        event.preventDefault();
        setEditingId(activeId);
        return;
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (activeId !== doc.rootId) {
          event.preventDefault();
          handleDeleteBranch(activeId);
        }
        return;
      }

      if (
        event.key === 'ArrowUp' ||
        event.key === 'ArrowDown' ||
        event.key === 'ArrowLeft' ||
        event.key === 'ArrowRight'
      ) {
        event.preventDefault();
        const index = buildMindmapChildrenIndex(doc);
        if (event.key === 'ArrowLeft' && activeNode.parentId) {
          setSelectedId(activeNode.parentId);
        } else if (event.key === 'ArrowRight') {
          const kids = index.get(activeId) ?? [];
          if (kids[0] && !activeNode.collapsed) setSelectedId(kids[0].id);
        } else if (activeNode.parentId) {
          const siblings = index.get(activeNode.parentId) ?? [];
          const i = siblings.findIndex((s) => s.id === activeId);
          const next = siblings[i + (event.key === 'ArrowUp' ? -1 : 1)];
          if (next) setSelectedId(next.id);
        }
      }
    },
    [
      doc,
      editingId,
      handleAddChild,
      handleAddSibling,
      handleDeleteBranch,
      handleMoveSibling,
      handleRedo,
      handleToggleCollapse,
      handleUndo,
      selectedId,
    ],
  );

  const nodeActions = useMemo<MindmapNodeActions>(
    () => ({
      onSelect: (id) => {
        setSelectedId(id);
        if (editingId && editingId !== id) setEditingId(null);
      },
      onStartEdit: (id) => {
        setSelectedId(id);
        setEditingId(id);
      },
      onCommitEdit: handleCommitEdit,
      onCancelEdit: () => setEditingId(null),
      onToggleCollapse: handleToggleCollapse,
      onSeekAudio,
    }),
    [editingId, handleCommitEdit, handleToggleCollapse, onSeekAudio],
  );

  const visibleCount = layoutResult?.boxes.size ?? 0;
  const showMinimapToggle = !isCompact && visibleCount >= MINIMAP_AUTO_NODE_THRESHOLD;
  const minimapDefaultOpen = showMinimapToggle && canvasWidth >= MINIMAP_AUTO_MIN_WIDTH_PX;
  const minimapOpen = minimapManual ?? minimapDefaultOpen;
  const selectedNode = doc && selectedId ? doc.nodes[selectedId] ?? null : null;
  const hasPublicNotes = privacy.publicBlockCount > 0 && !privacy.privacyUnavailable;

  if (loading) {
    return (
      <div
        data-testid="mindmap-studio-loading"
        className="flex min-h-[360px] flex-1 items-center justify-center rounded-[16px] border text-[13.5px]"
        style={{
          backgroundColor: 'var(--bg-card)',
          borderColor: 'var(--border-hairline)',
          color: 'var(--text-secondary)',
        }}
      >
        {t('studio.mindmap.loading')}
      </div>
    );
  }

  if (!doc || !layoutResult) {
    return (
      <section
        data-testid="mindmap-studio-empty"
        aria-label={t('studio.mindmap.title')}
        className="mx-auto flex w-full max-w-[640px] flex-col items-center gap-3.5 rounded-[16px] border px-6 py-12 text-center"
        style={{
          backgroundColor: 'var(--bg-card)',
          borderColor: 'var(--border-hairline)',
        }}
      >
        <span
          className="inline-flex size-12 items-center justify-center rounded-[14px]"
          style={{
            backgroundColor: 'var(--accent-soft)',
            color: 'var(--accent-text)',
          }}
        >
          <Icon name="git-branch" size={22} />
        </span>

        <h2
          className="m-0 text-[18px] font-semibold tracking-[-0.015em]"
          style={{ color: 'var(--text-primary)' }}
        >
          {t('studio.mindmap.emptyTitle')}
        </h2>

        <p
          className="m-0 max-w-[480px] text-[13.5px] leading-[1.55]"
          style={{ color: 'var(--text-secondary)' }}
        >
          {hasPublicNotes
            ? t('studio.mindmap.emptyDesc')
            : t('studio.mindmap.emptyPrivateOnlyDesc')}
        </p>

        <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
          <CustomButton
            variant="primary"
            visualSize="md"
            loading={busy}
            disabled={!hasPublicNotes}
            data-testid="mindmap-create-ai"
            onClick={() => void handleGenerate(true)}
          >
            <Icon name="sparkles" size={15} />
            <span>{busy ? t('studio.mindmap.creating') : t('studio.mindmap.create')}</span>
          </CustomButton>

          <CustomButton
            variant="secondary"
            visualSize="md"
            disabled={busy || !hasPublicNotes}
            data-testid="mindmap-create-outline"
            onClick={() => void handleGenerate(false)}
          >
            <Icon name="list" size={15} />
            <span>{t('studio.mindmap.fromOutline')}</span>
          </CustomButton>

          <CustomButton
            variant="ghost"
            visualSize="md"
            disabled={busy}
            data-testid="mindmap-create-blank"
            onClick={handleStartBlank}
          >
            <Icon name="plus" size={14} />
            <span>{t('studio.mindmap.startBlank')}</span>
          </CustomButton>
        </div>
      </section>
    );
  }

  const selectionBar = selectedNode ? (
    <MindmapSelectionBar
      doc={doc}
      node={selectedNode}
      theme={mindmapTheme}
      isCompact={isCompact}
      busy={busy}
      onStartEdit={(id) => setEditingId(id)}
      onAddChild={handleAddChild}
      onAddSibling={handleAddSibling}
      onUpdateNode={handleUpdateNode}
      onReparent={handleReparent}
      onMoveSibling={handleMoveSibling}
      onDelete={handleDeleteBranch}
      onRunBranchAction={(action) => void handleRunBranchAction(action)}
      onSeekAudio={onSeekAudio}
      onPeekSource={onPeekSource}
      onExploreNodeInAi={onExploreNodeInAi}
    />
  ) : null;

  return (
    <section
      data-testid="mindmap-studio-view"
      aria-label={t('studio.mindmap.title')}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="flex min-h-[480px] flex-1 flex-col gap-2.5 outline-none"
      style={{
        height:
          scopeKind === 'course'
            ? 'clamp(500px, calc(var(--vn-viewport-height, 100dvh) - 270px), 780px)'
            : 'clamp(480px, calc(var(--vn-viewport-height, 100dvh) - 220px), 860px)',
      }}
    >
      <MindmapToolbar
        layout={doc.layout}
        stylePreset={doc.stylePreset}
        colorMode={colorMode}
        viewMode={viewMode}
        isCompact={isCompact}
        canUndo={history.past.length > 0}
        undoLabel={history.past[history.past.length - 1]?.label ?? null}
        canRedo={history.future.length > 0}
        redoLabel={history.future[0]?.label ?? null}
        hasSelectedNode={Boolean(selectedNode)}
        hasPublicNotes={hasPublicNotes}
        canInsertIntoNotes={scopeKind === 'lecture' && Boolean(onCreateBlock)}
        busy={busy}
        nodeCount={Object.keys(doc.nodes).length}
        onChangeLayout={handleChangeLayout}
        onChangeStyle={handleChangeStyle}
        onToggleViewMode={() => setViewMode((m) => (m === 'canvas' ? 'outline' : 'canvas'))}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onRegenerateAi={() => void handleGenerate(true)}
        onRebuildOutline={() => void handleGenerate(false)}
        onRunBranchAction={(action) => void handleRunBranchAction(action)}
        onExportSvg={handleExportSvg}
        onExportPng={() => void handleExportPng()}
        onExportOutline={handleExportOutline}
        onInsertIntoNotes={
          scopeKind === 'lecture' && onCreateBlock ? () => void handleInsertIntoNotes() : undefined
        }
      />

      {viewMode === 'outline' ? (
        <div
          className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[16px] border"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <MindmapOutlineView
            doc={doc}
            theme={mindmapTheme}
            isCompact={isCompact}
            selectedId={selectedId}
            editingId={editingId}
            onSelect={(id) => {
              setSelectedId(id);
              if (editingId && editingId !== id) setEditingId(null);
            }}
            onStartEdit={(id) => {
              setSelectedId(id);
              setEditingId(id);
            }}
            onCommitEdit={handleCommitEdit}
            onCancelEdit={() => setEditingId(null)}
            onToggleCollapse={handleToggleCollapse}
            onAddChild={handleAddChild}
            onDelete={handleDeleteBranch}
            onSeekAudio={onSeekAudio}
          />
          {!isCompact && selectionBar ? (
            <div
              className="flex justify-center border-t p-2"
              style={{
                backgroundColor: 'var(--bg-card)',
                borderColor: 'var(--border-hairline)',
              }}
            >
              {selectionBar}
            </div>
          ) : null}
        </div>
      ) : (
        <ReactFlowProvider>
          <MindmapFlowCanvas
            doc={doc}
            layoutResult={layoutResult}
            theme={mindmapTheme}
            colorMode={colorMode}
            isCompact={isCompact}
            prefersReducedMotion={prefersReducedMotion}
            morphing={morphing}
            selectedId={selectedId}
            editingId={editingId}
            dropTargetId={dropTargetId}
            nodeActions={nodeActions}
            fitToken={fitToken}
            minimapOpen={minimapOpen}
            showMinimapToggle={showMinimapToggle}
            onToggleMinimap={() => setMinimapManual((prev) => !(prev ?? minimapDefaultOpen))}
            onCanvasWidthChange={setCanvasWidth}
            onMeasuredSizes={handleMeasuredSizes}
            onClearSelection={() => {
              setSelectedId(null);
              setEditingId(null);
            }}
            onNodeSelect={(id) => {
              setSelectedId(id);
              if (editingId && editingId !== id) setEditingId(null);
            }}
            onDragHoverTarget={setDropTargetId}
            onDropReparent={handleReparent}
            onAutoTidy={handleAutoTidy}
            selectionBar={selectionBar}
          />
        </ReactFlowProvider>
      )}

      {/* Compact mobile contextual bottom action bar (shown ONLY on selection) */}
      {isCompact && selectionBar ? selectionBar : null}

      {/* Screen-reader live announcements */}
      <span className="sr-only" role="status" aria-live="polite">
        {liveStatus}
      </span>
    </section>
  );
}

export default MindmapStudio;
