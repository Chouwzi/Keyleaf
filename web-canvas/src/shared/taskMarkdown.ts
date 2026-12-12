import { TASK_BLOCK_TYPES, type NoteBlock } from '../bridge-client/types';
import { decodeMarkdownText } from './markdownText';

export type ParsedTaskLine = Readonly<{ line: string; lineIndex: number; done: boolean; text: string }>;
const lineBreak = /(\r?\n|\u2028|\u2029)/;

const checkbox = /(?:\[([ xX])\]|&#91;([ xX])&#93;)/;
const taskContent = checkbox.source + '[ \t]+(\\S.*)$';
const prefixedTaskPattern = new RegExp('^[ \t]*[-*][ \t]+' + taskContent);
const bareTaskPattern = new RegExp('^[ \t]*' + taskContent);

export function parseTaskLine(line: string, blockType: NoteBlock['type']): Omit<ParsedTaskLine, 'lineIndex'> | null {
  if (!TASK_BLOCK_TYPES.has(blockType)) return null;
  const match = prefixedTaskPattern.exec(line) ?? (blockType === 'bullet' ? bareTaskPattern.exec(line) : null);
  if (!match) return null;
  return {
    line,
    done: (match[1] ?? match[2])?.toLowerCase() === 'x',
    text: decodeMarkdownText(match[3]!),
  };
}

export function collectTaskLines(contentMd: string, blockType: NoteBlock['type']): ParsedTaskLine[] {
  return contentMd.split(lineBreak).flatMap((line, index) => {
    if (index % 2 !== 0) return [];
    const task = parseTaskLine(line, blockType);
    return task ? [{ ...task, lineIndex: index / 2 }] : [];
  });
}

export function hasTaskLine(contentMd: string, blockType: NoteBlock['type']): boolean {
  return contentMd.split(lineBreak).some((line, index) =>
    index % 2 === 0 && parseTaskLine(line, blockType) !== null,
  );
}

export function toggleTaskLine(
  contentMd: string,
  blockType: NoteBlock['type'],
  lineIndex: number,
): string | null {
  const parts = contentMd.split(lineBreak);
  const index = lineIndex * 2;
  const line = parts[index];
  const task = line === undefined ? null : parseTaskLine(line, blockType);
  if (!task) return null;
  parts[index] = task.line.replace(checkbox, (marker) =>
    marker.replace(/[ xX]/, task.done ? ' ' : 'x'),
  );
  return parts.join('');
}
