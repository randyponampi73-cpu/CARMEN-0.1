import { AlertTriangle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { FreeSandboxStatusInfo } from '../types';

export const HOST_SANDBOX_WARNING_TEXT =
  'PERINGATAN: Mode sandbox bebas (host) aktif. Agen AI punya akses PENUH ke sistem file dan proses di server ini, setara dengan akun yang menjalankan CARMEN. JANGAN gunakan untuk lebih dari satu pengguna.';

interface HostSandboxBannerProps {
  freeSandbox?: FreeSandboxStatusInfo | null;
}

export function HostSandboxBanner({ freeSandbox }: HostSandboxBannerProps) {
  const [fetched, setFetched] = useState<FreeSandboxStatusInfo | null>(null);

  useEffect(() => {
    if (freeSandbox !== undefined) return;
    let cancelled = false;
    api
      .getSandboxStatus()
      .then((res) => {
        if (!cancelled && res.freeSandbox) {
          setFetched(res.freeSandbox);
        }
      })
      .catch(() => {
        // Non-blocking status check
      });
    return () => {
      cancelled = true;
    };
  }, [freeSandbox]);

  const effective = freeSandbox !== undefined ? freeSandbox : fetched;
  if (!effective?.active || effective.mode !== 'host') {
    return null;
  }

  return (
    <div
      role="alert"
      data-testid="host-sandbox-warning-banner"
      className="flex items-start gap-2.5 rounded-[var(--radius-md)] border border-[var(--danger)] bg-[var(--danger-soft)] px-4 py-3 text-[13px] font-medium text-[var(--danger-text)] shadow-[var(--shadow-xs)]"
    >
      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[var(--danger)]" strokeWidth={2} />
      <span className="leading-snug">{HOST_SANDBOX_WARNING_TEXT}</span>
    </div>
  );
}
