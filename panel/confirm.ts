// Confirmation overlay for destructive/expensive Komodo actions.
//
// The UI kit has no dialog primitive, so this appends a fixed-position overlay
// to the panel root. It traps Escape and Tab, keeps focus inside the card,
// restores focus to the trigger on close, and resolves once. Cancel is the
// default action; the confirm button is destructive unless the caller opts out.
//
// `requireText` adds a typed confirmation step for the truly irreversible
// actions (destroy a deployment): the confirm button stays disabled until the
// user types the resource name exactly.

import { mountButton, mountTextField, type ButtonHandle, type TextFieldHandle } from '@openchamber/sdk/ui';

export type ConfirmOptions = {
  title: string;
  body: string;
  consequence?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Set false for non-destructive actions (default true). */
  destructive?: boolean;
  /** Require this exact text (trimmed) before the confirm button enables. */
  requireText?: string;
};

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Show a confirmation overlay; resolves `true` on confirm and `false` on
 * cancel, Escape, or a backdrop click. Every node and listener is removed
 * before the promise settles.
 */
export const confirmAction = (parent: HTMLElement, options: ConfirmOptions): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    let settled = false;
    let cancelButton: ButtonHandle | null = null;
    let confirmButton: ButtonHandle | null = null;
    let requireField: TextFieldHandle | null = null;
    let requireFieldRoot: HTMLElement | null = null;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const overlay = document.createElement('div');
    overlay.className = 'komodo-overlay';

    const card = document.createElement('div');
    card.className = 'komodo-dialog';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'komodo-confirm-title');
    card.setAttribute('aria-describedby', 'komodo-confirm-desc');
    const dangerous = options.destructive !== false;
    if (dangerous) card.dataset.danger = 'true';
    overlay.append(card);

    const kicker = document.createElement('div');
    kicker.className = 'komodo-dialog-kicker';
    const icon = document.createElement('span');
    icon.className = 'komodo-dialog-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = dangerous ? '⚠' : '❔';
    kicker.append(icon);
    const heading = document.createElement('h2');
    heading.className = 'komodo-dialog-title';
    heading.id = 'komodo-confirm-title';
    heading.textContent = options.title;
    kicker.append(heading);
    card.append(kicker);

    const description = document.createElement('div');
    description.id = 'komodo-confirm-desc';
    card.append(description);

    const body = document.createElement('p');
    body.className = 'komodo-dialog-body';
    body.textContent = options.body;
    description.append(body);

    if (options.consequence) {
      const consequence = document.createElement('p');
      consequence.className = 'komodo-dialog-note';
      consequence.textContent = options.consequence;
      description.append(consequence);
    }

    if (options.requireText) {
      const require = document.createElement('div');
      require.className = 'komodo-dialog-require';
      card.append(require);
      requireField = mountTextField(require, {
        label: `Type “${options.requireText}” to confirm`,
        value: '',
        placeholder: options.requireText,
        mono: true,
        onChange: (value) => {
          confirmButton?.update({ disabled: value.trim() !== options.requireText });
        },
      });
      requireFieldRoot = require;
    }

    const actions = document.createElement('div');
    actions.className = 'komodo-dialog-actions';
    const hint = document.createElement('span');
    hint.className = 'komodo-kbd-hint';
    const kbd = document.createElement('kbd');
    kbd.textContent = 'Esc';
    hint.append(kbd, document.createTextNode(' to cancel'));
    actions.append(hint);
    card.append(actions);

    function finish(value: boolean): void {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKeyDown, true);
      overlay.removeEventListener('mousedown', onBackdrop);
      cancelButton?.dispose();
      confirmButton?.dispose();
      requireField?.dispose();
      overlay.remove();
      if (previousFocus && document.contains(previousFocus)) previousFocus.focus();
      resolve(value);
    }

    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(false);
        return;
      }
      if (event.key !== 'Tab') return;
      // Focus trap: cycle through the card's focusable elements.
      const focusable = Array.from(card.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (node) => node.offsetParent !== null,
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !card.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !card.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }

    function onBackdrop(event: MouseEvent): void {
      if (event.target === overlay) finish(false);
    }

    cancelButton = mountButton(actions, {
      label: options.cancelLabel ?? 'Cancel',
      variant: 'secondary',
      size: 'sm',
      onClick: () => finish(false),
    });
    confirmButton = mountButton(actions, {
      label: options.confirmLabel ?? 'Confirm',
      variant: options.destructive === false ? 'default' : 'destructive',
      size: 'sm',
      disabled: options.requireText !== undefined,
      onClick: () => finish(true),
    });

    document.addEventListener('keydown', onKeyDown, true);
    overlay.addEventListener('mousedown', onBackdrop);
    parent.append(overlay);

    // Focus the safe action (or the typed-confirmation field); the frame runs
    // after the kit appends its nodes.
    requestAnimationFrame(() => {
      if (settled) return;
      if (requireFieldRoot) {
        requireFieldRoot.querySelector<HTMLElement>('input, textarea')?.focus();
        return;
      }
      (actions.firstElementChild as HTMLElement | null)?.focus();
    });
  });
