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

/**
 * Returns the local YYYY-MM-DD date `offset` days after `date`.
 */
export function addDaysLocal(date: Date, offset: number): string {
  const shifted = new Date(date);
  shifted.setDate(shifted.getDate() + offset);
  return toLocalDateString(shifted);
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
  hass: HomeAssistant | null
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

  const now = new Date();
  const todayStr = toLocalDateString(now);
  // Look back 1 day (last high tide before midnight) and ahead 2 days
  // (next tide early tomorrow).
  const yesterdayStr = addDaysLocal(now, -1);
  const tomorrowStr = addDaysLocal(now, 1);
  const dayAfterTomorrowStr = addDaysLocal(now, 2);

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
            dateTime: new Date(`${dateStr}T${time}:00`), // Construct Date object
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
    if (allRelevantTides[i].dateTime > now) {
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
      (tide) => tide.dateTime > now && tide.type === 'high'
    );
    if (nextHighTide) {
      displayCoefficient = nextHighTide.coefficient;
    }
  } else {
    // Find the last high tide at or before now (should be previousTide if it was high)
    const previousHighTide = allRelevantTides
      .slice()
      .reverse()
      .find((tide) => tide.dateTime <= now && tide.type === 'high');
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