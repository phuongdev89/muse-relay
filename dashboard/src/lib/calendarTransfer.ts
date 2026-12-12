export interface CalendarTask {
  id: string;
  title: string;
  date: string;
  scheduled_date: string;
  status: string;
  koc: string;
}

export type CalendarTaskMatchResult =
  | { kind: "single"; task: CalendarTask; matches: CalendarTask[] }
  | { kind: "multiple"; matches: CalendarTask[] }
  | { kind: "none"; matches: CalendarTask[] };

export function normalizeCalendarMatchText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Match Calendar tasks against a canvas project name.
 * Prefers exact title/id matches; falls back to case-insensitive substring matches.
 */
export function matchCalendarTasksByProjectName(
  tasks: CalendarTask[],
  projectName: string,
): CalendarTaskMatchResult {
  const needle = normalizeCalendarMatchText(projectName);
  if (!needle) {
    return { kind: "none", matches: [] };
  }

  const exact = tasks.filter(
    (task) =>
      normalizeCalendarMatchText(task.title) === needle ||
      normalizeCalendarMatchText(task.id) === needle,
  );
  if (exact.length === 1) {
    return { kind: "single", task: exact[0]!, matches: exact };
  }
  if (exact.length > 1) {
    return { kind: "multiple", matches: exact };
  }

  const partial = tasks.filter(
    (task) =>
      normalizeCalendarMatchText(task.title).includes(needle) ||
      normalizeCalendarMatchText(task.id).includes(needle),
  );
  if (partial.length === 1) {
    return { kind: "single", task: partial[0]!, matches: partial };
  }
  if (partial.length > 1) {
    return { kind: "multiple", matches: partial };
  }

  return { kind: "none", matches: [] };
}

/**
 * Filter Calendar tasks for Select2-style search input.
 */
export function filterCalendarTasks(tasks: CalendarTask[], query: string): CalendarTask[] {
  const needle = normalizeCalendarMatchText(query);
  if (!needle) return tasks;
  return tasks.filter((task) => {
    const haystack = [task.title, task.id, task.koc, task.scheduled_date, task.status]
      .map((part) => normalizeCalendarMatchText(part))
      .join(" ");
    return haystack.includes(needle);
  });
}
