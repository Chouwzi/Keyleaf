import StarterKit from '@tiptap/starter-kit';

export function createStarterExtension() {
  return StarterKit.configure({
    heading: {
      levels: [1, 2, 3],
    },
    codeBlock: false,
    blockquote: false,
    trailingNode: false,
    link: {
      openOnClick: false,
      autolink: true,
      HTMLAttributes: {
        rel: 'noopener noreferrer nofollow',
        class: 'vn-link',
      },
    },
    underline: {},
  });
}
