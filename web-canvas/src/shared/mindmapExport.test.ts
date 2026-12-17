// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { sanitizeSvg } from '../living-editor/visual/svgSanitizer';
import { createBlankMindmap, MINDMAP_LAYOUTS, MINDMAP_STYLE_PRESETS, normalizeMindmapDocument } from './mindmapDocument';
import {
  auditMindmapSvg,
  buildMindmapFileName,
  buildMindmapNoteVisual,
  buildMindmapSvg,
  escapeMindmapXml,
  formatMindmapTimestamp,
  safeMindmapSvgColor,
  serializeMindmapOutline,
} from './mindmapExport';
import { computeMindmapLayout } from './mindmapLayout';
import { mindmapContrastRatio, resolveMindmapTheme, type MindmapTheme } from './mindmapTheme';
import { validateSvgVisualMarkup } from './noteFormatting';
import type { BranchColorKey, MindmapDocument } from './studioArtifactTypes';

const HOSTILE = '<script>alert("x")</script> onload=alert(1) javascript:void(0) "quoted" \'single\' & <foreignObject>';

function hostileDoc(): MindmapDocument {
  const doc = createBlankMindmap({ scopeKind: 'lecture', scopeId: 'lec_x', title: `Map ${HOSTILE}`, now: 1 });
  const nodes = { ...doc.nodes };
  nodes.a = {
    id: 'a',
    parentId: doc.rootId,
    order: 0,
    label: HOSTILE,
    note: `<img src=x onerror=alert(1)> ${HOSTILE}`,
    sourceRef: { lectureId: 'lec_x', blockId: 'b1', audioStartMs: 754_000 },
    timeLabel: '<b>T1</b>',
    branchColor: 'url(javascript:alert(1))' as unknown as BranchColorKey,
  };
  nodes.b = { id: 'b', parentId: 'a', order: 0, label: 'Độ phức tạp $O(n\\log n)$', edgeLabel: '<svg onload=1>' };
  nodes.c = { id: 'c', parentId: doc.rootId, order: 1, label: 'Nhánh "B" & <C>', collapsed: true };
  nodes.d = { id: 'd', parentId: 'c', order: 0, label: 'Hidden child' };
  return normalizeMindmapDocument({
    ...doc,
    nodes,
    crossLinks: [{ id: 'l1', fromNodeId: 'b', toNodeId: 'c', label: '"><script>1</script>' }],
  });
}

function countOccurrences(haystack: string, needle: RegExp): number {
  return (haystack.match(needle) ?? []).length;
}

describe('mindmapExport pure SVG safety (M2)', () => {
  it('XML-escapes all labels, notes, edge labels, and the title', () => {
    expect(escapeMindmapXml(`<a href="x">'&'</a>\u0000\u0008`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
    const doc = hostileDoc();
    for (const layout of MINDMAP_LAYOUTS) {
      const result = computeMindmapLayout(doc, layout);
      const { svg } = buildMindmapSvg(doc, result, resolveMindmapTheme('color-branches', 'light'));
      expect(countOccurrences(svg, /<foreignObject/gi)).toBe(0);
      expect(countOccurrences(svg, /<script/gi)).toBe(0);
      expect(countOccurrences(svg, /<img/gi)).toBe(0);
      expect(countOccurrences(svg, /<b>/gi)).toBe(0);
      // No attribute anywhere may be an event handler or a script URI.
      const tags = svg.match(/<[a-zA-Z][^>]*>/g) ?? [];
      for (const tag of tags) {
        expect(tag).not.toMatch(/\son[a-z]+=/i);
        expect(tag.toLowerCase()).not.toContain('javascript:');
        expect(tag.toLowerCase()).not.toContain('url(');
      }
      expect(svg).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
      expect(svg).toContain('<title>Map &lt;script&gt;');
      expect(auditMindmapSvg(svg)).toEqual({ ok: true });
    }
  });

  it('allows only strict #rrggbb colors', () => {
    expect(safeMindmapSvgColor('#2563EB')).toBe('#2563eb');
    expect(safeMindmapSvgColor('red', '#111111')).toBe('#111111');
    expect(safeMindmapSvgColor('url(#x)')).toBe('#64748b');
    expect(safeMindmapSvgColor('#fff')).toBe('#64748b');
    expect(safeMindmapSvgColor('#2563eb" onload="x')).toBe('#64748b');
    const evilTheme = {
      ...resolveMindmapTheme('apple-minimal', 'light'),
      canvas: 'javascript:alert(1)',
      connector: '" onmouseover="x',
    } as MindmapTheme;
    const doc = hostileDoc();
    const { svg } = buildMindmapSvg(doc, computeMindmapLayout(doc, 'radial'), evilTheme);
    const fills = [...svg.matchAll(/(?:fill|stroke)="([^"]*)"/g)].map((m) => m[1]);
    for (const value of fills) expect(value).toMatch(/^(?:#[0-9a-f]{6}|none)$/);
    expect(auditMindmapSvg(svg)).toEqual({ ok: true });
  });

  it('flags unsafe markup if it were ever produced', () => {
    expect(auditMindmapSvg('<svg xmlns="http://www.w3.org/2000/svg"><foreignObject/></svg>').ok).toBe(false);
    expect(auditMindmapSvg('<svg xmlns="http://www.w3.org/2000/svg"><rect onclick="x"/></svg>').ok).toBe(false);
    expect(auditMindmapSvg('<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:x"/></svg>').ok).toBe(false);
    expect(auditMindmapSvg('<svg xmlns="http://www.w3.org/2000/svg"><text>javascript: on=1 tips</text></svg>').ok).toBe(true);
  });
});

describe('mindmapExport validator round-trip (M1)', () => {
  it('passes validateSvgVisualMarkup and the living-editor sanitizer for every layout and theme', () => {
    const doc = hostileDoc();
    for (const preset of MINDMAP_STYLE_PRESETS) {
      for (const mode of ['light', 'dark'] as const) {
        for (const layout of MINDMAP_LAYOUTS) {
          const exported = buildMindmapSvg(doc, computeMindmapLayout(doc, layout), resolveMindmapTheme(preset, mode));
          const validated = validateSvgVisualMarkup(exported.svg);
          expect(validated.ok, `${preset}/${mode}/${layout}`).toBe(true);
          const sanitized = sanitizeSvg(exported.svg, `mm-${layout}`);
          expect(sanitized.ok, `${preset}/${mode}/${layout}`).toBe(true);
          if (sanitized.ok) {
            expect(sanitized.svgHtml).not.toMatch(/<foreignObject|<script/i);
            expect(sanitized.svgHtml).toContain('<path');
            expect(sanitized.svgHtml).toContain('<tspan');
          }
          expect(exported.width).toBeGreaterThan(0);
          expect(exported.height).toBeGreaterThan(0);
        }
      }
    }
  });

  it('produces an insertable svg code-block payload', () => {
    const doc = hostileDoc();
    const exported = buildMindmapSvg(doc, computeMindmapLayout(doc, 'logic-tree'), resolveMindmapTheme('academic-structured', 'light'));
    const visual = buildMindmapNoteVisual(exported)!;
    expect(visual.codeLang).toBe('svg');
    expect(visual.contentMd.startsWith('<svg')).toBe(true);
  });
});

describe('mindmapExport outline + helpers', () => {
  it('serializes an indented outline with timestamps, notes, and links', () => {
    const doc = hostileDoc();
    const md = serializeMindmapOutline(doc);
    const lines = md.split('\n');
    expect(lines[0]).toMatch(/^# Map /);
    expect(md).toContain('- <b>T1</b>: ');
    expect(md).toContain('[12:34]');
    expect(md).toContain('  - Độ phức tạp $O(n\\log n)$');
    expect(md).toContain('- Hidden child');
    expect(md).toContain('->');
    expect(serializeMindmapOutline(doc, { includeTimestamps: false, includeNotes: false })).not.toContain('[12:34]');
  });

  it('formats timestamps and safe file names', () => {
    expect(formatMindmapTimestamp(754_000)).toBe('12:34');
    expect(formatMindmapTimestamp(3_723_000)).toBe('1:02:03');
    expect(buildMindmapFileName('Thuật toán: Dijkstra / A*?', 'svg')).toBe('Thuật-toán-Dijkstra-A.svg');
    expect(buildMindmapFileName('   ', 'png')).toBe('mindmap.png');
  });
});

describe('mindmapTheme WCAG contrast', () => {
  it('keeps text >= 4.5:1 and connectors >= 3:1 across all 4 themes in Light and Dark', () => {
    for (const preset of MINDMAP_STYLE_PRESETS) {
      for (const mode of ['light', 'dark'] as const) {
        const t = resolveMindmapTheme(preset, mode);
        const label = `${preset}/${mode}`;
        expect(mindmapContrastRatio(t.rootInk, t.rootFill), `${label} root`).toBeGreaterThanOrEqual(4.5);
        expect(mindmapContrastRatio(t.cardInk, t.cardFill), `${label} card`).toBeGreaterThanOrEqual(4.5);
        expect(mindmapContrastRatio(t.leafInk, t.leafFill), `${label} leaf`).toBeGreaterThanOrEqual(4.5);
        expect(mindmapContrastRatio(t.secondaryInk, t.canvas), `${label} secondary`).toBeGreaterThanOrEqual(4.5);
        expect(mindmapContrastRatio(t.pillInk, t.pillFill), `${label} pill`).toBeGreaterThanOrEqual(4.5);
        expect(mindmapContrastRatio(t.connector, t.canvas), `${label} connector`).toBeGreaterThanOrEqual(3);
        for (const [key, tint] of Object.entries(t.branches)) {
          expect(mindmapContrastRatio(tint.ink, tint.fill), `${label} ${key} ink`).toBeGreaterThanOrEqual(4.5);
          expect(mindmapContrastRatio(tint.stroke, t.canvas), `${label} ${key} stroke`).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });
});
