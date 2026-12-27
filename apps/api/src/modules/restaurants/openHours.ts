export interface OpenHoursEvaluation {
  isCurrentlyOpen: boolean;
  reason?: string;
}

function parseHhMmToMinutes(hhmm: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function getMinutesInTimezone(now: Date, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(now);
  const hourPart = Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24;
  const minutePart = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return hourPart * 60 + minutePart;
}

/**
 * Evaluates restaurant operating status including midnight rollover windows
 * (e.g. `18:00-02:00` observed on 12 restaurants in `twiggy_genie_v1`).
 */
export function evaluateRestaurantAvailability(
  isOpen: boolean,
  openHours: string,
  options: {
    enforceOpenHoursClock: boolean;
    referenceTimezone: string;
    now?: Date;
  },
): OpenHoursEvaluation {
  if (!isOpen) {
    return {
      isCurrentlyOpen: false,
      reason: 'Restaurant is marked closed (is_open=false).',
    };
  }

  if (!options.enforceOpenHoursClock) {
    return { isCurrentlyOpen: true };
  }

  const [startRaw, endRaw] = openHours.split('-');
  if (!startRaw || !endRaw) {
    return {
      isCurrentlyOpen: false,
      reason: `Unparseable open_hours schedule "${openHours}".`,
    };
  }

  const startMin = parseHhMmToMinutes(startRaw);
  const endMin = parseHhMmToMinutes(endRaw);
  if (startMin === null || endMin === null) {
    return {
      isCurrentlyOpen: false,
      reason: `Unparseable open_hours schedule "${openHours}".`,
    };
  }

  const nowMin = getMinutesInTimezone(options.now ?? new Date(), options.referenceTimezone);

  if (startMin <= endMin) {
    const openNow = nowMin >= startMin && nowMin < endMin;
    return openNow
      ? { isCurrentlyOpen: true }
      : { isCurrentlyOpen: false, reason: `Restaurant open hours are ${openHours} (${options.referenceTimezone}).` };
  }

  // Overnight wrap-around window (e.g., 18:00-02:00)
  const openNow = nowMin >= startMin || nowMin < endMin;
  return openNow
    ? { isCurrentlyOpen: true }
    : { isCurrentlyOpen: false, reason: `Restaurant open hours are ${openHours} (${options.referenceTimezone}).` };
}
