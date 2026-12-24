import type { ActivityMeasurements } from "../src/activity"
import { element, type Detail } from "./activity-legend"
import { durationText, taskCount, taskCountText, taskStatusLabel, type TaskStatus } from "./activity-readings"
import { icon, type SymbolName } from "./activity-icons"

interface TaskList {
  label: string
  data: ActivityMeasurements | undefined
  status: TaskStatus
  asOf: number
}

export const badgeLabel = ({ title, description }: Detail) => title + ". " + description.replaceAll("\n", ". ")

export function activityDetails({ editor, signal }: { editor: HTMLElement; signal: AbortSignal }) {
  const hint = element("div")
  hint.id = "hint"
  hint.setAttribute("role", "tooltip")
  hint.hidden = true
  const dialog = element("dialog")
  dialog.id = "tasks"
  dialog.setAttribute("aria-labelledby", "task-title")
  editor.append(hint, dialog)
  let active: HTMLButtonElement | undefined
  let pinned = false

  function dismiss() {
    active?.removeAttribute("aria-describedby")
    active = undefined
    pinned = false
    hint.hidden = true
    hint.replaceChildren()
  }

  function placeHint() {
    if (!active) return
    const bounds = editor.getBoundingClientRect()
    const badge = active.getBoundingClientRect()
    const x = badge.left - bounds.left + badge.width / 2
    const left = Math.max(10, Math.min(x - hint.offsetWidth / 2, bounds.width - hint.offsetWidth - 12))
    const below = badge.top - Math.max(bounds.top, 0) < hint.offsetHeight + 14
      && Math.min(bounds.bottom, innerHeight) - badge.bottom >= hint.offsetHeight + 12
    const top = below ? badge.bottom + 9 : badge.top - hint.offsetHeight - 10
    hint.style.left = left + "px"
    hint.style.top = Math.max(8, Math.min(top - bounds.top, bounds.height - hint.offsetHeight - 10)) + "px"
    hint.classList.toggle("below", below)
    hint.style.setProperty("--pointer", Math.max(12, Math.min(x - left, hint.offsetWidth - 12)) + "px")
  }

  function withHint(button: HTMLButtonElement, detail: Detail) {
    button.type = "button"
    button.setAttribute("aria-label", badgeLabel(detail))
    function show() {
      if (active !== button) dismiss()
      active = button
      button.setAttribute("aria-describedby", hint.id)
      hint.replaceChildren(element("strong", "", detail.title), element("span", "", detail.description))
      hint.hidden = false
      placeHint()
    }
    button.onpointerenter = event => {
      if (event.pointerType === "mouse" && !pinned) show()
    }
    button.onpointerleave = () => {
      if (active === button && !pinned && !button.matches(":focus-visible")) dismiss()
    }
    button.onfocus = () => { if (button.matches(":focus-visible")) show(); }
    button.onblur = () => { if (active === button) dismiss(); }
    button.onclick = () => {
      if (active === button && pinned) return dismiss()
      show()
      pinned = true
    }
    return button
  }

  function badge(name: SymbolName, type: string, detail: Detail) {
    const button = element("button", type === "effect" ? type : "badge " + type)
    button.dataset["icon"] = name
    button.append(icon(name))
    return withHint(button, detail)
  }


  function clearTasks() {
    dialog.close()
    dialog.replaceChildren()
  }
  dialog.oncancel = event => { event.preventDefault(); clearTasks() }
  dialog.onclose = () => { if (!dialog.open) dialog.replaceChildren() }
  const open = ({ label, data, status, asOf }: TaskList) => {
    dismiss()
    const count = taskCount({ data, status })
    const tasks = data?.[status]
    const title = element("h2", "", taskCountText({ status, value: count }) + " now")
    title.id = "task-title"
    const path = element("div")
    path.append(element("span", "task-path", label), title)
    const close = element("button", "", "×")
    close.setAttribute("aria-label", "Close task list")
    close.autofocus = true
    close.onclick = clearTasks
    const header = element("header")
    header.append(path, close)
    const list = element("ul")
    dialog.replaceChildren(header, list)
    for (const task of tasks ?? []) {
      const row = element("li")
      const description = element("div")
      description.append(element("strong", "", task.title))
      if (task.title !== task.id) description.append(element("span", "task-id", task.id))
      if (task.details) description.append(element("span", "task-path", task.details))
      const age = element("span", "age", (status === "queued" ? "Waiting " : "Running ") + durationText(Math.max(0, asOf - task.since)))
      age.append(element("span", "", new Date(task.since).toLocaleString()))
      row.append(description, age)
      list.append(row)
    }
    if (count === 0) dialog.append(element("p", "empty", "No tasks are " + taskStatusLabel[status] + "."))
    else if (!tasks?.length) dialog.append(element("p", "empty", "Task details unavailable"))
    else if (count !== tasks.length) dialog.append(element("p", "empty", "Showing " + tasks.length + " of " + count))
    dialog.showModal()
  }

  const count = (input: TaskList, className: string = input.status) => {
    const value = taskCount(input)
    const text = taskCountText({ status: input.status, value })
    const button = element("button", className, text)
    button.classList.toggle("zero", value === 0)
    button.disabled = value === undefined
    button.setAttribute("aria-label", input.label + " · In progress · " + text)
    button.setAttribute("aria-haspopup", "dialog")
    button.onclick = () => open(input)
    return button
  }

  dialog.onclick = event => {
    if (event.target !== dialog) return
    const box = dialog.getBoundingClientRect()
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) clearTasks()
  }
  document.addEventListener("keydown", event => { if (event.key === "Escape") dismiss() }, { signal })
  document.addEventListener("pointerdown", event => { if (active && !event.composedPath().includes(active)) dismiss() }, { signal })
  window.addEventListener("scroll", placeHint, { passive: true, signal })
  return { badge, count, dismiss, clearTasks }
}
