import { Option } from "effect";
import { element } from "./activity-legend";
import { isOn } from "./dom";

interface FullscreenOptions {
  host: HTMLElement;
  editor: HTMLElement;
  toolbar: HTMLElement;
  signal: AbortSignal;
  startsFullscreen: boolean;
  maybeOverlay: Option.Option<HTMLElement>;
  maybeOnFullscreenChange: Option.Option<(expanded: boolean) => Promise<void>>;
}

const overlaySlot = "overlay";

/** Only the exit button leaves fullscreen. */
export function activityFullscreen({ host, editor, toolbar, signal, startsFullscreen, maybeOverlay, maybeOnFullscreenChange }: FullscreenOptions) {
  const dialog = element("dialog", "fullscreen");
  dialog.setAttribute("aria-label", "Workflow diagram");
  dialog.setAttribute("closedby", "none");
  // Everything outside a modal dialog is hidden and inert. The host's own content joins it through this slot.
  const slot = element("slot");
  slot.name = overlaySlot;
  dialog.append(slot);
  editor.after(dialog);
  if (Option.isSome(maybeOverlay)) {
    const overlay = maybeOverlay.value;
    overlay.slot = overlaySlot;
    host.append(overlay);
  }

  const expand = element("button", "expand");
  expand.title = "Expand workflow";
  expand.setAttribute("aria-label", expand.title);
  expand.setAttribute("aria-haspopup", "dialog");
  expand.innerHTML =
    '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8V3h5m4 0h5v5m0 4v5h-5m-4 0H3v-5"/></svg>';
  const exit = element("button", "exit-fullscreen");
  exit.title = "Exit fullscreen";
  exit.setAttribute("aria-label", exit.title);
  exit.innerHTML =
    '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 4l12 12M16 4 4 16"/></svg>';
  exit.autofocus = true;
  exit.hidden = true;
  toolbar.append(expand, exit);

  let expanded = false;
  const tellHost = () => {
    // The diagram is already in or out of fullscreen; a host that fails to follow leaves it so.
    if (Option.isSome(maybeOnFullscreenChange)) maybeOnFullscreenChange.value(expanded).catch(() => {});
  };

  function enterFullscreen() {
    // Keep the page's scroll range while the same editor occupies the browser's top layer.
    host.style.height = editor.getBoundingClientRect().height + "px";
    dialog.prepend(editor);
    expand.hidden = true;
    exit.hidden = false;
    expanded = true;
    dialog.showModal();
    tellHost();
  }
  expand.onclick = enterFullscreen;
  exit.onclick = () => {
    expanded = false;
    dialog.close();
    dialog.before(editor);
    host.style.removeProperty("height");
    exit.hidden = true;
    expand.hidden = false;
    expand.focus({ preventScroll: true });
    tellHost();
  };
  // Without `closedby`, Escape asks to cancel the dialog. Some browsers then close it on the second press regardless.
  dialog.oncancel = (event) => {
    if (isOn(event, dialog)) event.preventDefault();
  };
  dialog.onclose = (event) => {
    if (isOn(event, dialog) && expanded && dialog.isConnected) dialog.showModal();
  };
  // A host that replaces the diagram decides whether the next one starts in fullscreen, so it hears nothing here.
  signal.addEventListener("abort", () => {
    expanded = false;
    dialog.close();
  });
  if (startsFullscreen) enterFullscreen();
}
