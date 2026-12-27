/// <reference lib="esnext.temporal" />
// The week of the report, in the time zone of the tenant.

/** From Monday 00:00 to the next Monday 00:00 in the zone of the tenant; `end` is not in it. */
export type Week = { monday: string; start: number; end: number };

/** The hour of the Monday after a week from which its report is due. */
const DUE_AT = '06:00';

/** Midnight of `date`, or the first moment of that day where the clock skips it. */
function startOf(date: Temporal.PlainDate, timeZone: string): number {
	return date.toZonedDateTime(timeZone).epochMilliseconds;
}

/** A name of the IANA database or a fixed offset. */
const ZONE = /^(?:[A-Za-z][\w+-]*(?:\/[\w+-]+)*|[+-]\d{2}(?::?\d{2})?)$/;

export function isTimeZone(name: string): boolean {
	// Temporal takes the zone out of a date with a time too.
	if (!ZONE.test(name)) return false;
	try {
		startOf(Temporal.PlainDate.from('2000-01-01'), name);
		return true;
	} catch {
		return false;
	}
}

/** Whether `date` is a real YYYY-MM-DD and a Monday. */
export function isMonday(date: string): boolean {
	// Temporal reads other forms of a date too.
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
	try {
		return Temporal.PlainDate.from(date).dayOfWeek === 1;
	} catch {
		return false;
	}
}

export function weekOf(monday: string, timeZone: string): Week {
	const first = Temporal.PlainDate.from(monday);
	return {
		monday,
		start: startOf(first, timeZone),
		end: startOf(first.add({ weeks: 1 }), timeZone),
	};
}

/** The last week whose report is due: it is over, and it is past 06:00 of the Monday after it. */
export function dueWeek(now: number, timeZone: string): Week {
	const today = Temporal.Instant.fromEpochMilliseconds(now)
		.toZonedDateTimeISO(timeZone)
		.toPlainDate();
	const monday = today.subtract({ days: today.dayOfWeek - 1 });
	const due = monday.toZonedDateTime({ timeZone, plainTime: DUE_AT }).epochMilliseconds;
	const weeks = now < due ? 2 : 1;
	return weekOf(monday.subtract({ weeks }).toString(), timeZone);
}
