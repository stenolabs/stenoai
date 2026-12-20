import * as React from 'react';
import { Loader2 } from 'lucide-react';
import { DownloadProgressBar } from '@/components/DownloadProgressBar';
import { t } from '@/i18n';
import { ipc, type LiveAsrModelProgressEvent } from '@/lib/ipc';
import { liveAsrModelProgressLabel, speakerModelsProgressPercent } from '@/lib/parakeetProgress';

/**
 * Progress of the live-transcription model download. Mount it only while a
 * download runs: each mount starts empty, so a finished run's last event never
 * shows, and until the first event arrives (or for a backend whose model needs
 * no sidecar download) it is a plain spinner.
 */
export function LiveAsrModelProgress({ className }: { className?: string }) {
  const [progress, setProgress] = React.useState<LiveAsrModelProgressEvent | null>(null);
  React.useEffect(() => ipc().on.liveAsrModelProgress(setProgress), []);
  if (!progress) {
    return <Loader2 className="size-4 animate-spin" style={{ color: 'var(--fg-2)' }} aria-hidden />;
  }
  return (
    <DownloadProgressBar
      className={className}
      data-testid="live-asr-model-progress"
      label={liveAsrModelProgressLabel(progress)}
      percent={speakerModelsProgressPercent(progress)}
      aria-label={t('downloads.liveAsr.ariaLabel')}
    />
  );
}
