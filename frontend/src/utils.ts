import {
  HomeAssistant,
  GetTidesDataResponseData,
  ParsedTideEvent,
  NextTideStatus,
  TideEventTuple,
} from './types.js';

/**
 * Formats a date as YYYY-MM-DD in the browser's local time zone.
 * `toISOString()` must not be used for this: it gives the UTC date, which is
 * the previous (or next) day around midnight.
 */
export function toLocalDateString(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Parses a YYYY-MM-DD string as local midnight.
 * `new Date('YYYY-MM-DD')` would give UTC midnight, i.e. the previous day in
 * time zones west of UTC.
 */
export function parseLocalDate(dateStr: string): Date {
  const [year, month, day] = dateStr.split('-').map(Number);
  return new Date(year, month - 1, day);
}

/** Current date and time in a harbor's time zone. */
export interface HarborNow {
  /** Harbor local date, YYYY-MM-DD. */
  date: string;
  /** Minutes since harbor local midnight. */
  minutes: number;
  /** Harbor wall-clock time encoded as a UTC timestamp, see `harborWallClockMs`. */
  wallClockMs: number;
}

const FIXED_OFFSET_RE = /^UTC([+-])(\d{2}):(\d{2})$/;

interface ClockParts { year: number; month: number; day: number; hour: number; minute: number; second: number; }

function localParts(now: Date): ClockParts {
  return {
    year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate(),
    hour: now.getHours(), minute: now.getMinutes(), second: now.getSeconds(),
  };
}

function harborParts(timeZone: string | null, now: Date): ClockParts {
  if (!timeZone) return localParts(now);
  const fixed = FIXED_OFFSET_RE.exec(timeZone);
  if (fixed) {
    // "UTC+04:00": fixed offsets are not supported by Intl in every browser.
    const sign = fixed[1] === '-' ? -1 : 1;
    const offsetMinutes = sign * (Number(fixed[2]) * 60 + Number(fixed[3]));
    const shifted = new Date(now.getTime() + offsetMinutes * 60000);
    return {
      year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(), minute: shifted.getUTCMinutes(), second: shifted.getUTCSeconds(),
    };
  }
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(now);
    const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
    return {
      year: get('year'), month: get('month'), day: get('day'),
      hour: get('hour') % 24, minute: get('minute'), second: get('second'),
    };
  } catch {
    return localParts(now); // Unknown time zone name
  }
}

/**
 * Returns the current date and time in the harbor's time zone. SHOM dates
 * and times are harbor local time, which differs from the browser's for
 * overseas harbors. Without a time zone (not loaded yet), uses the browser's.
 * @param timeZone IANA name ("Europe/Paris") or fixed offset ("UTC+04:00").
 */
export function harborNow(timeZone: string | null, now: Date = new Date()): HarborNow {
  const p = harborParts(timeZone, now);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return {
    date: `${p.year}-${pad(p.month)}-${pad(p.day)}`,
    minutes: p.hour * 60 + p.minute,
    wallClockMs: Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second),
  };
}

/**
 * Encodes a harbor local date and HH:MM time as a UTC timestamp, so that it
 * can be compared with `harborNow().wallClockMs` whatever the browser's zone.
 */
export function harborWallClockMs(dateStr: string, time: string): number {
  const [year, month, day] = dateStr.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  return Date.UTC(year, month - 1, day, hour, minute);
}

/** Adds days to a YYYY-MM-DD date string. */
export function addDaysToDateString(dateStr: string, offset: number): string {
  const [year, month, day] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + offset)).toISOString().slice(0, 10);
}

/**
 * Helper function to get localized weekday abbreviation (3 letters).
 * Ensures the abbreviation is 3 letters long and handles locale differences.
 * @param dayIndex The day index (0 = Monday, 1 = Tuesday, ..., 6 = Sunday).
 * @param locale The locale string (e.g., 'en-US', 'fr-FR').
 * @returns A 3-letter weekday abbreviation.
 */
export function getWeekdayShort3Letters(
  dayIndex: number,
  locale: string
): string {
  // Create a date object for a known week starting on Sunday (e.g., Jan 1, 2023 was a Sunday)
  // Adjust index to match JavaScript's Date (0=Sun, 1=Mon, ...)
  // We want 0=Mon, 1=Tue, ... 6=Sun for display order matching the screenshot (L, M, M, J, V, S, D)
  // Let's adjust the date calculation to get the desired starting day.
  // Sunday = 0, Monday = 1, ..., Saturday = 6
  // If locale starts week on Sunday (e.g., en-US), dayIndex 0 should map to Sunday.
  // If locale starts week on Monday (e.g., fr-FR), dayIndex 0 should map to Monday.

  // Let's create dates starting from a known Monday (Jan 2, 2023)
  const date = new Date(2023, 0, 2 + dayIndex); // 2=Mon, 3=Tue, ... 8=Sun
  let abbr = date.toLocaleDateString(locale, { weekday: 'short' });
  // Ensure it's 3 letters, some locales might give 2 (e.g., Japanese)
  if (abbr.length > 3) {
    abbr = abbr.substring(0, 3);
  }
  // Optional: Uppercase the first letter if needed by design
  // abbr = abbr.charAt(0).toUpperCase() + abbr.slice(1);
  return abbr;
}

/**
 * Calculates and returns the status for the next tide peak display.
 * It processes tide data for today and the next two days to determine the upcoming tide,
 * current trend (rising/falling), and the relevant coefficient.
 * Adapts to the websocket command format: { "YYYY-MM-DD": [ ["tide.type", "HH:MM", "H.HH", "CC"], ... ] }
 *
 * @param tideServiceData The raw tide data from the websocket command.
 * @param hass The HomeAssistant object, used for localization or other HA context if needed.
 * @returns An object containing information about the next tide, or null if data is insufficient.
 */
export function getNextTideStatus(
  tideServiceData: GetTidesDataResponseData | null,
  hass: HomeAssistant | null,
  harborTimeZone: string | null = null
): NextTideStatus | null {
  // Check if the main data object exists and is valid
  if (
    !tideServiceData ||
    typeof tideServiceData !== 'object' || // Ensure data is an object
    ('error' in tideServiceData) || // Check for explicit error in data
    !hass
  ) {
    return null; // Return null if data is invalid or hass is missing
  }

  // Use the data directly (no wrapper)
  const tideData = tideServiceData as GetTidesDataResponseData;

  // Tide times are harbor local time: compare them with the harbor's clock.
  const harborClock = harborNow(harborTimeZone);
  const now = harborClock.wallClockMs;
  const todayStr = harborClock.date;
  // Look back 1 day (last high tide before midnight) and ahead 2 days
  // (next tide early tomorrow).
  const yesterdayStr = addDaysToDateString(todayStr, -1);
  const tomorrowStr = addDaysToDateString(todayStr, 1);
  const dayAfterTomorrowStr = addDaysToDateString(todayStr, 2);

  // Helper function to parse the new array format for a given date
  const parseTidesForDate = (dateStr: string): ParsedTideEvent[] => {
    const dailyTides = tideData[dateStr];
    if (!dailyTides || !Array.isArray(dailyTides)) return [];

    return dailyTides
      .map((tideArr: TideEventTuple): ParsedTideEvent | null => {
        if (!Array.isArray(tideArr) || tideArr.length < 3) return null; // Need at least type, time, height
        const typeStr = tideArr[0]; // "tide_high" or "tide_low"
        const time = tideArr[1]; // "HH:MM"
        const height = parseFloat(tideArr[2]); // "H.HH" -> number
        const coefficient =
          tideArr.length > 3 && tideArr[3] !== '---'
            ? parseInt(tideArr[3], 10)
            : null; // "CC" or "---" -> number or null
        const type: 'high' | 'low' | null =
          typeStr === 'tide.high' || typeStr === 'tide_high'
            ? 'high'
            : typeStr === 'tide.low' || typeStr === 'tide_low'
              ? 'low'
              : null;

        if (!type || !time || isNaN(height)) return null; // Basic validation

        try {
          return {
            type: type,
            time: time,
            height: height,
            coefficient: coefficient,
            date: dateStr, // Add date for constructing dateTime
            dateTime: new Date(harborWallClockMs(dateStr, time)), // Harbor wall clock, see harborWallClockMs
          };
        } catch (e) {
          console.error(`Error parsing date/time: ${dateStr}T${time}:00`, e);
          return null; // Handle potential Date constructor errors
        }
      })
      .filter((t): t is ParsedTideEvent => t !== null); // Type predicate to filter out nulls
  };

  // Parse tides for the relevant days
  const todayTides: ParsedTideEvent[] = parseTidesForDate(todayStr);
  const tomorrowTides: ParsedTideEvent[] = parseTidesForDate(tomorrowStr);
  const dayAfterTomorrowTides: ParsedTideEvent[] = parseTidesForDate(
    dayAfterTomorrowStr
  );

  // Combine and sort all valid tides
  const allRelevantTides: ParsedTideEvent[] = [
    ...parseTidesForDate(yesterdayStr),
    ...todayTides,
    ...tomorrowTides,
    ...dayAfterTomorrowTides,
  ].sort((a, b) => a.dateTime.getTime() - b.dateTime.getTime()); // Use getTime() for comparison

  let nextTide: ParsedTideEvent | null = null;
  let previousTide: ParsedTideEvent | null = null;

  // Find the first tide strictly after 'now'
  for (let i = 0; i < allRelevantTides.length; i++) {
    if (allRelevantTides[i].dateTime.getTime() > now) {
      nextTide = allRelevantTides[i];
      // The tide immediately before this 'nextTide' is the 'previousTide' relative to now
      if (i > 0) {
        previousTide = allRelevantTides[i - 1];
      }
      break;
    }
    // If the loop finishes, the last tide before now is the previous one
    previousTide = allRelevantTides[i];
  }

  // If no next tide was found within the 2-day window
  if (!nextTide) {
    // Return default/error state matching the new structure
    return {
      currentTrendIcon: 'mdi:help-circle-outline',
      nextPeakTime: '--:--',
      nextPeakHeight: null,
      displayCoefficient: null, // Changed from nextPeakCoefficient
      nextPeakType: null, // Indicate unknown type
    };
  }

  // Determine trend: If the previous tide was low, we are rising. If previous was high, we are falling.
  // If there's no previous tide (e.g., right at the start), infer trend from the type of the *next* tide.
  // If next is low, we must be falling towards it. If next is high, we must be rising towards it.
  const isRising: boolean = previousTide
    ? previousTide.type === 'low'
    : nextTide.type === 'high';

  // Determine the coefficient to display
  let displayCoefficient: number | null = null;
  if (isRising) {
    // Find the next high tide after now
    const nextHighTide = allRelevantTides.find(
      (tide) => tide.dateTime.getTime() > now && tide.type === 'high'
    );
    if (nextHighTide) {
      displayCoefficient = nextHighTide.coefficient;
    }
  } else {
    // Find the last high tide at or before now (should be previousTide if it was high)
    const previousHighTide = allRelevantTides
      .slice()
      .reverse()
      .find((tide) => tide.dateTime.getTime() <= now && tide.type === 'high');
    if (previousHighTide) {
      displayCoefficient = previousHighTide.coefficient;
    } else if (previousTide && previousTide.type === 'high') {
      // Fallback just in case the reverse find fails but previousTide was high
      displayCoefficient = previousTide.coefficient;
    }
  }

  // Return data matching the plan's requirements
  return {
    currentTrendIcon: isRising ? 'mdi:wave-arrow-up' : 'mdi:wave-arrow-down',
    nextPeakTime: nextTide.time,
    nextPeakHeight: nextTide.height, // Keep as number for potential calculations
    displayCoefficient: displayCoefficient, // Use the determined coefficient
    nextPeakType: nextTide.type, // 'high' or 'low'
  };
}