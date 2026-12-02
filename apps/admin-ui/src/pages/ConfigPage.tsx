import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api } from '../api/client';
import type { SirenConfig } from '../api/types';

export function ConfigPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  const { data, isLoading, isError } = useQuery({
    queryKey: ['system-config'],
    queryFn: () => api.getSystemConfig(),
  });

  const updateMutation = useMutation({
    mutationFn: (patch: Partial<SirenConfig>) => api.updateSystemConfig(patch),
    onSuccess: (config) => {
      queryClient.setQueryData(['system-config'], config);
    },
  });

  return (
    <div className="max-w-md">
      <h1 className="mb-1 text-xl font-semibold text-slate-900">{t('config.title')}</h1>
      <p className="mb-4 text-sm text-slate-500">{t('config.description')}</p>

      {isLoading && <p className="text-sm text-slate-500">{t('common.loading')}</p>}
      {isError && <p className="text-sm text-red-600">{t('config.loadError')}</p>}

      {data && (
        <div className="space-y-3">
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input
              type="checkbox"
              checked={data.sirenInEnabled}
              onChange={(event) => updateMutation.mutate({ sirenInEnabled: event.target.checked })}
            />
            {t('config.sirenInEnabled')}
          </label>
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input
              type="checkbox"
              checked={data.sirenOutEnabled}
              onChange={(event) => updateMutation.mutate({ sirenOutEnabled: event.target.checked })}
            />
            {t('config.sirenOutEnabled')}
          </label>
        </div>
      )}
    </div>
  );
}
