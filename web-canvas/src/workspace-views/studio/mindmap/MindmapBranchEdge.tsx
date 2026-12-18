import { memo } from 'react';
import { EdgeLabelRenderer, type EdgeProps } from '@xyflow/react';
import { buildMindmapEdgeDrawing } from '../../../shared/mindmapLayout';
import { resolveMindmapConnectorColor } from '../../../shared/mindmapTheme';
import type { MindmapRfEdge } from './mindmapFlowTypes';

export const MindmapBranchEdge = memo(function MindmapBranchEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  data,
}: EdgeProps<MindmapRfEdge>) {
  if (!data) return null;
  const { layoutEdge, theme } = data;
  const drawing = buildMindmapEdgeDrawing(
    layoutEdge,
    { x: sourceX, y: sourceY },
    { x: targetX, y: targetY },
    theme.edgeStyle,
  );
  const strokeColor =
    layoutEdge.kind === 'spine'
      ? theme.connector
      : resolveMindmapConnectorColor(theme, layoutEdge.colorKey);
  const dotColor = resolveMindmapConnectorColor(theme, layoutEdge.colorKey);

  return (
    <>
      <g
        data-testid={`mindmap-edge-${id}`}
        data-edge-kind={layoutEdge.kind}
        data-edge-primary={layoutEdge.primary ? 'true' : undefined}
        className="pointer-events-none"
      >
        {drawing.fillPath ? (
          <path
            d={drawing.fillPath}
            fill={strokeColor}
            fillOpacity={layoutEdge.primary ? 0.92 : 0.85}
          />
        ) : null}

        {drawing.strokePath ? (
          <path
            d={drawing.strokePath}
            fill="none"
            stroke={strokeColor}
            strokeWidth={drawing.strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={layoutEdge.dashed ? '6 5' : undefined}
          />
        ) : null}

        {drawing.arrowPath ? <path d={drawing.arrowPath} fill={strokeColor} /> : null}

        {drawing.dot ? (
          <circle
            cx={drawing.dot.x}
            cy={drawing.dot.y}
            r={5}
            fill={dotColor}
            stroke={theme.canvas}
            strokeWidth={2}
          />
        ) : null}
      </g>

      {layoutEdge.label ? (
        <EdgeLabelRenderer>
          <div
            data-testid={`mindmap-edge-label-${id}`}
            className="nodrag nopan pointer-events-none absolute rounded-full border px-2 py-0.5 text-[11.5px] font-semibold"
            style={{
              transform: `translate(-50%, -50%) translate(${drawing.labelX}px, ${drawing.labelY}px)`,
              backgroundColor: theme.canvas,
              borderColor: strokeColor,
              color: theme.secondaryInk,
              boxShadow: 'var(--shadow-sm)',
            }}
          >
            {layoutEdge.label}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
});
