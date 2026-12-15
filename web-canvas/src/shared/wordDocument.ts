export const WORD_DOCUMENT_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const xmlHeader = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

export interface WordListItem {
  text: string;
  level: number;
  ordered?: boolean;
  start?: number;
  listKey?: string;
}

export type WordSection =
  | { kind: 'heading'; level: 1 | 2 | 3; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; ordered: boolean; start?: number; items: readonly WordListItem[] }
  | { kind: 'table'; rows: readonly (readonly string[])[] };

function escapeXml(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function paragraph(text: string, properties = '', bold = false): string {
  const content = text.split(/\r\n|\r|\n/).map((part) => `<w:t xml:space="preserve">${escapeXml(part)}</w:t>`).join('<w:br/>');
  return `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ''}<w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}${content}</w:r></w:p>`;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});

function storePackage(files: Readonly<Record<string, string>>): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const contents = Object.entries(files).map(([name, value]) => ({ name: encoder.encode(name), data: encoder.encode(value) }));
  const dataSize = contents.reduce((total, file) => total + 30 + file.name.length + file.data.length, 0);
  const directorySize = contents.reduce((total, file) => total + 46 + file.name.length, 0);
  const archive = new Uint8Array(dataSize + directorySize + 22);
  const view = new DataView(archive.buffer);
  const u16 = (offset: number, value: number) => view.setUint16(offset, value, true);
  const u32 = (offset: number, value: number) => view.setUint32(offset, value, true);
  let local = 0;
  let central = dataSize;

  for (const { name, data } of contents) {
    let crc = 0xffffffff;
    for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]!;
    crc ^= 0xffffffff;

    u32(local, 0x04034b50);
    u16(local + 4, 20);
    u16(local + 12, 33); // DOS date 1980-01-01.
    u32(local + 14, crc);
    u32(local + 18, data.length);
    u32(local + 22, data.length);
    u16(local + 26, name.length);
    archive.set(name, local + 30);
    archive.set(data, local + 30 + name.length);

    u32(central, 0x02014b50);
    u16(central + 4, 20);
    u16(central + 6, 20);
    u16(central + 14, 33);
    u32(central + 16, crc);
    u32(central + 20, data.length);
    u32(central + 24, data.length);
    u16(central + 28, name.length);
    u32(central + 42, local);
    archive.set(name, central + 46);

    local += 30 + name.length + data.length;
    central += 46 + name.length;
  }

  u32(central, 0x06054b50);
  u16(central + 8, contents.length);
  u16(central + 10, contents.length);
  u32(central + 12, directorySize);
  u32(central + 16, dataSize);
  return archive;
}

function clampWordInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function allocateWordNum(
  numberInstances: string[],
  ordered: boolean,
  ilvl: number,
  start?: number,
): number {
  const num = numberInstances.length + 1;
  const safeIlvl = clampWordInt(ilvl, 0, 8, 0);
  const safeStart = ordered ? clampWordInt(start, 1, 1_000_000, 1) : 1;
  const override =
    safeStart > 1
      ? `<w:lvlOverride w:ilvl="${safeIlvl}"><w:startOverride w:val="${safeStart}"/></w:lvlOverride>`
      : '';
  numberInstances.push(
    `<w:num w:numId="${num}"><w:abstractNumId w:val="${ordered ? 1 : 0}"/>${override}</w:num>`,
  );
  return num;
}

function renderWordListSection(
  section: Extract<WordSection, { kind: 'list' }>,
  numberInstances: string[],
): string {
  const numIdsByKey = new Map<string, number>();
  const hasDefaultItem = section.items.some(
    (item) => item.listKey === undefined && (item.ordered ?? section.ordered) === section.ordered,
  );
  const defaultNum =
    section.items.length === 0 || hasDefaultItem
      ? allocateWordNum(numberInstances, section.ordered, 0, section.start)
      : null;

  const resolveNumId = (item: WordListItem, depth: number): number => {
    const itemOrdered = item.ordered ?? section.ordered;
    if (item.listKey === undefined && itemOrdered === section.ordered && defaultNum !== null) {
      return defaultNum;
    }
    const key = item.listKey ?? `auto:${itemOrdered ? 'ol' : 'ul'}`;
    const existing = numIdsByKey.get(key);
    if (existing !== undefined) return existing;
    const itemStart = item.start ?? (depth === 0 ? section.start : undefined);
    const allocated = allocateWordNum(numberInstances, itemOrdered, depth, itemStart);
    numIdsByKey.set(key, allocated);
    return allocated;
  };

  return section.items
    .map((item) => {
      const depth = clampWordInt(item.level, 0, 8, 0);
      const num = resolveNumId(item, depth);
      return paragraph(item.text, `<w:numPr><w:ilvl w:val="${depth}"/><w:numId w:val="${num}"/></w:numPr>`);
    })
    .join('');
}

export function buildWordDocument(sections: readonly WordSection[]): Uint8Array<ArrayBuffer> {
  const numberInstances: string[] = [];
  const body = sections.map((section) => {
    switch (section.kind) {
      case 'heading': return paragraph(section.text, `<w:pStyle w:val="Heading${section.level}"/>`);
      case 'paragraph': return paragraph(section.text);
      case 'list': return renderWordListSection(section, numberInstances);
      case 'table': {
        const columns = section.rows[0]?.length ?? 0;
        if (columns === 0) return '';
        const grid = '<w:gridCol/>'.repeat(columns);
        const rows = section.rows.map((row, index) => {
          const header = index === 0;
          const cells = Array.from({ length: columns }, (_, column) => `<w:tc>${paragraph(row[column] ?? '', '', header)}</w:tc>`);
          return `<w:tr>${header ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${cells.join('')}</w:tr>`;
        }).join('');
        const borders = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((edge) => `<w:${edge} w:val="single" w:sz="4" w:color="CCD4DE"/>`).join('');
        return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>${borders}</w:tblBorders></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${rows}</w:tbl>`;
      }
    }
  }).join('');

  const styles = [32, 26, 22].map((size, level) => `<w:style w:type="paragraph" w:styleId="Heading${level + 1}"><w:name w:val="heading ${level + 1}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="160" w:after="80"/><w:outlineLvl w:val="${level}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`).join('');
  const numbering = [false, true].map((ordered, index) => {
    const levels = Array.from({ length: 9 }, (_, level) => `<w:lvl w:ilvl="${level}"><w:start w:val="1"/><w:numFmt w:val="${ordered ? 'decimal' : 'bullet'}"/><w:lvlText w:val="${ordered ? `%${level + 1}.` : '•'}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 + 360 * level}" w:hanging="360"/></w:pPr></w:lvl>`).join('');
    return `<w:abstractNum w:abstractNumId="${index}"><w:multiLevelType w:val="multilevel"/>${levels}</w:abstractNum>`;
  }).join('');

  return storePackage({
    '[Content_Types].xml': `${xmlHeader}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="${WORD_DOCUMENT_MIME.replace('.document', '.document.main+xml')}"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>`,
    '_rels/.rels': `${xmlHeader}<Relationships xmlns="${PACKAGE_REL_NS}"><Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/document.xml': `${xmlHeader}<w:document xmlns:w="${WORD_NS}"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`,
    'word/_rels/document.xml.rels': `${xmlHeader}<Relationships xmlns="${PACKAGE_REL_NS}"><Relationship Id="rId1" Type="${REL_NS}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${REL_NS}/numbering" Target="numbering.xml"/></Relationships>`,
    'word/styles.xml': `${xmlHeader}<w:styles xmlns:w="${WORD_NS}"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>${styles}</w:styles>`,
    'word/numbering.xml': `${xmlHeader}<w:numbering xmlns:w="${WORD_NS}">${numbering}${numberInstances.join('')}</w:numbering>`,
  });
}
