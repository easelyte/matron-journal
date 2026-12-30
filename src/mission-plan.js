import { isCalendarDay } from './calendar-day.js'

const BAD_TITLE_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

// undefined means invalid, null means clear.
export function validatePlan(value) {
  if (value === null) return null
  if (!Array.isArray(value) || value.length > 8) return undefined
  if (!value.length) return null
  const plan = []
  for (const step of value) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return undefined
    if (typeof step.title !== 'string' || BAD_TITLE_CHARS.test(step.title)) return undefined
    const title = step.title.trim()
    if (!title || title.length > 80) return undefined
    const { due } = step
    if (due !== undefined && due !== null && !isCalendarDay(due)) return undefined
    plan.push(due === undefined ? { title } : { title, due })
  }
  return plan
}
