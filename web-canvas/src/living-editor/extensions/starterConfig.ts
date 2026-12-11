import StarterKit from '@tiptap/starter-kit';
import { toSafeHttpHref } from '../../shared/markdownText';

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
      isAllowedUri: (href, { defaultValidate }) => toSafeHttpHref(href) !== null && defaultValidate(href),
      HTMLAttributes: {
        rel: 'noopener noreferrer nofollow',
        class: 'vn-link',
      },
    },
    underline: {},
  });
}
