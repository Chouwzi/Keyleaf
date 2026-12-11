import { useState } from 'react';
import { CustomButton } from '../ui-primitives';

interface AndroidAudioNotesProps {
  configured: boolean;
  onConfigure: () => void;
  onGenerate: () => Promise<boolean>;
}

export function AndroidAudioNotes({ configured, onConfigure, onGenerate }: AndroidAudioNotesProps) {
  const [generating, setGenerating] = useState(false);

  const generate = async () => {
    setGenerating(true);
    try {
      await onGenerate();
    } finally {
      setGenerating(false);
    }
  };

  return (
    <section
      aria-label="Recording notes"
      className="mx-3 mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-hairline)] px-3 py-2"
    >
      <p className="flex-1 text-sm text-[var(--text-secondary)]" role="status">
        {generating
          ? 'Creating notes from the recording?'
          : configured
            ? 'Recording saved. Generate notes to review the main points.'
            : 'Recording saved. Connect a note service in Settings to summarize it.'}
      </p>
      <CustomButton
        variant="secondary"
        disabled={generating}
        onClick={configured ? () => void generate() : onConfigure}
      >
        {configured ? 'Generate notes' : 'Set up notes'}
      </CustomButton>
    </section>
  );
}
