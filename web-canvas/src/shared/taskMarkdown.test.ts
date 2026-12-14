import { describe, expect, it } from 'vitest';
import { parseTaskLine, toggleTaskLine } from './taskMarkdown';

describe('task Markdown helpers', () => {
  it('toggles only the indexed task line and keeps replacement characters literal', () => {
    const markdown = '- [ ] $first$\r\n- [ ] $second$';
    expect(toggleTaskLine(markdown, 'paragraph', 1)).toBe('- [ ] $first$\r\n- [x] $second$');
    expect(toggleTaskLine(markdown, 'paragraph', 2)).toBeNull();
  });

  it('accepts bare bullet task lines while ignoring code and math blocks', () => {
    expect(parseTaskLine('[x] Done', 'bullet')?.done).toBe(true);
    expect(parseTaskLine('- [ ] Task', 'code')).toBeNull();
    expect(parseTaskLine('- [ ] Task', 'math')).toBeNull();
  });

  it('keeps task markers and text escaped when editing Markdown saved by the editor', () => {
    const markdown = '- &#91; &#93; use &#36;5';
    expect(parseTaskLine(markdown, 'paragraph')?.text).toBe('use $5');
    expect(toggleTaskLine(markdown, 'paragraph', 0)).toBe('- &#91;x&#93; use &#36;5');
  });
});
