import { createContext, useContext } from 'react';

export interface EditorPlaybackState {
  isPlaying: boolean;
  activeBlockIds: ReadonlySet<string>;
  activatedBookmarkId: string | null;
}

const DEFAULT_PLAYBACK_STATE: EditorPlaybackState = {
  isPlaying: false,
  activeBlockIds: new Set<string>(),
  activatedBookmarkId: null,
};

export const EditorPlaybackContext = createContext<EditorPlaybackState>(DEFAULT_PLAYBACK_STATE);

export function useEditorPlayback(): EditorPlaybackState {
  return useContext(EditorPlaybackContext);
}
