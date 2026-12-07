import { createClient } from '@supabase/supabase-js';
import { Resend } from 'resend';
import Stripe from 'stripe';
import {
  getBusinessNow,
  getCalendarClient,
  getWindowDateTimes,
  googleCalendarId,
  googleCalendarTimeZone,
  isGoogleCalendarConfigured,
  isWindowTooSoon,
  pickupWindowTimes,
} from './_calendar.js';
import { getClientIp, isRateLimited } from './_ratelimit.js';

type BookingPhoto = {
  name: string;
  type: string;
  data: string;
};

type BookingPayload = {
  customerName: string;
  phone: string;
  address: string;
  zip: string;
  pickupDate: string;
  pickupWindow: string;
  items: Array<{ id: string; quantity: number }>;
  addOns: string[];
  total: number;
  smsConsent: boolean;
  photo?: BookingPhoto | null;
  company?: string; // Honeypot field: real users never fill this in.
};

type BookingLine = {
  id: string;
  name: string;
  price: number;
  quantity: number;
};

type AddOnLine = {
  id: string;
  name: string;
  price: number;
};

type NotificationResult = {
  sent: boolean;
  reason?: string;
};

type CalendarResult = {
  created: boolean;
  eventId?: string;
  reason?: string;
};

// ---------------------------------------------------------------------------
// Server-side price table. This is the single source of truth for pricing --
// the client only sends item IDs and quantities. Keep display copy in
// src/App.tsx (QUICK_ITEMS / VOLUME_PILES) in sync with these values.
// ---------------------------------------------------------------------------
const ITEM_PRICES: Record<string, { name: string; price: number }> = {
  couch: { name: 'Standard Couch', price: 95 },
  mattress: { name: 'Mattress & Box Spring', price: 95 },
  fridge: { name: 'Refrigerator', price: 110 },
  washer_dryer: { name: 'Washer/Dryer Set', price: 120 },
  tv: { name: 'Large TV', price: 85 },
  vol_min: { name: 'Minimum Pile', price: 99 },
  vol_small: { name: 'Small Pile', price: 149 },
  vol_med: { name: 'Medium Pile', price: 289 },
  vol_large: { name: 'Heavy Haul', price: 549 },
};

const ADD_ON_PRICES: Record<string, { name: string; price: number }> = {
  rush: { name: 'Same-Day Rush Pickup', price: 75 },
  heavy: { name: 'Heavy Lifting', price: 99 },
};

// Standard online-booking zone. Keep in sync with SERVICE_ZIPS in src/App.tsx.
// Out-of-zone requests are saved as quote requests and never sent to Stripe.
const SERVICE_ZIPS = new Set([
  '75001', '75006', '75007', '75019', '75024', '75025', '75028', '75034', '75035', '75056',
  '75057', '75063', '75067', '75204', '75205', '75206', '75209', '75214', '75218', '75219',
  '75225', '75230', '75231', '75240', '75243', '75248', '75252', '75254', '75287',
  // Garland
  '75040', '75041', '75042', '75043', '75044', '75048',
]);

const MAX_ITEM_QUANTITY = 20;
const MAX_ITEM_LINES = 30;
const MAX_PHOTO_BYTES = 4 * 1024 * 1024;
const ALLOWED_PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);
const RATE_LIMIT_MAX_REQUESTS = 5;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const photoBucket = process.env.SUPABASE_BOOKING_PHOTOS_BUCKET || 'booking-photos';
const notificationTo = process.env.BOOKING_NOTIFICATION_EMAIL;
const notificationFrom = process.env.BOOKING_NOTIFICATION_FROM || 'Junk Ninjas <onboarding@resend.dev>';
const resendApiKey = process.env.RESEND_API_KEY;
const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
const stripeCurrency = process.env.STRIPE_CURRENCY || 'usd';

const supabase = supabaseUrl && supabaseSecretKey
  ? createClient(supabaseUrl, supabaseSecretKey, {
      auth: {
        persistSession: false,
      },
    })
  : null;

const resend = resendApiKey ? new Resend(resendApiKey) : null;
const stripe = stripeSecretKey ? new Stripe(stripeSecretKey) : null;

const sanitizeFileName = (name: string) => name
  .toLowerCase()
  .replace(/[^a-z0-9._-]/g, '-')
  .replace(/-+/g, '-')
  .slice(0, 80);

const escapeHtml = (value: unknown) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#039;');

const formatMoney = (amount: number) => `$${Number(amount || 0).toLocaleString('en-US')}`;

const isValidDateString = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

type ValidatedBooking = {
  customerName: string;
  phone: string;
  address: string;
  zip: string;
  pickupDate: string;
  pickupWindow: string;
  items: BookingLine[];
  addOns: AddOnLine[];
  subtotal: number;
  total: number;
  inServiceZone: boolean;
};

const validateBooking = (payload: BookingPayload): { error?: string; booking?: ValidatedBooking } => {
  const customerName = String(payload.customerName || '').trim();
  if (customerName.length < 2 || customerName.length > 120) {
    return { error: 'Please provide a contact name.' };
  }

  const phoneDigits = String(payload.phone || '').replace(/\D/g, '');
  const validPhone = phoneDigits.length === 10 || (phoneDigits.length === 11 && phoneDigits.startsWith('1'));
  if (!validPhone) {
    return { error: 'Please provide a valid 10-digit US phone number.' };
  }

  const address = String(payload.address || '').trim();
  if (address.length < 5 || address.length > 200) {
    return { error: 'Please provide a valid pickup address.' };
  }

  const zip = String(payload.zip || '').trim();
  if (!/^\d{5}$/.test(zip)) {
    return { error: 'Please provide a valid 5-digit ZIP code.' };
  }

  const pickupDate = String(payload.pickupDate || '');
  if (!isValidDateString(pickupDate)) {
    return { error: 'Please provide a valid pickup date (YYYY-MM-DD).' };
  }
  const businessNow = getBusinessNow();
  const today = businessNow.date;
  const sameDayOpen = businessNow.sameDayOpen;
  if (pickupDate < today) {
    return { error: 'The pickup date cannot be in the past.' };
  }
  if (pickupDate === today && !sameDayOpen) {
    return { error: 'Same-day pickup closes at 11 AM. Please choose tomorrow or later.' };
  }

  const pickupWindow = String(payload.pickupWindow || '');
  if (!pickupWindowTimes[pickupWindow]) {
    return { error: 'Please choose a valid pickup window.' };
  }
  if (isWindowTooSoon(pickupDate, pickupWindow, businessNow)) {
    return { error: 'That pickup window starts too soon to book. Please choose a later window or another day.' };
  }

  if (payload.smsConsent !== true) {
    return { error: 'Please agree to receive calls/texts about this booking.' };
  }

  if (!Array.isArray(payload.items) || payload.items.length === 0) {
    return { error: 'At least one haul item is required.' };
  }
  if (payload.items.length > MAX_ITEM_LINES) {
    return { error: 'Too many item lines in this booking.' };
  }

  const quantities = new Map<string, number>();
  for (const entry of payload.items) {
    if (!entry || typeof entry !== 'object') {
      return { error: 'Invalid item in booking.' };
    }
    const id = String((entry as { id?: unknown }).id || '');
    const quantity = (entry as { quantity?: unknown }).quantity;
    if (!ITEM_PRICES[id]) {
      return { error: `Unknown item: ${id || '(missing id)'}` };
    }
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_ITEM_QUANTITY) {
      return { error: `Invalid quantity for item: ${id}` };
    }
    quantities.set(id, (quantities.get(id) || 0) + quantity);
  }

  const items: BookingLine[] = Array.from(quantities.entries()).map(([id, quantity]) => ({
    id,
    name: ITEM_PRICES[id].name,
    price: ITEM_PRICES[id].price,
    quantity,
  }));

  if (!Array.isArray(payload.addOns)) {
    return { error: 'Invalid add-ons in booking.' };
  }
  const addOnIds = new Set<string>();
  for (const rawId of payload.addOns) {
    const id = String(rawId || '');
    if (!ADD_ON_PRICES[id]) {
      return { error: `Unknown add-on: ${id || '(missing id)'}` };
    }
    addOnIds.add(id);
  }
  if (addOnIds.has('rush') && !sameDayOpen) {
    return { error: 'Same-day rush pickup closes at 11 AM. Please remove the rush add-on.' };
  }
  // Same-day pickup is the rush service: today's date and the rush add-on
  // always go together.
  if (addOnIds.has('rush') && pickupDate !== today) {
    return { error: 'The Same-Day Rush add-on only applies to pickups today. Remove it or choose today.' };
  }
  if (pickupDate === today && !addOnIds.has('rush')) {
    return { error: 'Same-day pickup includes the Same-Day Rush add-on. Add it or choose another day.' };
  }
  const addOns: AddOnLine[] = Array.from(addOnIds).map(id => ({
    id,
    name: ADD_ON_PRICES[id].name,
    price: ADD_ON_PRICES[id].price,
  }));

  const subtotal = items.reduce((acc, line) => acc + (line.price * line.quantity), 0);
  const total = subtotal + addOns.reduce((acc, line) => acc + line.price, 0);

  if (!Number.isFinite(total) || total <= 0) {
    return { error: 'Booking total must be a positive amount.' };
  }

  // Cross-check against the total the customer saw. A mismatch means a stale
  // client or a tampered request -- fail loudly rather than charging a
  // different amount than what was displayed.
  const clientTotal = Number(payload.total);
  if (!Number.isFinite(clientTotal) || clientTotal !== total) {
    return { error: 'Pricing has changed since this page was loaded. Please refresh and try again.' };
  }

  return {
    booking: {
      customerName,
      phone: String(payload.phone).trim(),
      address,
      zip,
      pickupDate,
      pickupWindow,
      items,
      addOns,
      subtotal,
      total,
      inServiceZone: SERVICE_ZIPS.has(zip),
    },
  };
};

const validatePhoto = (photo: BookingPhoto | null | undefined): { error?: string; buffer?: Buffer; contentType?: string; safeName?: string } => {
  if (!photo?.data) {
    return {};
  }

  const contentType = String(photo.type || '');
  if (!ALLOWED_PHOTO_TYPES.has(contentType)) {
    return { error: 'Photo must be a JPG, PNG, WEBP, or HEIC image.' };
  }

  // Base64 expands data by ~4/3; reject oversized payloads before decoding.
  const maxBase64Length = Math.ceil((MAX_PHOTO_BYTES * 4) / 3) + 8;
  if (typeof photo.data !== 'string' || photo.data.length > maxBase64Length) {
    return { error: 'Photo must be smaller than 4 MB.' };
  }

  const buffer = Buffer.from(photo.data, 'base64');
  if (buffer.length === 0) {
    return { error: 'Photo upload could not be read.' };
  }
  if (buffer.length > MAX_PHOTO_BYTES) {
    return { error: 'Photo must be smaller than 4 MB.' };
  }

  return {
    buffer,
    contentType,
    safeName: sanitizeFileName(photo.name || 'junk-photo.jpg'),
  };
};

const lineText = (lines: Array<BookingLine | AddOnLine>) => {
  if (!lines.length) {
    return 'None';
  }

  return lines.map(line => {
    const quantity = 'quantity' in line && line.quantity > 1 ? ` x${line.quantity}` : '';
    return `- ${line.name}${quantity} - ${formatMoney(line.price)}`;
  }).join('\n');
};

const lineHtml = (lines: Array<BookingLine | AddOnLine>) => {
  if (!lines.length) {
    return '<li>None</li>';
  }

  return lines.map(line => {
    const quantity = 'quantity' in line && line.quantity > 1 ? ` x${line.quantity}` : '';
    return `<li>${escapeHtml(line.name)}${escapeHtml(quantity)} - ${escapeHtml(formatMoney(line.price))}</li>`;
  }).join('');
};

const sendBookingNotification = async (
  bookingId: string,
  booking: ValidatedBooking,
  photoUrl: string | null,
): Promise<NotificationResult> => {
  if (!resend || !notificationTo) {
    return { sent: false, reason: 'Email notifications are not configured.' };
  }

  const subject = `New Junk Ninjas booking - ${booking.pickupDate} ${booking.pickupWindow}`;

  const html = `
    <div style="font-family:Arial,sans-serif;color:#18181b;line-height:1.5">
      <h1 style="margin:0 0 16px;color:#ea580c">New Junk Ninjas Booking</h1>
      <p><strong>Booking ID:</strong> ${escapeHtml(bookingId)}</p>
      ${booking.inServiceZone ? '' : '<p style="color:#dc2626"><strong>Out of standard zone - custom quote request.</strong></p>'}
      <h2>Customer</h2>
      <p>
        <strong>Name:</strong> ${escapeHtml(booking.customerName)}<br>
        <strong>Phone:</strong> ${escapeHtml(booking.phone)}<br>
        <strong>Address:</strong> ${escapeHtml(booking.address)} ${escapeHtml(booking.zip)}
      </p>
      <h2>Pickup</h2>
      <p>
        <strong>Date:</strong> ${escapeHtml(booking.pickupDate)}<br>
        <strong>Window:</strong> ${escapeHtml(booking.pickupWindow)}
      </p>
      <h2>Haul</h2>
      <ul>${lineHtml(booking.items)}</ul>
      <h2>Add-ons</h2>
      <ul>${lineHtml(booking.addOns)}</ul>
      <p>
        <strong>Subtotal:</strong> ${formatMoney(booking.subtotal)}<br>
        <strong>Total:</strong> ${formatMoney(booking.total)}
      </p>
      ${photoUrl ? `<p><strong>Photo:</strong> <a href="${escapeHtml(photoUrl)}">View uploaded junk photo</a></p>` : ''}
    </div>
  `;

  const { data, error } = await resend.emails.send({
    from: notificationFrom,
    to: notificationTo,
    subject,
    html,
  });

  if (error) {
    console.error('Resend email send failed:', error);
    return { sent: false, reason: error.message || 'Resend rejected the email.' };
  }

  console.log('Booking notification email sent:', data?.id);
  return { sent: true };
};

const createCalendarEvent = async (
  bookingId: string,
  booking: ValidatedBooking,
  photoUrl: string | null,
): Promise<CalendarResult> => {
  if (!googleCalendarId || !isGoogleCalendarConfigured()) {
    return { created: false, reason: 'Google Calendar is not configured.' };
  }

  const windowDateTimes = getWindowDateTimes(booking.pickupDate, booking.pickupWindow);
  const calendar = getCalendarClient(['https://www.googleapis.com/auth/calendar.events']);
  const description = [
    `Booking ID: ${bookingId}`,
    `Customer: ${booking.customerName}`,
    `Phone: ${booking.phone}`,
    `Address: ${booking.address} ${booking.zip}`,
    booking.inServiceZone ? '' : 'OUT OF STANDARD ZONE - custom quote request',
    '',
    'Items:',
    lineText(booking.items),
    '',
    'Add-ons:',
    lineText(booking.addOns),
    '',
    `Subtotal: ${formatMoney(booking.subtotal)}`,
    `Total: ${formatMoney(booking.total)}`,
    photoUrl ? `Photo: ${photoUrl}` : '',
  ].filter(Boolean).join('\n');

  const { data } = await calendar.events.insert({
    calendarId: googleCalendarId,
    requestBody: {
      summary: `Junk Ninjas Pickup - ${booking.customerName}`,
      location: `${booking.address} ${booking.zip}`,
      description,
      start: {
        dateTime: windowDateTimes.start,
        timeZone: googleCalendarTimeZone,
      },
      end: {
        dateTime: windowDateTimes.end,
        timeZone: googleCalendarTimeZone,
      },
      extendedProperties: {
        private: {
          bookingId,
        },
      },
    },
  });

  console.log('Google Calendar event created:', data.id);
  return { created: true, eventId: data.id || undefined };
};

// Stripe redirect URLs are built from SITE_URL only. Request headers (Origin/
// Referer) are attacker-controlled and must never decide where Stripe sends
// the customer after payment.
const getBaseUrl = () => (process.env.SITE_URL || '').replace(/\/$/, '');

// How long an unpaid checkout holds the pickup window. Stripe's minimum is 30
// minutes; the extra minute absorbs clock differences. When the session
// expires, the Stripe webhook releases the calendar hold.
const CHECKOUT_HOLD_MINUTES = 31;

const createCheckoutSession = async (
  bookingId: string,
  booking: ValidatedBooking,
) => {
  if (!stripe) {
    return null;
  }

  const baseUrl = getBaseUrl();

  if (!baseUrl) {
    throw new Error('SITE_URL is required to create Stripe Checkout sessions.');
  }

  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    submit_type: 'pay',
    phone_number_collection: {
      enabled: true,
    },
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: stripeCurrency,
          unit_amount: Math.round(booking.total * 100),
          product_data: {
            name: 'Junk Ninjas Pickup',
            description: `${booking.pickupDate} / ${booking.pickupWindow}`,
          },
        },
      },
    ],
    metadata: {
      bookingId,
      customerName: booking.customerName,
      phone: booking.phone,
    },
    expires_at: Math.floor(Date.now() / 1000) + (CHECKOUT_HOLD_MINUTES * 60),
    success_url: `${baseUrl}/?payment=success&booking_id=${bookingId}`,
    cancel_url: `${baseUrl}/?payment=cancelled&booking_id=${bookingId}`,
  });

  return {
    id: session.id,
    url: session.url,
  };
};

export default async function handler(request: any, response: any) {
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return response.status(405).json({ error: 'Method not allowed' });
  }

  if (!supabase) {
    return response.status(500).json({ error: 'Supabase environment variables are not configured.' });
  }

  const clientIp = getClientIp(request);
  if (isRateLimited(`bookings:${clientIp}`, RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW_MS)) {
    return response.status(429).json({ error: 'Too many booking attempts. Please wait a few minutes and try again, or call/text us.' });
  }

  try {
    const payload = (request.body || {}) as BookingPayload;

    // Honeypot: silently accept and drop bot submissions that filled the
    // hidden "company" field.
    if (typeof payload.company === 'string' && payload.company.trim() !== '') {
      console.warn('Booking honeypot triggered:', { ip: clientIp });
      return response.status(200).json({
        bookingId: crypto.randomUUID(),
        notification: { sent: false },
        calendar: { created: false },
        checkout: null,
      });
    }

    console.log('Booking request received:', {
      pickupDate: payload?.pickupDate,
      pickupWindow: payload?.pickupWindow,
      itemCount: Array.isArray(payload?.items) ? payload.items.length : 0,
      hasPhoto: Boolean(payload?.photo?.data),
    });

    const { error: validationError, booking } = validateBooking(payload);
    if (validationError || !booking) {
      return response.status(400).json({ error: validationError || 'Invalid booking request.' });
    }

    // Fail fast on misconfiguration before saving anything: paid checkouts
    // cannot be created without SITE_URL.
    if (stripe && booking.inServiceZone && !getBaseUrl()) {
      console.error('SITE_URL is not configured; refusing to create a paid booking.');
      return response.status(500).json({ error: 'Online payment is temporarily unavailable. Please call/text us to book.' });
    }

    const { error: photoError, buffer: photoBuffer, contentType: photoContentType, safeName: photoSafeName } = validatePhoto(payload.photo);
    if (photoError) {
      return response.status(400).json({ error: photoError });
    }

    let photoPath: string | null = null;

    if (photoBuffer && photoContentType && photoSafeName) {
      const filePath = `${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}-${photoSafeName}`;

      const { error: uploadError } = await supabase.storage
        .from(photoBucket)
        .upload(filePath, photoBuffer, {
          contentType: photoContentType,
          upsert: false,
        });

      if (uploadError) {
        return response.status(500).json({ error: `Photo upload failed: ${uploadError.message}` });
      }

      photoPath = filePath;
    }

    const collectPayment = Boolean(stripe) && booking.inServiceZone;

    const { data, error } = await supabase
      .from('bookings')
      .insert({
        customer_name: booking.customerName,
        phone: booking.phone,
        address: booking.address,
        zip: booking.zip,
        pickup_date: booking.pickupDate,
        pickup_window: booking.pickupWindow,
        items: booking.items,
        add_ons: booking.addOns,
        subtotal: booking.subtotal,
        total: booking.total,
        payment_status: collectPayment ? 'pending' : 'unpaid',
        photo_path: photoPath,
        sms_consent: true,
        sms_consent_at: new Date().toISOString(),
      })
      .select('id')
      .single();

    if (error) {
      console.error('Supabase booking insert failed:', error);
      return response.status(500).json({ error: `Booking save failed: ${error.message}` });
    }

    let photoUrl: string | null = null;

    if (photoPath) {
      const { data: signedUrlData } = await supabase.storage
        .from(photoBucket)
        .createSignedUrl(photoPath, 60 * 60 * 24 * 7);

      photoUrl = signedUrlData?.signedUrl || null;
    }

    let calendar: CalendarResult = { created: false, reason: 'Google Calendar is not configured.' };

    try {
      calendar = await createCalendarEvent(data.id, booking, photoUrl);
    } catch (calendarError) {
      console.error('Google Calendar event creation failed:', calendarError);
      calendar = { created: false, reason: 'Google Calendar event creation failed.' };
    }

    let notification: NotificationResult = { sent: false, reason: 'Email notifications are not configured.' };

    try {
      notification = await sendBookingNotification(data.id, booking, photoUrl);
    } catch (notificationError) {
      console.error('Booking notification failed:', notificationError);
      notification = { sent: false, reason: 'Email notification failed.' };
    }

    // Out-of-zone ZIPs are quote requests: never send them to Stripe.
    const checkout = collectPayment ? await createCheckoutSession(data.id, booking) : null;

    return response.status(200).json({ bookingId: data.id, notification, calendar, checkout });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown booking error';
    return response.status(500).json({ error: message });
  }
}
