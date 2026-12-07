import { WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Locale } from '../../types';

export function OfflineBanner({ locale }: { locale: Locale }) {
  const [offline, setOffline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine === false : false
  );

  useEffect(() => {
    function handleOffline() {
      setOffline(true);
    }
    function handleOnline() {
      setOffline(false);
    }
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, []);

  if (!offline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="w-full border-b border-[var(--warning)]/40 bg-[var(--warning-soft)] text-[var(--warning-text)] px-3 sm:px-6 py-2 text-[12px] font-medium flex items-center justify-center gap-2 shrink-0"
    >
      <WifiOff className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
      <span>
        {locale === 'id'
          ? 'Koneksi internet terputus. Perubahan belum tersimpan ke server hingga koneksi pulih.'
          : 'You appear to be offline. Changes will not sync with the server until your connection returns.'}
      </span>
    </div>
  );
}
