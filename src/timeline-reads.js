// The timeline reads that go through everything the user has: every
// milestone, item and comment, one to three times over, half a second to
// well over a second on a large account. They are named here so that the
// journal's list read process (src/search-reader.js READS) can run them
// while the journal keeps answering. One project's page and history read only
// its own missions, a few milliseconds, and stay in the journal.
import { readerOf } from './integration-text.js'
import { weeksList, weekDetail, weekProjects, weekRaw, weekIndex, wentQuiet, openLong, finished, allProjects } from './timeline.js'

const ofWeek = (read) => (db, userId, { week, ...opts }) => read(db, userId, week, opts)

export const TIMELINE_READS = {
  weeks: weeksList,
  week: ofWeek(weekDetail),
  weekProjects: ofWeek(weekProjects),
  weekRaw: ofWeek(weekRaw),
  weekIndex: ofWeek(weekIndex),
  quiet: wentQuiet,
  long: openLong,
  finished,
  projects: allProjects,
}

// One of them for a caller named by plain data, for the read process: `read`
// is its name above, `who` is { kind, userId, deviceId } and `as` the reader
// kind the journal gave it, as for listProjectsFor.
export function readTimelineFor(db, userId, { read, who = null, as = null, ...opts }) {
  return TIMELINE_READS[read](db, userId, { ...opts, reader: readerOf(db, who, { as }) })
}
