export async function writeClipboard(shadow: ShadowRoot, text: string): Promise<boolean> {
  const doc = shadow.ownerDocument;
  try {
    await doc.defaultView!.navigator.clipboard.writeText(text);
    return true;
  } catch {
    const focused = shadow.activeElement ?? doc.activeElement;
    const input = doc.createElement('textarea');
    input.value = text;
    input.readOnly = true;
    input.style.cssText = 'position:fixed;inset:0;opacity:0;pointer-events:none';
    (shadow.querySelector('dialog[open]') ?? shadow).append(input);
    try {
      input.focus({ preventScroll: true });
      input.select();
      return doc.execCommand('copy');
    } catch {
      return false;
    } finally {
      input.remove();
      if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    }
  }
}
