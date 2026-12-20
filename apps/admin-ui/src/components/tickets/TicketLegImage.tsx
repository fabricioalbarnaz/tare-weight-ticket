import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Ticket } from '../../api/types';

/**
 * Shows the license-plate photo saved for this ticket's entry or exit leg
 * (one of the three camera images, see
 * apps/core-service/src/camera/image-storage.ts), if any. A ticket created
 * before this feature, created manually, or resolved via an internal
 * truck's tare (no real camera event for that leg) simply has none — the
 * card renders nothing in that case, found out only once the <img> itself
 * fails to load (the backend has no separate "does this exist" field to
 * check first).
 */
export function TicketLegImage({ ticket, leg }: { ticket: Ticket; leg: 'entry' | 'exit' }) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);

  if (failed) return null;

  return (
    <div className="rounded-md border border-slate-200 bg-white p-4">
      <h3 className="mb-2 text-sm font-semibold text-slate-900">{t('ticketDetail.licensePlatePhoto')}</h3>
      <img
        src={`/api/admin/tickets/${ticket.id}/images/${leg}`}
        alt={t('ticketDetail.licensePlatePhoto')}
        className="max-h-48 w-full rounded-md object-contain"
        onError={() => setFailed(true)}
      />
    </div>
  );
}
