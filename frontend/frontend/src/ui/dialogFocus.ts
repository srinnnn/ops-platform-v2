import type {KeyboardEvent} from 'react';

const controls = 'button, a[href], input, select, textarea, summary, [tabindex]';

export function keepDialogTabFocus(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== 'Tab' || event.defaultPrevented) return;

  const dialog = event.currentTarget;
  const candidates = Array.from(dialog.querySelectorAll<HTMLElement>(controls)).filter(control =>
    control.tabIndex >= 0 && !control.matches(':disabled, input[type="hidden"]') &&
    !control.closest('[inert]') &&
    control.checkVisibility({visibilityProperty:true}),
  );
  const active = dialog.ownerDocument.activeElement;
  const index = candidates.findIndex(control => control === active);
  const first = candidates[0];
  const last = candidates.at(-1);
  if (index === -1 || (event.shiftKey ? active === first : active === last)) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}
