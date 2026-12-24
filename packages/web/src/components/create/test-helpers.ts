import { fireEvent, screen } from '@testing-library/react';

/**
 * TEST HELPER (UI-P1-003 wave 6): a fresh create opens on the guided wizard, so a test that drives the full form first
 * takes the wizard's "Choose a size directly" — the same click a person makes. Synchronous, so a render wrapper stays one.
 */
export function openFullForm(): void {
  fireEvent.click(screen.getByRole('button', { name: 'Choose a size directly' }));
}

/** The same click, once the wizard is on screen (after an async start such as a create journal that has just ended). */
export async function openFullFormWhenShown(): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: 'Choose a size directly' }));
}
