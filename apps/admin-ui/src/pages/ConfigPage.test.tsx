import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderApp } from '../test-utils';
import { loginAsAdmin, loginAsOperator } from '../test-helpers';

describe('ConfigPage', () => {
  it('shows the current siren flags and toggles one without affecting the other', async () => {
    renderApp({ route: '/login' });
    const user = await loginAsAdmin();

    await user.click(await screen.findByRole('link', { name: /^configuration$/i }));

    const sirenIn = await screen.findByLabelText(/entrance siren enabled/i);
    const sirenOut = screen.getByLabelText(/exit siren enabled/i);
    expect(sirenIn).not.toBeChecked();
    expect(sirenOut).not.toBeChecked();

    await user.click(sirenIn);

    expect(sirenIn).toBeChecked();
    expect(sirenOut).not.toBeChecked();
  });

  it('never shows the Configuration link to an operator', async () => {
    renderApp({ route: '/login' });
    await loginAsOperator();

    expect(screen.queryByRole('link', { name: /^configuration$/i })).not.toBeInTheDocument();
  });
});
