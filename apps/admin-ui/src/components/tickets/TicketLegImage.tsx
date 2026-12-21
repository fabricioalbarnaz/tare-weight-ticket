import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Ticket } from '../../api/types';

/**
 * Shows the license-plate and feature photos saved for this ticket's entry
 * or exit leg (two of the three camera images, see
 * apps/core-service/src/camera/image-storage.ts), if any. Each has its own
 * independent "hide on load failure" state (one can exist without the
 * other) — a ticket created before this feature, created manually, or
 * resolved via an internal truck's tare (no real camera event for that leg)
 * simply has neither, found out only once the <img>s themselves fail to
 * load (the backend has no separate "does this exist" field to check
 * first). The whole card hides only once both have failed.
 */
export function TicketLegImage({ ticket, leg }: { ticket: Ticket; leg: 'entry' | 'exit' }) {
  const { t } = useTranslation();
  const [licensePlateFailed, setLicensePlateFailed] = useState(false);
  const [featureFailed, setFeatureFailed] = useState(false);

  if (licensePlateFailed && featureFailed) return null;

  return (
    <div className="space-y-4 rounded-md border border-slate-200 bg-white p-4">
      {!licensePlateFailed && (
        <div>
          <h3 className="mb-2 text-sm font-semibold text-slate-900">{t('ticketDetail.licensePlatePhoto')}</h3>
          <img
            src={`/api/admin/tickets/${ticket.id}/images/${leg}`}
            alt={t('ticketDetail.licensePlatePhoto')}
            className="max-h-48 w-full rounded-md object-contain"
            onError={() => setLicensePlateFailed(true)}
          />
        </div>
      )}
      {!featureFailed && (
        <div>
          <h3 className="mb-2 text-sm font-semibold text-slate-900">{t('ticketDetail.featurePhoto')}</h3>
          <img
            src={`/api/admin/tickets/${ticket.id}/images/${leg}?type=feature`}
            alt={t('ticketDetail.featurePhoto')}
            className="max-h-48 w-full rounded-md object-contain"
            onError={() => setFeatureFailed(true)}
          />
        </div>
      )}
    </div>
  );
}
