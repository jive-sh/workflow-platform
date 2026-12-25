import type { ActivityMeasurements } from "../src/activity"
import type { ActivityOptions } from "./activity"
import { element, type Detail } from "./activity-legend"
import { allowanceText, type ModelReadout } from "./activity-models"
import { durationText, taskCount, taskCountText, taskStatusLabel, type TaskStatus } from "./activity-readings"
import { icon, type SymbolName } from "./activity-icons"

interface TaskList {
  label: string
  data: ActivityMeasurements | undefined
  status: TaskStatus
  asOf: number
}

export const badgeLabel = ({ title, description }: Detail) => title + ". " + description.replaceAll("\n", ". ")

function modelTable(choices: readonly ModelReadout[]) {
  const table = element("table")
  table.setAttribute("aria-label", choices[0]!.group)
  const heading = table.createTHead().insertRow()
  for (const title of ["Model", "Connector", "Subscription remaining"]) {
    const column = element("th", "", title)
    column.scope = "col"
    heading.append(column)
  }
  const body = table.createTBody()
  for (const { model, active } of choices) {
    const row = body.insertRow()
    if (active) row.setAttribute("aria-current", "true")
    const name = element("th", "", model.name)
    name.scope = "row"
    row.append(name, element("td", "", model.connector || "Connector unavailable"), element("td", "", allowanceText(model)))
  }
  return table
}

export function activityDetails({ editor, signal, getVisibleRange }: {
  editor: HTMLElement; signal: AbortSignal; getVisibleRange: ActivityOptions["getVisibleRange"]
}) {
  const hint = element("div")
  hint.id = "hint"
  hint.setAttribute("role", "tooltip")
  // Keep keyboard focus on the button when scrolling a pinned table.
  hint.onmousedown = event => event.preventDefault()
  hint.hidden = true
  const dialog = element("dialog")
  dialog.id = "tasks"
  dialog.setAttribute("aria-labelledby", "task-title")
  editor.append(hint, dialog)
  let active: HTMLButtonElement | undefined
  let pinned = false
  let visible: IntersectionObserver | undefined

  function dismiss() {
    active?.removeAttribute("aria-describedby")
    active = undefined
    visible?.disconnect()
    visible = undefined
    pinned = false
    hint.hidden = true
    hint.style.removeProperty("max-height")
    hint.classList.remove("pinned")
    hint.replaceChildren()
  }

  function placeHint(range?: { top: number; bottom: number }) {
    if (!active) return
    const bounds = editor.getBoundingClientRect()
    const badge = active.getBoundingClientRect()
    const start = Math.max(bounds.top, range?.top ?? 0)
    const end = Math.min(bounds.bottom, range?.bottom ?? innerHeight)
    if (active.classList.contains("model-stack")) {
      const room = Math.max(badge.top - start, end - badge.bottom) - 20
      hint.style.maxHeight = Math.max(0, room >= 120 ? room : end - start - 20) + "px"
    }
    const x = badge.left - bounds.left + badge.width / 2
    const left = Math.max(10, Math.min(x - hint.offsetWidth / 2, bounds.width - hint.offsetWidth - 12))
    const below = badge.top - start < hint.offsetHeight + 14 && end - badge.bottom > badge.top - start
    const top = below ? badge.bottom + 9 : badge.top - hint.offsetHeight - 10
    hint.style.left = left + "px"
    hint.style.top = Math.max(start + 8, Math.min(top, end - hint.offsetHeight - 10)) - bounds.top + "px"
    hint.classList.toggle("below", below)
    hint.style.setProperty("--pointer", Math.max(12, Math.min(x - left, hint.offsetWidth - 12)) + "px")
  }

  function withHint(button: HTMLButtonElement, detail: Detail, content?: () => HTMLElement) {
    button.type = "button"
    button.setAttribute("aria-label", badgeLabel(detail))
    function show() {
      if (active !== button) dismiss()
      active = button
      button.setAttribute("aria-describedby", hint.id)
      hint.replaceChildren(element("strong", "", detail.title), content?.() ?? element("span", "", detail.description))
      hint.hidden = false
      placeHint()
      if (content) {
        const fit = (range: { top: number; bottom: number } | null) => {
          if (range && active === button && !signal.aborted) placeHint(range)
        }
        // The organization page can clip the diagram inside a scrollable region or a native WebView.
        if (getVisibleRange) void getVisibleRange(innerHeight).catch(() => null).then(fit)
        else {
          visible?.disconnect()
          visible = new IntersectionObserver(entries => fit(entries[0]!.intersectionRect))
          visible.observe(editor)
        }
      }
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
      hint.classList.add("pinned")
    }
    return button
  }

  function badge(name: SymbolName, type: string, detail: Detail) {
    const button = element("button", type === "effect" ? type : "badge " + type)
    button.dataset["icon"] = name
    button.append(icon(name))
    return withHint(button, detail)
  }

  function modelStack(choices: readonly ModelReadout[]) {
    const button = element("button", "model-stack")
    button.onkeydown = event => {
      if (active !== button || hint.scrollHeight <= hint.clientHeight || event.altKey || event.ctrlKey || event.metaKey) return
      switch (event.key) {
        case "ArrowUp": hint.scrollTop -= 40; break
        case "ArrowDown": hint.scrollTop += 40; break
        case "PageUp": hint.scrollTop -= hint.clientHeight; break
        case "PageDown": hint.scrollTop += hint.clientHeight; break
        default: return
      }
      event.preventDefault()
    }
    for (const { symbol, active } of choices) {
      const logo = element("span", "badge model")
      logo.dataset["icon"] = symbol
      if (active) logo.dataset["active"] = "true"
      logo.append(icon(symbol))
      button.append(logo)
    }
    const title = choices[0]!.group
    const description = choices.map(({ detail }) => badgeLabel(detail)).join(". ")
    return withHint(button, { title, description }, () => modelTable(choices))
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
  signal.addEventListener("abort", dismiss)
  document.addEventListener("pointerdown", event => {
    if (active && !event.composedPath().includes(active) && !event.composedPath().includes(hint)) dismiss()
  }, { signal })
  window.addEventListener("scroll", () => placeHint(), { passive: true, signal })
  return { badge, modelStack, count, dismiss, clearTasks }
}
