import { Sparkles } from 'lucide-react';
import { navigate } from '@/lib/router';
import { t } from '@/i18n';

/**
 * Says why nothing can answer chat right now and links to where that changes.
 * `notSetUp`: "Set up notes later" was chosen in setup (useLocalAiNotSetUp).
 */
export function ProviderRequiredBanner({ notSetUp = false, id }: { notSetUp?: boolean; id?: string }) {
  return (
    <div
      id={id}
      role="note"
      data-testid="chat-provider-required"
      className="mb-4 flex items-start gap-3 rounded-md border px-3 py-2.5 text-[13px]"
      style={{
        borderColor: 'var(--border-subtle)',
        background: 'var(--surface-sunken)',
        color: 'var(--fg-2)',
      }}
    >
      <Sparkles className="mt-0.5 size-[14px] flex-shrink-0" style={{ color: 'var(--fg-2)' }} />
      <div className="flex-1">
        {notSetUp ? t('chat.notSetUp.beforeLink') : t('chat.home.providerNotReady.beforeLink')}{' '}
        <button
          type="button"
          className="underline transition-colors hover:text-[color:var(--fg-1)]"
          onClick={() => navigate('/settings?tab=ai')}
          style={{ color: 'var(--fg-1)' }}
        >
          {t('chat.home.providerNotReady.link')}
        </button>
        .
      </div>
    </div>
  );
}
