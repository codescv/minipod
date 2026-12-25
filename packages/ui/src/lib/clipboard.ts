/**
 * Cross-browser clipboard copy helper (Desktop Chrome/Firefox/Safari, Android WebView,
 * and iOS Capacitor WKWebView):
 * 1. Tries `navigator.clipboard.writeText(text)` in secure contexts when available.
 * 2. Falls back to an in-viewport transparent `<textarea>` + Range/`setSelectionRange`
 *    + `document.execCommand('copy')` so iOS WKWebView and restricted contexts still copy.
 * Guaranteed to resolve to a boolean (never rejects); returns `true` only when a copy path
 * actually succeeds.
 */
function copyTextViaExecCommand(text: string): boolean {
  let textarea: HTMLTextAreaElement | null = null;
  let activeEl: HTMLElement | null = null;
  let selection: Selection | null = null;
  const savedRanges: Range[] = [];

  try {
    if (
      typeof document === 'undefined' ||
      !document.body ||
      typeof document.execCommand !== 'function'
    ) {
      return false;
    }

    activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    selection = typeof window !== 'undefined' ? window.getSelection?.() ?? null : null;
    if (selection && selection.rangeCount > 0) {
      for (let i = 0; i < selection.rangeCount; i += 1) {
        savedRanges.push(selection.getRangeAt(i).cloneRange());
      }
    }

    textarea = document.createElement('textarea');
    textarea.value = text;
    // Keep non-readonly + contentEditable for iOS Safari / WKWebView `execCommand('copy')` support,
    // and anchor at `(0, 0)` inside the viewport to prevent WebKit off-screen scroll jumps.
    textarea.readOnly = false;
    textarea.contentEditable = 'true';
    textarea.setAttribute('aria-hidden', 'true');
    textarea.tabIndex = -1;
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '0';
    textarea.style.width = '1px';
    textarea.style.height = '1px';
    textarea.style.padding = '0';
    textarea.style.border = '0';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    textarea.style.fontSize = '12pt';

    document.body.appendChild(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    if (selection && typeof document.createRange === 'function') {
      const range = document.createRange();
      range.selectNodeContents(textarea);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    textarea.setSelectionRange(0, text.length);
    return Boolean(document.execCommand('copy'));
  } catch {
    return false;
  } finally {
    try {
      textarea?.remove();
    } catch {
      // Ignore detach errors.
    }
    try {
      if (selection) {
        selection.removeAllRanges();
        for (const range of savedRanges) {
          selection.addRange(range);
        }
      }
      if (activeEl && activeEl !== document.body && activeEl.isConnected) {
        activeEl.focus?.({ preventScroll: true });
      }
    } catch {
      // Ignore focus/selection restoration errors in restricted environments.
    }
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  const canUseAsyncClipboard =
    typeof window === 'undefined' || window.isSecureContext !== false;
  if (canUseAsyncClipboard) {
    try {
      const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
      if (typeof clipboard?.writeText === 'function') {
        await clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall through to legacy `execCommand('copy')` fallback.
    }
  }
  return copyTextViaExecCommand(text);
}
