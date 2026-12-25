import type { ActivityOptions } from "./activity"
import { element } from "./activity-legend"

interface FullscreenOptions {
  host: HTMLElement
  editor: HTMLElement
  toolbar: HTMLElement
  signal: AbortSignal
  onFullscreenChange: ActivityOptions["onFullscreenChange"]
}

export function activityFullscreen({ host, editor, toolbar, signal, onFullscreenChange }: FullscreenOptions) {
  const dialog = element("dialog", "fullscreen")
  dialog.setAttribute("aria-label", "Workflow diagram")
  editor.after(dialog)

  const expand = element("button", "expand")
  expand.title = "Expand workflow"
  expand.setAttribute("aria-label", expand.title)
  expand.setAttribute("aria-haspopup", "dialog")
  expand.innerHTML = '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8V3h5m4 0h5v5m0 4v5h-5m-4 0H3v-5"/></svg>'
  const exit = element("button", "exit-fullscreen")
  exit.title = "Exit fullscreen"
  exit.setAttribute("aria-label", exit.title)
  exit.innerHTML = '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 4l12 12M16 4 4 16"/></svg>'
  exit.autofocus = true
  exit.hidden = true
  toolbar.append(expand, exit)

  function exitFullscreen() {
    if (!dialog.open) return
    dialog.close()
    dialog.before(editor)
    host.style.removeProperty("height")
    exit.hidden = true
    expand.hidden = false
    if (!signal.aborted) expand.focus({ preventScroll: true })
    void onFullscreenChange?.(false)
  }

  expand.onclick = () => {
    // Keep the page's scroll range while the same editor occupies the browser's top layer.
    host.style.height = editor.getBoundingClientRect().height + "px"
    dialog.append(editor)
    expand.hidden = true
    exit.hidden = false
    dialog.showModal()
    void onFullscreenChange?.(true)
  }
  exit.onclick = exitFullscreen
  dialog.oncancel = event => {
    event.preventDefault()
    exitFullscreen()
  }
  signal.addEventListener("abort", exitFullscreen)
  return exitFullscreen
}
