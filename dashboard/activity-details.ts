import type { ActivityMeasurements } from "../src/activity"
import { element, type Detail } from "./activity-legend"
import type { ModelReadout } from "./activity-models"
import { durationText, taskCount, taskCountText, taskStatusLabel, type TaskStatus } from "./activity-readings"
import { icon, type SymbolName } from "./activity-icons"
import { usageTableHtml } from "./activity-usage-table"
import { reconcileChildren } from "./activity-reconcile"
import { placeTooltip, positionTooltip, type TooltipPlacement, type TooltipSide } from "./activity-tooltip"
import type { activityViewport } from "./activity-viewport"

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
  table.innerHTML = usageTableHtml({ choices: choices.map(({ model }) => model), now: Date.now() })
  return table
}

interface Tooltip {
  readonly title: string
  readonly content: () => HTMLElement
  readonly side: TooltipSide
}

export function activityDetails({ editor, signal, viewport }: {
  editor: HTMLElement; signal: AbortSignal; viewport: Pick<ReturnType<typeof activityViewport>, "stage" | "region" | "reveal">
}) {
  const { stage } = viewport
  const hint = element("div")
  hint.id = "hint"
  hint.setAttribute("role", "tooltip")
  // Keep keyboard focus on the button when the reader pans from its tooltip.
  hint.onmousedown = event => event.preventDefault()
  hint.hidden = true
  const dialog = element("dialog")
  dialog.id = "tasks"
  dialog.setAttribute("aria-labelledby", "task-title")
  // The stage carries the pan and zoom. Its tooltip moves and scales with the element it describes.
  stage.append(hint)
  editor.append(dialog)
  const tooltips = new WeakMap<Element, Tooltip>()
  const taskLists = new WeakMap<Element, TaskList>()
  let active: HTMLElement | undefined
  let pinned = false
  let placement: TooltipPlacement | undefined
  let listed: HTMLElement | undefined

  /** Close the tooltip. The result says whether one was open. */
  function dismiss() {
    if (!active) return false
    active.removeAttribute("aria-describedby")
    active = placement = undefined
    pinned = false
    hint.hidden = true
    hint.style.removeProperty("max-width")
    hint.classList.remove("pinned")
    hint.replaceChildren()
    return true
  }

  function place() {
    if (!active) return
    const target = viewport.region(active.getBoundingClientRect())
    // offsetWidth rounds to whole pixels, which would shift the triangle off its element.
    const { width, height } = viewport.region(hint.getBoundingClientRect())
    const size = { width, height }
    placement ??= placeTooltip({ target, size, view: viewport.region(), side: tooltips.get(active)!.side })
    const { x, y, pointer } = positionTooltip({ target, size, placement })
    hint.dataset["side"] = placement.side
    hint.style.left = x + "px"
    hint.style.top = y + "px"
    hint.style.setProperty("--pointer", pointer + "px")
  }

  function show(button: HTMLElement) {
    if (active === button) return
    dismiss()
    active = button
    const { title, content, side } = tooltips.get(button)!
    button.setAttribute("aria-describedby", hint.id)
    // The width limit follows the side, so set it before measuring.
    hint.dataset["side"] = side
    hint.replaceChildren(element("strong", "", title), content())
    hint.hidden = false
    // The limit follows the canvas. Keep the one it opened with, so entering fullscreen never widens it off the screen.
    hint.style.maxWidth = getComputedStyle(hint).maxWidth
    place()
  }

  // The handlers find their button through the event, so a live update can move them onto the button already shown.
  const buttonOf = (event: Event) => event.currentTarget as HTMLElement
  function withTooltip(button: HTMLButtonElement, detail: Detail, { side = "vertical", content }: {
    side?: TooltipSide; content?: () => HTMLElement
  } = {}) {
    button.type = "button"
    button.setAttribute("aria-label", badgeLabel(detail))
    tooltips.set(button, { title: detail.title, side, content: content ?? (() => element("span", "", detail.description)) })
    button.onpointerenter = event => {
      if (event.pointerType === "mouse" && !pinned) show(buttonOf(event))
    }
    button.onpointerleave = event => {
      const target = buttonOf(event)
      if (active === target && !pinned && !target.matches(":focus-visible")) dismiss()
    }
    button.onfocus = event => {
      const target = buttonOf(event)
      if (pinned || !target.matches(":focus-visible")) return
      show(target)
      viewport.reveal(hint)
    }
    button.onblur = event => { if (active === buttonOf(event) && !pinned) dismiss() }
    button.onclick = event => {
      const target = buttonOf(event)
      if (active === target && pinned) return void dismiss()
      show(target)
      pinned = true
      hint.classList.add("pinned")
      viewport.reveal(hint)
    }
    return button
  }

  function badge(name: SymbolName, type: string, detail: Detail) {
    const button = element("button", type === "effect" ? type : "badge " + type)
    button.dataset["icon"] = name
    button.append(icon(name))
    return withTooltip(button, detail)
  }

  function modelStack(choices: readonly ModelReadout[]) {
    const button = element("button", "model-stack")
    for (const { symbol, active } of choices) {
      const logo = element("span", "badge model")
      logo.dataset["icon"] = symbol
      if (active) logo.dataset["active"] = "true"
      logo.append(icon(symbol))
      button.append(logo)
    }
    const title = choices[0]!.group
    const description = choices.map(({ detail }) => badgeLabel(detail)).join(". ")
    return withTooltip(button, { title, description }, { side: "left", content: () => modelTable(choices) })
  }


  function clearTasks() {
    dialog.close()
    dialog.replaceChildren()
  }
  dialog.oncancel = event => { event.preventDefault(); clearTasks() }
  dialog.onclose = () => { if (!dialog.open) dialog.replaceChildren() }
  function taskList({ label, data, status, asOf }: TaskList) {
    const contents = element("dialog")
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
    contents.append(header, list)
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
    if (count === 0) contents.append(element("p", "empty", "No tasks are " + taskStatusLabel[status] + "."))
    else if (!tasks?.length) contents.append(element("p", "empty", "Task details unavailable"))
    else if (count !== tasks.length) contents.append(element("p", "empty", "Showing " + tasks.length + " of " + count))
    return contents
  }
  function open(button: HTMLElement) {
    dismiss()
    listed = button
    dialog.replaceChildren(...Array.from(taskList(taskLists.get(button)!).childNodes))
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
    taskLists.set(button, input)
    button.onclick = event => open(buttonOf(event))
    return button
  }

  dialog.onclick = event => {
    if (event.target !== dialog) return
    const box = dialog.getBoundingClientRect()
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) clearTasks()
  }
  /** Hand a redrawn element's details to the one it updates. */
  function adopt(current: Element, next: Element) {
    const tooltip = tooltips.get(next)
    if (tooltip) tooltips.set(current, tooltip)
    const tasks = taskLists.get(next)
    if (tasks) taskLists.set(current, tasks)
    if (current === active) next.setAttribute("aria-describedby", hint.id)
  }

  /** Show the latest readings in whatever is open, once the diagram has its new positions. */
  function refresh() {
    if (active && !stage.contains(active)) dismiss()
    if (active) {
      const { title, content } = tooltips.get(active)!
      const next = element("div")
      next.append(element("strong", "", title), content())
      reconcileChildren({ current: hint, next })
      place()
    }
    if (!dialog.open || !listed) return
    if (editor.contains(listed)) reconcileChildren({ current: dialog, next: taskList(taskLists.get(listed)!) })
    else clearTasks()
  }

  document.addEventListener("keydown", event => {
    // One Escape closes one thing. An open tooltip comes before the panel or page around the diagram.
    if (event.key === "Escape" && !event.defaultPrevented && dismiss()) event.preventDefault()
  }, { signal })
  signal.addEventListener("abort", dismiss)
  // The viewport drops the click that ends a pan or pinch, and its toolbar only changes how the diagram is seen.
  document.addEventListener("click", event => {
    if (!pinned) return
    const path = event.composedPath()
    const inside = (selector: string) => path.some(node => node instanceof Element && node.matches(selector))
    if (!path.includes(active!) && !path.includes(hint) && !inside(".toolbar")) dismiss()
  }, { signal })
  /** The element whose tooltip the reader opened. */
  const openedBy = () => pinned ? active : undefined
  return { badge, modelStack, count, dismiss, clearTasks, adopt, refresh, openedBy }
}
