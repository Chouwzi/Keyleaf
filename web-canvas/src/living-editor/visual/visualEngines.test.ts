// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { buildStandaloneSvgExport, sanitizeSvg } from './svgSanitizer';
import {
  extractVisualTitle,
  renderChartSpecToSvg,
  type ChartSpec,
  type ChartType,
} from './chartRenderer';
import {
  isMarkdownTable,
  parseMarkdownTable,
  tableToCsv,
  tableToMarkdown,
} from './tableParser';

describe('svgSanitizer', () => {
  it('strips dangerous elements and attributes while preserving valid SVG geometry', () => {
    const hostileSvg = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200" onload="alert(1)">
        <defs>
          <marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto">
            <path d="M0,0 L8,3 L0,6 Z" fill="#2563eb" />
          </marker>
          <linearGradient id="grad" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stop-color="#2563eb" />
            <stop offset="100%" stop-color="#0d9488" />
          </linearGradient>
          <g id="node1">
            <circle cx="30" cy="30" r="14" fill="url(#grad)" />
          </g>
        </defs>
        <script>alert("xss")</script>
        <foreignObject width="100" height="100"><div>injected</div></foreignObject>
        <image href="https://evil.example/x.png" width="50" height="50" />
        <style>@import url(https://evil.example/s.css);</style>
        <a href="javascript:alert(1)"><text x="10" y="20">bad link</text></a>
        <animate attributeName="x" from="0" to="100" dur="1s" />
        <iframe src="https://evil.example/frame" />
        <use href="https://evil.example/sprite.svg#x" x="0" y="0" />
        <rect x="10" y="10" width="80" height="40" onclick="steal()" style="background:url(https://evil.example/bg.png)" fill="url(#grad)" />
        <rect x="100" y="10" width="20" height="20" fill="url(https://evil.example/g.svg#g)" style="color:red;behavior:expression(alert(1))" />
        <path d="M10,80 L200,80" stroke="#2563eb" marker-end="url(#arrow)" />
        <circle cx="240" cy="80" r="18" fill="#10b981" />
        <text x="20" y="140" font-size="14" href="javascript:alert(1)">Safe Label</text>
        <use href="#node1" x="100" y="90" />
        <use xlink:href="#node1" x="140" y="90" />
      </svg>
    `;

    const res = sanitizeSvg(hostileSvg, 'sec_1');
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const html = res.svgHtml;
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<foreignObject/i);
    expect(html).not.toMatch(/<image/i);
    expect(html).not.toMatch(/<style/i);
    expect(html).not.toMatch(/<a[\s>]/i);
    expect(html).not.toMatch(/<animate/i);
    expect(html).not.toMatch(/<iframe/i);
    expect(html).not.toMatch(/\bonload\s*=/i);
    expect(html).not.toMatch(/\bonclick\s*=/i);
    expect(html).not.toMatch(/javascript:/i);
    expect(html).not.toMatch(/expression\(/i);
    expect(html).not.toContain('evil.example');

    // Valid geometry and defs preserved
    expect(html).toContain('<path');
    expect(html).toContain('<circle');
    expect(html).toContain('<rect');
    expect(html).toContain('<text');
    expect(html).toContain('<marker');
    expect(html).toContain('<linearGradient');
    expect(html).toContain('<use');
    expect(html).toContain('href="#vn_sec_1_node1"');
    expect(html).toContain('Safe Label');
  });

  it('strips markdown svg fences, escapes bare ampersands, derives viewBox, sets role="img", and extracts title', () => {
    const fenced = [
      '```svg',
      '<svg width="400" height="200">',
      '  <title>Supply & Demand Curve</title>',
      '  <rect x="20" y="20" width="120" height="60" fill="#2563eb" />',
      '  <text x="30" y="55">A & B &amp; C &#8594; D</text>',
      '</svg>',
      '```',
    ].join('\n');

    const res = sanitizeSvg(fenced, 'fence_1');
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.title).toBe('Supply & Demand Curve');
    expect(res.svgHtml).toContain('viewBox="0 0 400 200"');
    expect(res.svgHtml).toContain('width="100%"');
    expect(res.svgHtml).toContain('width="100%"');
    expect(res.svgHtml).not.toContain('height="auto"');
    expect(res.svgHtml).toContain('preserveAspectRatio="xMidYMid meet"');
    expect(res.svgHtml).toContain('role="img"');
    expect(res.svgHtml).toContain('A &amp; B &amp; C');
    expect(res.svgHtml).not.toContain('&amp;amp;');
    expect(res.svgHtml).not.toContain('```');

    // Title extraction ignores stripped child elements such as <script> inside <title>
    const sneakyTitle = sanitizeSvg(
      '<svg viewBox="0 0 100 100"><title><script>alert(1)</script>Clean Title</title><circle cx="50" cy="50" r="20" /></svg>',
      'sneaky_1',
    );
    expect(sneakyTitle.ok).toBe(true);
    if (sneakyTitle.ok) {
      expect(sneakyTitle.title).toBe('Clean Title');
      expect(sneakyTitle.svgHtml).not.toContain('alert');
    }
  });

  it('namespaces id, url(#...), and use href="#..." uniquely per scopeId without collisions', () => {
    const diagram = `
      <svg viewBox="0 0 240 120">
        <defs>
          <marker id="arrow" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto">
            <path d="M0,0 L6,3 L0,6 Z" fill="#2563eb" />
          </marker>
          <linearGradient id="grad">
            <stop offset="0%" stop-color="#2563eb" />
            <stop offset="100%" stop-color="#10b981" />
          </linearGradient>
        </defs>
        <path d="M10,60 L200,60" stroke="url(#grad)" marker-end="url(#arrow)" />
        <use href="#arrow" x="20" y="20" />
      </svg>
    `;

    const first = sanitizeSvg(diagram, 'blk_1');
    const second = sanitizeSvg(diagram, 'blk_2');
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(first.svgHtml).toContain('id="vn_blk_1_arrow"');
    expect(first.svgHtml).toContain('marker-end="url(#vn_blk_1_arrow)"');
    expect(first.svgHtml).toContain('stroke="url(#vn_blk_1_grad)"');
    expect(first.svgHtml).toContain('href="#vn_blk_1_arrow"');

    expect(second.svgHtml).toContain('id="vn_blk_2_arrow"');
    expect(second.svgHtml).toContain('marker-end="url(#vn_blk_2_arrow)"');
    expect(second.svgHtml).toContain('stroke="url(#vn_blk_2_grad)"');
    expect(second.svgHtml).toContain('href="#vn_blk_2_arrow"');

    // No unprefixed original IDs or cross-block leakage
    expect(first.svgHtml).not.toContain('id="arrow"');
    expect(first.svgHtml).not.toContain('vn_blk_2_');
    expect(second.svgHtml).not.toContain('vn_blk_1_');
  });

  it('normalizes unthemed pure black to var(--text-primary), strips full-bleed white background rect, and rejects invalid/malformed SVG', () => {
    const unthemed = `
      <svg viewBox="0 0 400 240">
        <title>Architecture</title>
        <rect x="0" y="0" width="400" height="240" fill="#ffffff" />
        <rect x="40" y="40" width="120" height="60" fill="#fff" stroke="#000" />
        <line x1="160" y1="70" x2="260" y2="70" stroke="black" stroke-width="2" />
        <text x="60" y="75" fill="#000000">Client</text>
      </svg>
    `;

    const res = sanitizeSvg(unthemed, 'theme_1', 'dark');
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Full-bleed background rect removed, inner box rect preserved
    expect(res.svgHtml).not.toMatch(/width="400"[^>]*height="240"/);
    expect(res.svgHtml).toContain('width="120"');
    // Pure black normalized to theme CSS variable
    expect(res.svgHtml).toContain('stroke="var(--text-primary)"');
    expect(res.svgHtml).toContain('fill="var(--text-primary)"');
    expect(res.svgHtml).not.toContain('"#000"');
    expect(res.svgHtml).not.toContain('"#000000"');
    expect(res.svgHtml).not.toContain('"black"');

    // Standalone export resolves CSS variables cleanly for both themes
    const lightExport = buildStandaloneSvgExport(res.svgHtml, 'light');
    const darkExport = buildStandaloneSvgExport(res.svgHtml, 'dark');
    expect(lightExport).not.toContain('var(--');
    expect(darkExport).not.toContain('var(--');
    expect(lightExport).toContain('#0f172a');
    expect(darkExport).toContain('#f1f5f9');

    // Rejects empty, non-SVG, script-only, and malformed XML cleanly
    expect(sanitizeSvg('', 'bad_1').ok).toBe(false);
    expect(sanitizeSvg('   ', 'bad_2').ok).toBe(false);
    expect(sanitizeSvg('<div>Not an SVG</div>', 'bad_3').ok).toBe(false);
    expect(sanitizeSvg('<svg><script>alert(1)</script></svg>', 'bad_4').ok).toBe(false);
    expect(sanitizeSvg('<svg viewBox="0 0 100 100"><g><rect x="0" y="0" width="10" height="10"></svg>', 'bad_5').ok).toBe(false);
    expect(sanitizeSvg('<svg viewBox="0 0 100 100"><rect x="10', 'bad_6').ok).toBe(false);
  });

  it('blocks CSS image-set/position:fixed overlays, strips class and non-root xmlns, injects xmlns:xlink before DOMParser, and sets color on standalone exports', () => {
    const cssAttackSvg = `
      <svg viewBox="0 0 200 100" class="fixed inset-0" style="position:fixed;inset:0;z-index:9999">
        <g xmlns="http://www.w3.org/1999/xhtml" class="overlay-hijack">
          <rect x="10" y="10" width="50" height="30" style="background-image:image-set('https://evil.example/a.png' 1x)" fill="#2563eb" />
          <circle cx="120" cy="50" r="20" style="position:fixed;fill:#000;stroke-width:2" />
        </g>
      </svg>
    `;

    const sec = sanitizeSvg(cssAttackSvg, 'css_1');
    expect(sec.ok).toBe(true);
    if (sec.ok) {
      expect(sec.svgHtml).not.toMatch(/image-set/i);
      expect(sec.svgHtml).not.toContain('evil.example');
      expect(sec.svgHtml).not.toMatch(/position\s*:/i);
      expect(sec.svgHtml).not.toMatch(/z-index\s*:/i);
      expect(sec.svgHtml).not.toMatch(/\bclass=/i);
      expect(sec.svgHtml).not.toContain('http://www.w3.org/1999/xhtml');
      // Only root <svg> retains xmlns
      expect(sec.svgHtml.match(/\bxmlns=/g)?.length).toBe(1);
      // Safe presentation declarations in style are preserved & black normalized
      expect(sec.svgHtml).toContain('fill:var(--text-primary);stroke-width:2');
    }

    // Injects xmlns:xlink on <svg> before DOMParser.parseFromString when xlink: is used without declaration
    const parseSpy = vi.spyOn(DOMParser.prototype, 'parseFromString');
    try {
      const xlinkSvg =
        '<svg viewBox="0 0 100 100"><defs><g id="n"><circle cx="10" cy="10" r="5" /></g></defs><use xlink:href="#n" /></svg>';
      const xlRes = sanitizeSvg(xlinkSvg, 'xl_1');
      expect(xlRes.ok).toBe(true);
      if (xlRes.ok) {
        expect(xlRes.svgHtml).toContain('href="#vn_xl_1_n"');
      }
      const passedXml = parseSpy.mock.calls[0]?.[0] ?? '';
      expect(passedXml).toContain('xmlns:xlink="http://www.w3.org/1999/xlink"');

      // Does not duplicate xmlns:xlink when already declared
      parseSpy.mockClear();
      const declaredXlinkSvg =
        '<svg xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100"><defs><g id="n"><circle cx="10" cy="10" r="5" /></g></defs><use xlink:href="#n" /></svg>';
      expect(sanitizeSvg(declaredXlinkSvg, 'xl_2').ok).toBe(true);
      const passedDeclaredXml = parseSpy.mock.calls[0]?.[0] ?? '';
      expect(passedDeclaredXml.match(/xmlns:xlink=/g)?.length).toBe(1);
    } finally {
      parseSpy.mockRestore();
    }

    // Standalone dark-mode export adds explicit root color so currentColor stays legible
    const currentColorSvg = sanitizeSvg(
      '<svg viewBox="0 0 120 60"><path d="M10,30 L110,30" stroke="currentColor" stroke-width="2" /></svg>',
      'cc_1',
    );
    expect(currentColorSvg.ok).toBe(true);
    if (currentColorSvg.ok) {
      const darkExport = buildStandaloneSvgExport(currentColorSvg.svgHtml, 'dark');
      const lightExport = buildStandaloneSvgExport(currentColorSvg.svgHtml, 'light');
      expect(darkExport).toMatch(/<svg[^>]*\scolor="#f1f5f9"/);
      expect(lightExport).toMatch(/<svg[^>]*\scolor="#0f172a"/);
    }
  });

  it('keeps unthemed text, arrowheads, dark-slate inks, and light node cards readable in dark mode while preserving light mode palette', () => {
    const diagram = `
      <svg viewBox="0 0 560 180">
        <defs>
          <marker id="arrowDefault" markerWidth="10" markerHeight="10" refX="8" refY="3.5" orient="auto">
            <polygon points="0 0, 10 3.5, 0 7" />
          </marker>
          <marker id="arrowDark" markerWidth="10" markerHeight="10" refX="8" refY="3.5" orient="auto">
            <path d="M0,0 L10,3.5 L0,7 Z" fill="#333333" />
          </marker>
        </defs>
        <rect x="20" y="30" width="90" height="50" fill="#dbeafe" stroke="#1e3a8a" />
        <rect x="140" y="30" width="90" height="50" fill="#f1f5f9" stroke="#334155" />
        <rect x="260" y="30" width="90" height="50" fill="#2563eb" />
        <rect x="380" y="30" width="90" height="50" fill="#1e293b" stroke="#64748b" />
        <line x1="110" y1="55" x2="140" y2="55" stroke="#1e293b" marker-end="url(#arrowDefault)" />
        <line x1="230" y1="55" x2="260" y2="55" stroke="#475569" marker-end="url(#arrowDark)" />
        <text x="65" y="60">V1</text>
        <text x="185" y="60" fill="#1e293b">V2</text>
        <text x="305" y="60" fill="#ffffff">V3</text>
        <text x="425" y="60" style="fill:#333;font-size:14px">V4</text>
        <g fill="#0f172a">
          <text x="65" y="140">V5</text>
        </g>
        <text x="185" y="140" fill="#1e3a8a">V6</text>
        <text x="305" y="140" fill="rgb(51, 65, 85)">V7</text>
      </svg>
    `;

    const darkRes = sanitizeSvg(diagram, 'dk_contrast', 'dark');
    expect(darkRes.ok).toBe(true);
    if (!darkRes.ok) return;

    const darkDoc = new DOMParser().parseFromString(darkRes.svgHtml, 'image/svg+xml');
    expect(darkDoc.getElementsByTagName('parsererror').length).toBe(0);

    // Unthemed <text> and unthemed/dark <marker> shapes get theme foreground fill
    const texts = Array.from(darkDoc.querySelectorAll('text'));
    expect(texts.find((t) => t.textContent === 'V1')?.getAttribute('fill')).toBe(
      'var(--text-primary)',
    );
    expect(texts.find((t) => t.textContent === 'V2')?.getAttribute('fill')).toBe(
      'var(--text-primary)',
    );
    // Intentional white text on vibrant blue accent card stays white
    expect(texts.find((t) => t.textContent === 'V3')?.getAttribute('fill')).toBe('#ffffff');
    // Inline style dark fill lifts to theme foreground
    expect(texts.find((t) => t.textContent === 'V4')?.getAttribute('style')).toContain(
      'fill:var(--text-primary)',
    );
    // Group dark neutral fill lifts so inherited V5 text is bright
    expect(darkDoc.querySelector('g')?.getAttribute('fill')).toBe('var(--text-primary)');
    // Dark chromatic text (#1e3a8a) lifts to a lighter chromatic hex (not raw #1e3a8a)
    const v6Fill = texts.find((t) => t.textContent === 'V6')?.getAttribute('fill') ?? '';
    expect(v6Fill).not.toBe('#1e3a8a');
    expect(v6Fill).toMatch(/^#[0-9a-f]{6}$/i);
    // rgb(51, 65, 85) dark slate text lifts
    expect(texts.find((t) => t.textContent === 'V7')?.getAttribute('fill')).toBe(
      'var(--text-primary)',
    );

    // Marker arrowheads are legible in dark mode
    const markerPoly = darkDoc.querySelector('marker polygon');
    const markerPath = darkDoc.querySelector('marker path');
    expect(markerPoly?.getAttribute('fill')).toBe('var(--text-primary)');
    expect(markerPath?.getAttribute('fill')).toBe('var(--text-primary)');

    // Light container fills darken in dark mode while accent & dark card fills stay intact
    const rects = Array.from(darkDoc.querySelectorAll('rect'));
    const pastelRectFill = rects[0]?.getAttribute('fill') ?? '';
    expect(pastelRectFill).not.toBe('#dbeafe');
    expect(pastelRectFill).toMatch(/^#[0-9a-f]{6}$/i);
    expect(rects[1]?.getAttribute('fill')).toBe('var(--bg-subtle)');
    expect(rects[2]?.getAttribute('fill')).toBe('#2563eb');
    expect(rects[3]?.getAttribute('fill')).toBe('#1e293b');

    // Dark connector lines lift to readable foreground tokens
    const lines = Array.from(darkDoc.querySelectorAll('line'));
    expect(lines[0]?.getAttribute('stroke')).toBe('var(--text-primary)');
    expect(lines[1]?.getAttribute('stroke')).toBe('var(--text-secondary)');

    // Standalone dark export resolves all CSS variables with zero dark text left
    const exportedDark = buildStandaloneSvgExport(darkRes.svgHtml, 'dark');
    expect(exportedDark).not.toContain('var(--');
    expect(exportedDark).toContain('#f1f5f9');

    // Light mode preserves intentional light-theme pastels and dark slate inks
    const lightRes = sanitizeSvg(diagram, 'lt_contrast', 'light');
    expect(lightRes.ok).toBe(true);
    if (!lightRes.ok) return;
    const lightDoc = new DOMParser().parseFromString(lightRes.svgHtml, 'image/svg+xml');
    const lightRects = Array.from(lightDoc.querySelectorAll('rect'));
    const lightTexts = Array.from(lightDoc.querySelectorAll('text'));
    expect(lightRects[0]?.getAttribute('fill')).toBe('#dbeafe');
    expect(lightRects[1]?.getAttribute('fill')).toBe('#f1f5f9');
    expect(lightTexts.find((t) => t.textContent === 'V1')?.getAttribute('fill')).toBe(
      'var(--text-primary)',
    );
    expect(lightTexts.find((t) => t.textContent === 'V2')?.getAttribute('fill')).toBe('#1e293b');
    expect(lightTexts.find((t) => t.textContent === 'V6')?.getAttribute('fill')).toBe('#1e3a8a');
  });

  it('handles CSS hex/rgb/hsl/named colors, tspan/marker edge cases, inline styles, and adversarial inputs linearly in dark mode', () => {
    const richSvg = `
      <svg viewBox="0 0 600 220" color="#334155">
        <defs>
          <marker id="openChevron" markerWidth="10" markerHeight="10" refX="8" refY="5" orient="auto">
            <path d="M0,1 L8,5 L0,9" stroke="#1e293b" />
          </marker>
          <marker id="dotMarker" markerWidth="8" markerHeight="8" refX="4" refY="4">
            <circle cx="4" cy="4" r="3" />
          </marker>
          <marker id="chromaticArrow" markerWidth="10" markerHeight="10" refX="8" refY="5" orient="auto">
            <path d="M0,0 L10,5 L0,10 Z" fill="#1e3a8a" />
          </marker>
          <marker id="groupArrow" fill="#333" markerWidth="10" markerHeight="10" refX="8" refY="5" orient="auto">
            <polygon points="0 0, 10 5, 0 10" />
          </marker>
        </defs>
        <rect x="10" y="10" width="80" height="40" fill="#dcfce7" stroke="#065f46" />
        <rect x="100" y="10" width="80" height="40" fill="#fef3c7" stroke="#92400e" />
        <rect x="190" y="10" width="80" height="40" style="fill:#f8fafc;stroke:#991b1b" />
        <rect x="280" y="10" width="80" height="40" fill="whitesmoke" />
        <rect x="370" y="10" width="80" height="40" fill="aliceblue" />
        <rect x="460" y="10" width="80" height="40" fill="rgba(255, 255, 255, 0.15)" />
        <text x="20" y="90" fill="hsl(210 25% 18% / 90%)">HslSpace</text>
        <text x="120" y="90" fill="rgb(51 65 85 / 0.9)">RgbSpace</text>
        <text x="220" y="90" fill="navy">Navy</text>
        <text x="290" y="90" fill="darkslategray">DarkSlate</text>
        <text x="390" y="90" fill="dimgray">DimGray</text>
        <text x="470" y="90" fill="rgba(0, 0, 0, 0.02)">Invisible</text>
        <text x="20" y="140" fill="#065f46">Emerald<tspan fill="#92400e">Amber</tspan><tspan fill="#333f">ShortHex</tspan></text>
        <text x="220" y="140" fill="#991b1b">Crimson</text>
        <text x="320" y="140" fill="hsl(0.6turn, 70%, 22%)">TurnHue</text>
        <text x="430" y="140" fill="#1e293bff">Hex8</text>
        <text x="500" y="140" fill="transparent">Ghost</text>
        <g style="fill:#1e293b">
          <text x="20" y="185">InlineGroupText</text>
        </g>
        <text x="200" y="185" fill="none" stroke="#1e293b">Hollow</text>
      </svg>
    `;

    const darkRes = sanitizeSvg(richSvg, 'dk_rich', 'dark');
    expect(darkRes.ok).toBe(true);
    if (!darkRes.ok) return;

    const doc = new DOMParser().parseFromString(darkRes.svgHtml, 'image/svg+xml');
    expect(doc.getElementsByTagName('parsererror').length).toBe(0);

    // Root color lifts in dark mode
    expect(doc.documentElement.getAttribute('color')).toBe('var(--text-primary)');

    // Markers: stroked-only open chevron keeps no injected fill, dot marker gets fill, chromatic lifts, groupArrow lifts on marker
    const openChevronPath = doc.querySelector('marker[id$="openChevron"] path');
    expect(openChevronPath?.getAttribute('fill')).toBeNull();
    expect(openChevronPath?.getAttribute('stroke')).toBe('var(--text-primary)');
    expect(doc.querySelector('marker[id$="dotMarker"] circle')?.getAttribute('fill')).toBe(
      'var(--text-primary)',
    );
    const chromArrowFill =
      doc.querySelector('marker[id$="chromaticArrow"] path')?.getAttribute('fill') ?? '';
    expect(chromArrowFill).toMatch(/^#[0-9a-f]{6}$/i);
    expect(chromArrowFill).not.toBe('#1e3a8a');
    expect(doc.querySelector('marker[id$="groupArrow"]')?.getAttribute('fill')).toBe(
      'var(--text-primary)',
    );
    expect(doc.querySelector('marker[id$="groupArrow"] polygon')?.getAttribute('fill')).toBeNull();

    // Pastel & neutral light cards darken while translucent glass card stays intact
    const rects = Array.from(doc.querySelectorAll('rect'));
    expect(rects[0]?.getAttribute('fill')).toMatch(/^#[0-9a-f]{6}$/i);
    expect(rects[0]?.getAttribute('fill')).not.toBe('#dcfce7');
    expect(rects[0]?.getAttribute('stroke')).toMatch(/^#[0-9a-f]{6}$/i);
    expect(rects[0]?.getAttribute('stroke')).not.toBe('#065f46');
    expect(rects[1]?.getAttribute('fill')).toMatch(/^#[0-9a-f]{6}$/i);
    expect(rects[1]?.getAttribute('fill')).not.toBe('#fef3c7');
    expect(rects[2]?.getAttribute('style')).toContain('fill:var(--bg-subtle)');
    expect(rects[2]?.getAttribute('style')).not.toContain('#991b1b');
    expect(rects[3]?.getAttribute('fill')).toBe('var(--bg-subtle)');
    expect(rects[4]?.getAttribute('fill')).toMatch(/^#[0-9a-f]{6}$/i);
    expect(rects[5]?.getAttribute('fill')).toBe('rgba(255, 255, 255, 0.15)');

    // Text formats: space rgb/hsl, named colors, 4/8-digit hex, alpha < 0.05, transparent, tspan, inline group
    const texts = Array.from(doc.querySelectorAll('text'));
    const byPrefix = (label: string) =>
      texts.find((t) => (t.textContent ?? '').startsWith(label));

    expect(byPrefix('HslSpace')?.getAttribute('fill')).toBe('var(--text-primary)');
    expect(byPrefix('RgbSpace')?.getAttribute('fill')).toBe('var(--text-primary)');
    expect(byPrefix('Navy')?.getAttribute('fill')).toMatch(/^#[0-9a-f]{6}$/i);
    expect(byPrefix('DarkSlate')?.getAttribute('fill')).toBe('var(--text-primary)');
    expect(byPrefix('DimGray')?.getAttribute('fill')).toBe('var(--text-secondary)');
    expect(byPrefix('Invisible')?.getAttribute('fill')).toBe('rgba(0, 0, 0, 0.02)');
    expect(byPrefix('Emerald')?.getAttribute('fill')).toMatch(/^#[0-9a-f]{6}$/i);
    expect(byPrefix('Emerald')?.getAttribute('fill')).not.toBe('#065f46');
    const tspans = Array.from(doc.querySelectorAll('tspan'));
    expect(tspans[0]?.getAttribute('fill')).toMatch(/^#[0-9a-f]{6}$/i);
    expect(tspans[0]?.getAttribute('fill')).not.toBe('#92400e');
    expect(tspans[1]?.getAttribute('fill')).toBe('var(--text-primary)');
    expect(byPrefix('Crimson')?.getAttribute('fill')).toMatch(/^#[0-9a-f]{6}$/i);
    expect(byPrefix('Crimson')?.getAttribute('fill')).not.toBe('#991b1b');
    expect(byPrefix('TurnHue')?.getAttribute('fill')).toMatch(/^#[0-9a-f]{6}$/i);
    expect(byPrefix('Hex8')?.getAttribute('fill')).toBe('var(--text-primary)');
    expect(byPrefix('Ghost')?.getAttribute('fill')).toBe('transparent');
    expect(doc.querySelector('g')?.getAttribute('style')).toContain('fill:var(--text-primary)');
    expect(byPrefix('InlineGroupText')?.getAttribute('fill')).toBeNull();
    expect(byPrefix('Hollow')?.getAttribute('fill')).toBe('none');
    expect(byPrefix('Hollow')?.getAttribute('stroke')).toBe('var(--text-primary)');

    // Light mode leaves non-black inks & pastels untouched while still binding unthemed marker dot
    const lightRes = sanitizeSvg(richSvg, 'lt_rich', 'light');
    expect(lightRes.ok).toBe(true);
    if (!lightRes.ok) return;
    const ltDoc = new DOMParser().parseFromString(lightRes.svgHtml, 'image/svg+xml');
    expect(ltDoc.querySelector('marker[id$="dotMarker"] circle')?.getAttribute('fill')).toBe(
      'var(--text-primary)',
    );
    expect(ltDoc.querySelectorAll('rect')[0]?.getAttribute('fill')).toBe('#dcfce7');
    expect(ltDoc.querySelectorAll('rect')[3]?.getAttribute('fill')).toBe('whitesmoke');
    expect(
      Array.from(ltDoc.querySelectorAll('text'))
        .find((t) => t.textContent === 'Navy')
        ?.getAttribute('fill'),
    ).toBe('navy');

    // Adversarial long malformed color strings & Object.prototype keys stay safe and linear-time (< 20ms)
    const hugeColor = `rgb(${'1 '.repeat(10_000)})`;
    const adversarialSvg = `<svg viewBox="0 0 100 100"><text x="10" y="30" fill="${hugeColor}">Fast</text><text x="10" y="60" fill="constructor" stroke="toString">Proto</text></svg>`;
    const start = performance.now();
    const advRes = sanitizeSvg(adversarialSvg, 'adv_color', 'dark');
    const elapsed = performance.now() - start;
    expect(advRes.ok).toBe(true);
    expect(elapsed).toBeLessThan(20);
  });

  it('handles CSS ! important whitespace, inline style cascade precedence, and SVG structural DoS caps', () => {
    const cascadeSvg = `
      <svg viewBox="0 0 400 240">
        <defs>
          <marker id="inhMarker" markerWidth="10" markerHeight="10" refX="8" refY="5" orient="auto">
            <polygon points="0 0, 10 5, 0 10" style="fill: inherit ! important" />
          </marker>
        </defs>
        <rect x="0" y="0" width="100%" height="100%" fill="none" style="fill: #ffffff ! important; stroke: none !\timportant" stroke="#000" />
        <text x="20" y="40" style="fill: #000 ! important">ImpBlack</text>
        <text x="20" y="80" style="fill: #0f172a !\timportant">ImpSlate</text>
        <text x="20" y="120" style="fill: inherit ! important">ImpInherit</text>
      </svg>
    `;

    const darkRes = sanitizeSvg(cascadeSvg, 'cas_dk', 'dark');
    expect(darkRes.ok).toBe(true);
    if (!darkRes.ok) return;
    const dkDoc = new DOMParser().parseFromString(darkRes.svgHtml, 'image/svg+xml');
    // Full-bleed white rect removed even with fill="none", stroke="#000", and "! important" whitespace
    expect(dkDoc.querySelectorAll('rect')).toHaveLength(0);
    const dkTexts = Array.from(dkDoc.querySelectorAll('text'));
    expect(dkTexts[0]?.getAttribute('style')).toBe('fill:var(--text-primary) !important');
    expect(dkTexts[1]?.getAttribute('style')).toBe('fill:var(--text-primary) !important');
    expect(dkTexts[2]?.getAttribute('style')).toBe('fill:var(--text-primary) !important');
    expect(dkDoc.querySelector('marker polygon')?.getAttribute('style')).toBe(
      'fill:var(--text-primary) !important',
    );

    // Light mode still normalizes "#000 ! important" and strips the white rect while keeping #0f172a
    const lightRes = sanitizeSvg(cascadeSvg, 'cas_lt', 'light');
    expect(lightRes.ok).toBe(true);
    if (lightRes.ok) {
      const ltDoc = new DOMParser().parseFromString(lightRes.svgHtml, 'image/svg+xml');
      expect(ltDoc.querySelectorAll('rect')).toHaveLength(0);
      const ltTexts = Array.from(ltDoc.querySelectorAll('text'));
      expect(ltTexts[0]?.getAttribute('style')).toBe('fill:var(--text-primary) !important');
      expect(ltTexts[1]?.getAttribute('style')).toBe('fill:#0f172a !important');
    }

    // Inline style color overrides fill="#ffffff" so colored full-bleed background is preserved
    const coloredBg = sanitizeSvg(
      '<svg viewBox="0 0 200 100"><rect x="0" y="0" width="200" height="100" fill="#ffffff" style="fill:#2563eb" /></svg>',
      'cas_bg',
      'dark',
    );
    expect(coloredBg.ok).toBe(true);
    if (coloredBg.ok) {
      expect(coloredBg.svgHtml).toContain('fill:#2563eb');
    }

    // Deep nesting, cyclic <use>, exponential <use> Billion Laughs, and oversized payloads fail cleanly
    const deepNested = `<svg viewBox="0 0 10 10">${'<g>'.repeat(120)}<circle cx="5" cy="5" r="2" />${'</g>'.repeat(120)}</svg>`;
    expect(sanitizeSvg(deepNested, 'dos_depth', 'dark').ok).toBe(false);

    const cyclicUse =
      '<svg viewBox="0 0 10 10"><defs><g id="a"><use href="#b" /></g><g id="b"><use href="#a" /></g></defs><use href="#a" /></svg>';
    expect(sanitizeSvg(cyclicUse, 'dos_cycle', 'dark').ok).toBe(false);

    const billionLayers = [
      '<g id="g0"><circle cx="5" cy="5" r="1" /></g>',
      ...Array.from(
        { length: 10 },
        (_, i) => `<g id="g${i + 1}"><use href="#g${i}" /><use href="#g${i}" /></g>`,
      ),
    ].join('');
    const billionUse = `<svg viewBox="0 0 10 10"><defs>${billionLayers}</defs><use href="#g10" /></svg>`;
    expect(sanitizeSvg(billionUse, 'dos_fanout', 'dark').ok).toBe(false);

    const oversized = `<svg viewBox="0 0 10 10"><title>${'a'.repeat(520 * 1024)}</title><circle cx="5" cy="5" r="1" /></svg>`;
    expect(sanitizeSvg(oversized, 'dos_size', 'dark').ok).toBe(false);
  });
});

describe('chartRenderer', () => {
  const allChartSpecs: Record<ChartType, ChartSpec> = {
    bar: {
      chartType: 'bar',
      title: 'Tăng trưởng doanh thu theo quý',
      subtitle: 'Đơn vị: tỷ đồng',
      xLabel: 'Quý',
      yLabel: 'Doanh thu',
      unit: 'tỷ',
      labels: ['Quý 1', 'Quý 2', 'Quý 3', 'Quý 4'],
      series: [
        { name: 'Năm 2025', values: [12, -8, 24, 31] },
        { name: 'Năm 2026', values: [18, 15, 29, 42] },
      ],
    },
    horizontal_bar: {
      chartType: 'horizontal_bar',
      title: 'So sánh thời gian chạy thuật toán',
      xLabel: 'Thời gian (ms)',
      unit: 'ms',
      labels: ['QuickSort', 'MergeSort', 'HeapSort'],
      series: [{ name: 'Thực nghiệm', values: [14, 21, -5] }],
    },
    line: {
      chartType: 'line',
      title: 'Biến động nhiệt độ theo giờ',
      xLabel: 'Giờ',
      yLabel: 'Nhiệt độ',
      unit: '°C',
      labels: ['0h', '6h', '12h', '18h'],
      series: [
        { name: 'Hà Nội', values: [-2, 5, 18, 12] },
        { name: 'Đà Lạt', values: [8, 10, 21, 15] },
      ],
    },
    area: {
      chartType: 'area',
      title: 'Lưu lượng truy cập mạng',
      labels: ['T2', 'T3', 'T4', 'T5', 'T6'],
      series: [{ name: 'Yêu cầu/giây', values: [120, 260, 190, 340, 295] }],
    },
    pie: {
      chartType: 'pie',
      title: 'Cơ cấu chi phí dự án',
      labels: ['Nghiên cứu', 'Hạ tầng', 'Vận hành', 'Khác'],
      series: [{ name: 'Tỷ trọng', values: [40, 25, 20, 15] }],
    },
    donut: {
      chartType: 'donut',
      title: 'Phân bổ ngân sách học tập',
      unit: '%',
      labels: ['Lý thuyết', 'Thực hành', 'Đồ án'],
      series: [{ name: 'Phân bổ', values: [35, 45, 20] }],
    },
    scatter: {
      chartType: 'scatter',
      title: 'Tương quan học tập & điểm số',
      xLabel: 'Số giờ ôn tập',
      yLabel: 'Điểm thi',
      series: [
        {
          name: 'Lớp A',
          points: [
            { x: -2, y: 4.5, label: 'SV1' },
            { x: 3, y: 7.2, label: 'SV2' },
            { x: 8, y: 9.4, label: 'SV3' },
          ],
        },
      ],
    },
    radar: {
      chartType: 'radar',
      title: 'Đánh giá năng lực mô hình',
      labels: ['Độ chính xác', 'Tốc độ', 'Bộ nhớ', 'Ổn định', 'Khả năng mở rộng'],
      series: [
        { name: 'Mô hình A', values: [85, 70, 60, 90, 75] },
        { name: 'Mô hình B', values: [72, 92, 84, 78, 88] },
      ],
    },
  };

  it('renders valid SVG for all 8 chart types with Vietnamese labels, negative values, and scoped IDs', () => {
    const chartTypes: ChartType[] = [
      'bar',
      'horizontal_bar',
      'line',
      'area',
      'pie',
      'donut',
      'scatter',
      'radar',
    ];

    for (const chartType of chartTypes) {
      const spec = allChartSpecs[chartType];
      const res = renderChartSpecToSvg(JSON.stringify(spec), `blk_${chartType}`, 'light');
      expect(res.ok, `Expected chartType=${chartType} to render`).toBe(true);
      if (!res.ok) continue;

      expect(res.chartType).toBe(chartType);
      expect(res.title).toBe(spec.title ?? null);
      expect(res.svgHtml).toContain('<svg');
      expect(res.svgHtml).toContain('viewBox="0 0 680 380"');
      expect(res.svgHtml).toContain('width="100%"');
      expect(res.svgHtml).toContain('width="100%"');
    expect(res.svgHtml).not.toContain('height="auto"');
      expect(res.svgHtml).toContain('role="img"');
      expect(res.svgHtml).toMatch(/<svg[^>]*font-family="/);
      // font-family is inherited from root <svg> rather than repeated on every <text>
      expect(res.svgHtml.match(/font-family=/g)?.length).toBe(1);
      expect(res.svgHtml).not.toContain('NaN');
      expect(res.svgHtml).not.toContain('Infinity');

      // Every rendered chart SVG must parse as well-formed SVG XML and preserve its title
      const parsedDoc = new DOMParser().parseFromString(res.svgHtml, 'image/svg+xml');
      expect(parsedDoc.getElementsByTagName('parsererror').length).toBe(0);
      if (spec.title) {
        expect(parsedDoc.querySelector('title')?.textContent).toBe(spec.title);
      }

      // Standalone export must resolve all CSS variables cleanly
      const exported = buildStandaloneSvgExport(res.svgHtml, 'dark');
      expect(exported).not.toContain('var(--');
    }

    // Single-slice pie/donut and single-point line/area edge cases render without NaN
    const singleSliceDonut = renderChartSpecToSvg(
      JSON.stringify({
        chartType: 'donut',
        labels: ['Hoàn thành'],
        series: [{ name: 'Tiến độ', values: [100] }],
      }),
      'single_donut',
      'light',
    );
    expect(singleSliceDonut.ok).toBe(true);
    if (singleSliceDonut.ok) {
      expect(singleSliceDonut.svgHtml).not.toContain('NaN');
    }

    const singlePointArea = renderChartSpecToSvg(
      JSON.stringify({
        chartType: 'area',
        labels: ['T1'],
        series: [{ name: 'Mẫu', values: [42] }],
      }),
      'single_area',
      'light',
    );
    expect(singlePointArea.ok).toBe(true);
    if (singlePointArea.ok) {
      expect(singlePointArea.svgHtml).not.toContain('NaN');
    }

    // Fenced JSON and scoped gradient IDs across two area charts
    const fencedArea = '```chart\n' + JSON.stringify(allChartSpecs.area) + '\n```';
    const area1 = renderChartSpecToSvg(fencedArea, 'chart_a', 'dark');
    const area2 = renderChartSpecToSvg(fencedArea, 'chart_b', 'dark');
    expect(area1.ok).toBe(true);
    expect(area2.ok).toBe(true);
    if (area1.ok && area2.ok) {
      expect(area1.svgHtml).toContain('chart_a');
      expect(area2.svgHtml).toContain('chart_b');
      expect(area1.svgHtml).not.toContain('chart_b');
    }
  });

  it('returns { ok: false } cleanly on malformed JSON, empty series, or unsupported chartType', () => {
    expect(renderChartSpecToSvg('{bad json', 'err_1').ok).toBe(false);
    expect(
      renderChartSpecToSvg(JSON.stringify({ chartType: 'bar', series: [] }), 'err_2').ok,
    ).toBe(false);
    expect(
      renderChartSpecToSvg(
        JSON.stringify({ chartType: 'treemap', series: [{ name: 'A', values: [1, 2] }] }),
        'err_3',
      ).ok,
    ).toBe(false);
    expect(
      renderChartSpecToSvg(
        JSON.stringify({ chartType: 'pie', labels: ['A'], series: [{ name: 'S', values: [0, -5] }] }),
        'err_4',
      ).ok,
    ).toBe(false);
    // Rejects non-null non-numeric values rather than silently shifting indices
    expect(
      renderChartSpecToSvg(
        JSON.stringify({
          chartType: 'bar',
          labels: ['Q1', 'Q2', 'Q3'],
          series: [{ name: 'S', values: [10, 'bad', 30] }],
        }),
        'err_5',
      ).ok,
    ).toBe(false);
  });

  it('preserves positional null gaps, formats small decimals distinctly, and keeps horizontal bar labels within plot bounds', () => {
    // Positional null gap in bar chart keeps third bar aligned with Q3 (not shifted to Q2)
    const barGap = renderChartSpecToSvg(
      JSON.stringify({
        chartType: 'bar',
        labels: ['Q1', 'Q2', 'Q3'],
        series: [{ name: 'Rev', values: [10, null, 30] }],
      }),
      'gap_bar',
      'light',
    );
    expect(barGap.ok).toBe(true);
    if (barGap.ok) {
      const doc = new DOMParser().parseFromString(barGap.svgHtml, 'image/svg+xml');
      const rects = Array.from(doc.querySelectorAll('g rect'));
      expect(rects.length).toBe(2);
      const xFirst = Number(rects[0]?.getAttribute('x'));
      const xSecond = Number(rects[1]?.getAttribute('x'));
      // Gap spans more than one full category slot width (> 250px across a ~598px plot)
      expect(xSecond - xFirst).toBeGreaterThan(250);
    }

    // Positional null gap in area/line breaks polyline & area paths cleanly without bridging
    const areaGap = renderChartSpecToSvg(
      JSON.stringify({
        chartType: 'area',
        labels: ['T1', 'T2', 'T3', 'T4', 'T5'],
        series: [{ name: 'Loss', values: [10, 20, null, 30, 40] }],
      }),
      'gap_area',
      'light',
    );
    expect(areaGap.ok).toBe(true);
    if (areaGap.ok) {
      const doc = new DOMParser().parseFromString(areaGap.svgHtml, 'image/svg+xml');
      expect(doc.querySelectorAll('polyline').length).toBe(2);
      expect(doc.querySelectorAll('g path').length).toBe(2);
      expect(doc.querySelectorAll('circle').length).toBe(4);
    }

    // Small positive decimals (< 0.005) format with distinct tick labels instead of collapsing to "0"
    const lrChart = renderChartSpecToSvg(
      JSON.stringify({
        chartType: 'line',
        title: 'Learning Rate Schedule',
        labels: ['E1', 'E2', 'E3', 'E4'],
        series: [{ name: 'LR', values: [0.001, 0.002, 0.003, 0.004] }],
      }),
      'lr_1',
      'light',
    );
    expect(lrChart.ok).toBe(true);
    if (lrChart.ok) {
      expect(lrChart.svgHtml).toContain('>0.001<');
      expect(lrChart.svgHtml).toContain('>0.002<');
      expect(lrChart.svgHtml).toContain('>0.003<');
      expect(lrChart.svgHtml).toContain('>0.004<');
    }

    // Horizontal bar negative & positive value labels stay strictly within [left, 680]
    const hbar = renderChartSpecToSvg(
      JSON.stringify({
        chartType: 'horizontal_bar',
        yLabel: 'Thuật toán',
        xLabel: 'Độ lệch',
        unit: 'ms',
        labels: ['Algo A', 'Algo B', 'Algo C', 'Algo D'],
        series: [{ name: 'Delta', values: [-50, -5, 10, 200] }],
      }),
      'hbar_bounds',
      'light',
    );
    expect(hbar.ok).toBe(true);
    if (hbar.ok) {
      expect(hbar.svgHtml).toContain('Thuật toán');
      const doc = new DOMParser().parseFromString(hbar.svgHtml, 'image/svg+xml');
      const clipRect = doc.querySelector('clipPath rect');
      const plotLeft = Number(clipRect?.getAttribute('x'));
      const valueLabels = Array.from(doc.querySelectorAll('text[data-bar-value="true"]'));
      expect(valueLabels.length).toBe(4);
      for (const lbl of valueLabels) {
        const x = Number(lbl.getAttribute('x'));
        const anchor = lbl.getAttribute('text-anchor');
        const textLen = (lbl.textContent ?? '').length;
        const approxW = textLen * 6.4;
        expect(x).toBeGreaterThanOrEqual(plotLeft);
        expect(x).toBeLessThanOrEqual(680);
        if (anchor === 'end') {
          expect(x - approxW).toBeGreaterThanOrEqual(plotLeft);
        } else {
          expect(x + approxW).toBeLessThanOrEqual(680);
        }
      }
    }
  });

  it('extracts visual titles for both svg and chart sources cleanly and strips nested tags', () => {
    expect(extractVisualTitle('svg', '<svg><title>  TCP Handshake  </title><rect/></svg>')).toBe(
      'TCP Handshake',
    );
    expect(
      extractVisualTitle(
        'svg',
        '<svg><title><script>alert(1)</script><style>.x{color:red}</style><span>Net</span> &amp; Flow</title></svg>',
      ),
    ).toBe('Net & Flow');
    expect(extractVisualTitle('svg', '<svg><title>A &lt; B &amp; C</title></svg>')).toBe(
      'A < B & C',
    );
    expect(extractVisualTitle('svg', '<svg><rect/></svg>')).toBeNull();
    expect(
      extractVisualTitle('chart', '```json\n{"chartType":"bar","title":"Q1 Growth","series":[]}\n```'),
    ).toBe('Q1 Growth');
    expect(extractVisualTitle('chart', 'not valid json')).toBeNull();
  });
});

describe('tableParser', () => {
  it('parses alignments and preserves pipes inside inline math, code spans, and escaped pipes', () => {
    const md = [
      '| Metric | Formula | Example |',
      '| :--- | :---: | ---: |',
      '| Distance | $|x - y|$ | `a | b` |',
      '| Norm & Pipe | $\\|v\\|_2$ | left \\| right |',
      '| Pricing | $10 | $20 |',
      '| Widget | $10 | ($|x|$) |',
      '| Bracketed | $10 | [$|x|$] |',
      '|Tight|$10|$x$|',
      '|TightAbs|$10|$|x|$|',
      '| Backslash Code | `path\\` | ok |',
    ].join('\n');

    expect(isMarkdownTable(md)).toBe(true);
    const parsed = parseMarkdownTable(md);
    expect(parsed).not.toBeNull();
    if (!parsed) return;

    expect(parsed.headers).toEqual(['Metric', 'Formula', 'Example']);
    expect(parsed.alignments).toEqual(['left', 'center', 'right']);
    expect(parsed.rows).toEqual([
      ['Distance', '$|x - y|$', '`a | b`'],
      ['Norm & Pipe', '$\\|v\\|_2$', 'left | right'],
      ['Pricing', '$10', '$20'],
      ['Widget', '$10', '($|x|$)'],
      ['Bracketed', '$10', '[$|x|$]'],
      ['Tight', '$10', '$x$'],
      ['TightAbs', '$10', '$|x|$'],
      ['Backslash Code', '`path\\`', 'ok'],
    ]);

    // Round-trip via tableToMarkdown preserves structure and escaped pipes
    const rebuilt = tableToMarkdown(parsed);
    const reparsed = parseMarkdownTable(rebuilt);
    expect(reparsed).toEqual(parsed);
  });

  it('normalizes jagged rows, handles 2-column borderless pipe tables, and formats RFC-4180 CSV', () => {
    const jagged = [
      '| Col A | Col B | Col C |',
      '| --- | --- | --- |',
      '| only one |',
      '| one | two | three | four |',
    ].join('\n');

    const parsedJagged = parseMarkdownTable(jagged);
    expect(parsedJagged).not.toBeNull();
    expect(parsedJagged?.rows).toEqual([
      ['only one', '', ''],
      ['one', 'two', 'three'],
    ]);

    const borderless = [
      'Term | Meaning',
      '--- | ---:',
      'O(1) | Constant',
      'O(n) | Linear',
    ].join('\n');

    expect(isMarkdownTable(borderless)).toBe(true);
    expect(parseMarkdownTable(borderless)).toEqual({
      headers: ['Term', 'Meaning'],
      alignments: ['left', 'right'],
      rows: [
        ['O(1)', 'Constant'],
        ['O(n)', 'Linear'],
      ],
    });

    const csv = tableToCsv({
      headers: ['Name', 'Notes'],
      alignments: ['left', 'left'],
      rows: [
        ['Alice, Jr.', 'Said "hi"'],
        ['Bob', 'Line 1\nLine 2'],
      ],
    });
    expect(csv).toBe('Name,Notes\n"Alice, Jr.","Said ""hi"""\nBob,"Line 1\nLine 2"');
  });

  it('rejects plain prose containing pipes and stays linear (< 20ms) on 20,000-char adversarial pipe input', () => {
    expect(isMarkdownTable('Use `a | b` or $|x|$ in plain prose.')).toBe(false);
    expect(isMarkdownTable('| Only Header | No Body |\n| --- | --- |')).toBe(false);
    expect(parseMarkdownTable('A | B\nnot a delimiter\n1 | 2')).toBeNull();

    const adversarialSingleLine = '|'.repeat(20_000);
    const adversarialBackticks = '`|'.repeat(10_000);
    const adversarialMath = '$|'.repeat(10_000);
    const adversarialTable = [
      'A | B',
      '--- | ---',
      `${'x'.repeat(9_990)} | ${'$|'.repeat(5_000)}`,
    ].join('\n');

    expect(isMarkdownTable(adversarialSingleLine)).toBe(false);
    expect(isMarkdownTable(adversarialBackticks)).toBe(false);
    expect(isMarkdownTable(adversarialMath)).toBe(false);
    expect(parseMarkdownTable(adversarialTable)).not.toBeNull();

    // Measure warmed parsing separately from assertions and ignore a single scheduler spike.
    const durations = Array.from({ length: 3 }, () => {
      const start = performance.now();
      isMarkdownTable(adversarialSingleLine);
      isMarkdownTable(adversarialBackticks);
      isMarkdownTable(adversarialMath);
      parseMarkdownTable(adversarialTable);
      return performance.now() - start;
    }).sort((a, b) => a - b);
    expect(durations[1]).toBeLessThan(20);
  });
});
