import { google } from 'googleapis';

export const pickupWindowTimes: Record<string, { label: string; start: string; end: string }> = {
  '8am-12pm': { label: '8:00 AM - 12:00 PM', start: '08:00:00', end: '12:00:00' },
  '12pm-4pm': { label: '12:00 PM - 4:00 PM', start: '12:00:00', end: '16:00:00' },
  '4pm-8pm': { label: '4:00 PM - 8:00 PM', start: '16:00:00', end: '20:00:00' },
};

export const googleCalendarId = process.env.GOOGLE_CALENDAR_ID;
export const googleServiceAccountEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
export const googlePrivateKey = process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n');
export const googleCalendarTimeZone = process.env.GOOGLE_CALENDAR_TIME_ZONE || 'America/Chicago';

export const isGoogleCalendarConfigured = () => (
  Boolean(googleCalendarId && googleServiceAccountEmail && googlePrivateKey)
);

export const getCalendarClient = (scopes = ['https://www.googleapis.com/auth/calendar']) => {
  if (!googleServiceAccountEmail || !googlePrivateKey) {
    throw new Error('Google Calendar credentials are not configured.');
  }

  const auth = new google.auth.JWT({
    email: googleServiceAccountEmail,
    key: googlePrivateKey,
    scopes,
  });

  return google.calendar({ version: 'v3', auth });
};

export const getWindowDateTimes = (date: string, windowId: string) => {
  const windowTimes = pickupWindowTimes[windowId];

  if (!windowTimes) {
    throw new Error(`Unknown pickup window: ${windowId}`);
  }

  return {
    start: `${date}T${windowTimes.start}`,
    end: `${date}T${windowTimes.end}`,
  };
};

// Same-day pickup (today's date, which always carries the rush add-on) can
// only be booked before this hour, business time. Keep in sync with
// SAME_DAY_CUTOFF_HOUR in src/App.tsx.
export const SAME_DAY_CUTOFF_HOUR = 11;

// A same-day window must start at least this far from now so a crew can
// actually get there.
export const SAME_DAY_LEAD_MINUTES = 120;

// Current date (YYYY-MM-DD) and minutes since midnight in the business time
// zone, independent of the server's own time zone.
export const getBusinessNow = (now: Date = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: googleCalendarTimeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const part = (type: string) => parts.find(p => p.type === type)?.value || '';
  const minutes = (Number(part('hour')) * 60) + Number(part('minute'));

  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    minutes,
    sameDayOpen: minutes < SAME_DAY_CUTOFF_HOUR * 60,
  };
};

const windowStartMinutes = (windowId: string) => {
  const [hours, minutes] = (pickupWindowTimes[windowId]?.start || '00:00').split(':').map(Number);
  return (hours * 60) + minutes;
};

// True when a window on `date` can no longer be booked: same-day booking is
// closed, or the window starts within the same-day lead time.
export const isWindowTooSoon = (
  date: string,
  windowId: string,
  businessNow = getBusinessNow(),
) => {
  if (date < businessNow.date) {
    return true;
  }
  if (date > businessNow.date) {
    return false;
  }
  if (!businessNow.sameDayOpen) {
    return true;
  }
  return windowStartMinutes(windowId) < businessNow.minutes + SAME_DAY_LEAD_MINUTES;
};

// Deletes the calendar hold(s) created for a booking. Events are found by the
// private bookingId property set when the booking was made.
export const deleteBookingCalendarEvents = async (bookingId: string) => {
  if (!googleCalendarId || !isGoogleCalendarConfigured()) {
    return 0;
  }

  const calendar = getCalendarClient(['https://www.googleapis.com/auth/calendar.events']);
  const { data } = await calendar.events.list({
    calendarId: googleCalendarId,
    privateExtendedProperty: [`bookingId=${bookingId}`],
    showDeleted: false,
    maxResults: 10,
  });

  let deleted = 0;
  for (const event of data.items || []) {
    if (event.id) {
      await calendar.events.delete({ calendarId: googleCalendarId, eventId: event.id });
      deleted += 1;
    }
  }

  return deleted;
};

export const rangesOverlap = (
  firstStart: Date,
  firstEnd: Date,
  secondStart: Date,
  secondEnd: Date,
) => firstStart < secondEnd && secondStart < firstEnd;
