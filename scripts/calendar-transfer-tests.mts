import assert from "node:assert/strict";
import {
  filterCalendarTasks,
  matchCalendarTasksByProjectName,
  type CalendarTask,
} from "../dashboard/src/lib/calendarTransfer.js";

const tasks: CalendarTask[] = [
  {
    id: "2027-01-08_WB_beach-cat",
    title: "Beach Cat",
    date: "2027-01-08",
    scheduled_date: "2027-01-08",
    status: "DRAFT",
    koc: "wildbait",
  },
  {
    id: "2027-01-09_WB_sunset-cat",
    title: "Sunset Cat",
    date: "2027-01-09",
    scheduled_date: "2027-01-09",
    status: "READY",
    koc: "wildbait",
  },
  {
    id: "2027-01-10_WB_park-dog",
    title: "Park Dog",
    date: "2027-01-10",
    scheduled_date: "2027-01-10",
    status: "READY",
    koc: "koc2",
  },
];

// Single exact match
const singleExact = matchCalendarTasksByProjectName(tasks, "  beach   cat ");
assert.equal(singleExact.kind, "single");
if (singleExact.kind === "single") {
  assert.equal(singleExact.task.id, "2027-01-08_WB_beach-cat");
}

// Single partial match
const singlePartial = matchCalendarTasksByProjectName(tasks, "Park");
assert.equal(singlePartial.kind, "single");
if (singlePartial.kind === "single") {
  assert.equal(singlePartial.task.id, "2027-01-10_WB_park-dog");
}

// Multiple partial matches
const multi = matchCalendarTasksByProjectName(tasks, "Cat");
assert.equal(multi.kind, "multiple");
assert.equal(multi.matches.length, 2);

// No match
const none = matchCalendarTasksByProjectName(tasks, "Nonexistent Project");
assert.equal(none.kind, "none");
assert.equal(none.matches.length, 0);

// Select2 filter across title, id, koc, status
assert.equal(filterCalendarTasks(tasks, "wildbait").length, 2);
assert.equal(filterCalendarTasks(tasks, "2027-01-10").length, 1);
assert.equal(filterCalendarTasks(tasks, "DRAFT").length, 1);
assert.equal(filterCalendarTasks(tasks, "").length, 3);

console.log("calendar-transfer-tests: PASS");
