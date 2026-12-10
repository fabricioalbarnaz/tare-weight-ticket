import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { api } from '../../api/client';
import type { Ticket } from '../../api/types';

function createEditPlateSchema(t: TFunction) {
  return z.object({
    plate: z.string().min(1, t('forms.editPlate.validation.plateRequired')),
    reason: z.string().min(5, t('forms.editPlate.validation.reason')),
  });
}

type FormInput = z.input<ReturnType<typeof createEditPlateSchema>>;
type FormOutput = z.output<ReturnType<typeof createEditPlateSchema>>;

export function EditPlateForm({ ticket }: { ticket: Ticket }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const schema = createEditPlateSchema(t);

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting },
  } = useForm<FormInput, unknown, FormOutput>({
    resolver: zodResolver(schema),
    defaultValues: { plate: ticket.plate, reason: '' },
  });

  const mutation = useMutation({
    mutationFn: (values: FormOutput) => api.editPlate(ticket.id, values),
    onSuccess: ({ ticket: updated }) => {
      queryClient.invalidateQueries({ queryKey: ['tickets', ticket.id] });
      queryClient.invalidateQueries({ queryKey: ['tickets'] });
      reset({ plate: updated.plate, reason: '' });
    },
  });

  return (
    <form
      onSubmit={handleSubmit((values) => mutation.mutate(values))}
      className="space-y-3 rounded-md border border-slate-200 bg-white p-4"
      aria-label={t('forms.editPlate.ariaLabel')}
    >
      <h3 className="text-sm font-semibold text-slate-900">{t('forms.editPlate.heading')}</h3>

      <div>
        <label className="block text-xs font-medium text-slate-600" htmlFor="edit-plate-plate">
          {t('forms.editPlate.plateLabel')}
        </label>
        <input
          id="edit-plate-plate"
          type="text"
          {...register('plate')}
          className="mt-1 w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
        />
        {errors.plate && <p className="mt-1 text-xs text-red-600">{errors.plate.message}</p>}
      </div>

      <div>
        <label className="block text-xs font-medium text-slate-600" htmlFor="edit-plate-reason">
          {t('forms.editPlate.reason')}
        </label>
        <textarea
          id="edit-plate-reason"
          {...register('reason')}
          rows={2}
          className="mt-1 w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
          placeholder={t('forms.editPlate.reasonPlaceholder')}
        />
        {errors.reason && <p className="mt-1 text-xs text-red-600">{errors.reason.message}</p>}
      </div>

      <button
        type="submit"
        disabled={isSubmitting || mutation.isPending}
        className="rounded-md bg-slate-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
      >
        {mutation.isPending ? t('forms.editPlate.submitting') : t('forms.editPlate.submit')}
      </button>
      {mutation.isSuccess && (
        <p className="text-xs text-green-700">{t('forms.editPlate.success')}</p>
      )}
      {mutation.isError && <p className="text-xs text-red-600">{t('forms.editPlate.error')}</p>}
    </form>
  );
}
