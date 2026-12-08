/**
 * Shared Event Date Sorting & Inclusive Date Filtering Utilities
 * Used across Express server pagination (/api/db/select-all, /api/db/select)
 * and React Dashboard, Orders, and Leads tables.
 */

const MONTH_NAME_TO_NUM: Record<string, string> = {
  jan: '01',
  january: '01',
  feb: '02',
  february: '02',
  mar: '03',
  march: '03',
  apr: '04',
  april: '04',
  may: '05',
  jun: '06',
  june: '06',
  jul: '07',
  july: '07',
  aug: '08',
  august: '08',
  sep: '09',
  sept: '09',
  september: '09',
  oct: '10',
  october: '10',
  nov: '11',
  november: '11',
  dec: '12',
  december: '12',
};

const EMPTY_DATE_TOKENS = new Set([
  '',
  '-',
  '—',
  '–',
  'n/a',
  'na',
  'null',
  'undefined',
  'tbd',
  'pending',
  'not set',
  'unassigned',
  'invalid date',
  'none',
]);

const LEAD_EVENTS_START_MARKER = '<!--LEAD_EVENTS_JSON_START-->';
const LEAD_EVENTS_END_MARKER = '<!--LEAD_EVENTS_JSON_END-->';

function isValidCalendarYMD(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1900 || year > 2100) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > 31) return false;
  const check = new Date(year, month - 1, day);
  return (
    check.getFullYear() === year &&
    check.getMonth() === month - 1 &&
    check.getDate() === day
  );
}

function formatPartsYMD(year: number, month: number, day: number): string | null {
  if (!isValidCalendarYMD(year, month, day)) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Returns local calendar today as canonical YYYY-MM-DD without UTC midnight shift.
 */
export function getLocalTodayYMD(refDate: Date = new Date()): string {
  const y = refDate.getFullYear();
  const m = String(refDate.getMonth() + 1).padStart(2, '0');
  const d = String(refDate.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Returns local first and last day of current month as canonical YYYY-MM-DD.
 */
export function getCurrentMonthRangeYMD(refDate: Date = new Date()): { start: string; end: string } {
  const year = refDate.getFullYear();
  const month = refDate.getMonth();
  const first = new Date(year, month, 1);
  const last = new Date(year, month + 1, 0);
  return {
    start: getLocalTodayYMD(first),
    end: getLocalTodayYMD(last),
  };
}

/**
 * Normalizes any supported date representation into canonical 'YYYY-MM-DD',
 * or null if empty / missing / invalid.
 */
export function normalizeToYMD(input: unknown): string | null {
  if (input === null || input === undefined) return null;

  if (input instanceof Date) {
    if (isNaN(input.getTime())) return null;
    return formatPartsYMD(input.getFullYear(), input.getMonth() + 1, input.getDate());
  }

  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input <= 0) return null;
    const d = new Date(input);
    if (isNaN(d.getTime())) return null;
    return formatPartsYMD(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }

  const raw = String(input).trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (EMPTY_DATE_TOKENS.has(lower) || lower.includes('unassigned')) {
    return null;
  }

  // 1. Leading YYYY-MM-DD / YYYY/MM/DD / YYYY.MM.DD (including ISO 'T' or Postgres space timestamps)
  const ymdLead = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:$|[\sT,])/);
  if (ymdLead) {
    const year = parseInt(ymdLead[1], 10);
    const month = parseInt(ymdLead[2], 10);
    const day = parseInt(ymdLead[3], 10);
    const formatted = formatPartsYMD(year, month, day);
    if (formatted) return formatted;
  }

  // 2. DD MMM YYYY or DD-MMM-YY (e.g., "7 Dec 2026", "22-Sep-2026", "07 December 26")
  const dMmmY = raw.match(/^(\d{1,2})[\s\-/. ,]+([a-zA-Z]{3,9})[\s\-/. ,]+(\d{2,4})(?:$|[\sT,])/);
  if (dMmmY) {
    const day = parseInt(dMmmY[1], 10);
    const mKey = dMmmY[2].toLowerCase();
    const mStr = MONTH_NAME_TO_NUM[mKey] || MONTH_NAME_TO_NUM[mKey.slice(0, 3)];
    if (mStr) {
      let year = parseInt(dMmmY[3], 10);
      if (dMmmY[3].length === 2) {
        year += year >= 70 ? 1900 : 2000;
      }
      const formatted = formatPartsYMD(year, parseInt(mStr, 10), day);
      if (formatted) return formatted;
    }
  }

  // 3. MMM DD, YYYY (e.g., "Dec 7, 2026")
  const mmmDY = raw.match(/^([a-zA-Z]{3,9})[\s\-/.]+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{2,4})(?:$|[\sT,])/);
  if (mmmDY) {
    const mKey = mmmDY[1].toLowerCase();
    const mStr = MONTH_NAME_TO_NUM[mKey] || MONTH_NAME_TO_NUM[mKey.slice(0, 3)];
    const day = parseInt(mmmDY[2], 10);
    if (mStr) {
      let year = parseInt(mmmDY[3], 10);
      if (mmmDY[3].length === 2) {
        year += year >= 70 ? 1900 : 2000;
      }
      const formatted = formatPartsYMD(year, parseInt(mStr, 10), day);
      if (formatted) return formatted;
    }
  }

  // 4. DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY (and 2-digit year DD/MM/YY)
  const dmy = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})(?:$|[\sT,])/);
  if (dmy) {
    const p1 = parseInt(dmy[1], 10);
    const p2 = parseInt(dmy[2], 10);
    let year = parseInt(dmy[3], 10);
    if (dmy[3].length === 2) {
      year += year >= 70 ? 1900 : 2000;
    }
    // Default to DD/MM/YYYY (Indian ERP convention); fall back to MM/DD/YYYY only if p2 > 12 and p1 <= 12
    const asDMY = formatPartsYMD(year, p2, p1);
    if (asDMY) return asDMY;
    const asMDY = formatPartsYMD(year, p1, p2);
    if (asMDY) return asMDY;
  }

  // 5. Fallback native Date parse
  const parsed = new Date(raw);
  if (!isNaN(parsed.getTime())) {
    return formatPartsYMD(parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate());
  }

  return null;
}

/**
 * Normalizes start and end bounds into canonical YYYY-MM-DD and auto-orders
 * reversed bounds so inclusive range checks always work cleanly.
 */
export function normalizeDateRangeBounds(
  startInput: unknown,
  endInput: unknown
): { start: string | null; end: string | null } {
  const s = normalizeToYMD(startInput);
  const e = normalizeToYMD(endInput);
  if (s && e && s > e) {
    return { start: e, end: s };
  }
  return { start: s, end: e };
}

/**
 * Inclusive [start, end] date range check supporting both old and new/future date ranges.
 * - Returns true if neither start nor end bound is set.
 * - Returns false if a date bound IS active and target date is null/empty/invalid.
 * - Includes records falling on the exact start date and exact end date regardless of timestamp/format.
 */
export function isWithinInclusiveDateRange(
  dateInput: unknown,
  startInput: unknown,
  endInput: unknown
): boolean {
  const { start, end } = normalizeDateRangeBounds(startInput, endInput);
  if (!start && !end) return true;

  const target = normalizeToYMD(dateInput);
  if (!target) return false;

  if (start && target < start) return false;
  if (end && target > end) return false;
  return true;
}

/**
 * Inclusive [start, end] date range check across multiple candidate dates for a record
 * (e.g., multi-event orders/leads). Returns true if ANY valid candidate date falls in [start, end].
 */
export function doesAnyDateMatchInclusiveRange(
  dateInputs: unknown[],
  startInput: unknown,
  endInput: unknown
): boolean {
  const { start, end } = normalizeDateRangeBounds(startInput, endInput);
  if (!start && !end) return true;
  if (!Array.isArray(dateInputs) || dateInputs.length === 0) return false;

  for (const candidate of dateInputs) {
    const target = normalizeToYMD(candidate);
    if (!target) continue;
    if (start && target < start) continue;
    if (end && target > end) continue;
    return true;
  }
  return false;
}

function parseTimeMinutes(timeVal: unknown): number {
  if (!timeVal) return -1;
  const s = String(timeVal).trim();
  if (!s) return -1;

  const ampmMatch = s.match(/^(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*(AM|PM|am|pm)$/);
  if (ampmMatch) {
    let h = parseInt(ampmMatch[1], 10);
    const m = ampmMatch[2] ? parseInt(ampmMatch[2], 10) : 0;
    const mer = ampmMatch[3].toUpperCase();
    if (mer === 'PM' && h < 12) h += 12;
    if (mer === 'AM' && h === 12) h = 0;
    return h * 60 + m;
  }

  const h24Match = s.match(/^(\d{1,2}):(\d{2})/);
  if (h24Match) {
    const h = parseInt(h24Match[1], 10);
    const m = parseInt(h24Match[2], 10);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return h * 60 + m;
    }
  }

  return -1;
}

function toAscTimeMinutes(timeMinutes: number): number {
  return timeMinutes >= 0 ? timeMinutes : 9999;
}

function toDescTimeMinutes(timeMinutes: number): number {
  return timeMinutes >= 0 ? timeMinutes : -1;
}

const LEAD_EVENTS_ALT_DELIMITER = '---EVENTS_JSON---';

function extractEmbeddedNotesEvents(notesStr: unknown): any[] {
  if (!notesStr || typeof notesStr !== 'string') return [];

  // 1. Standard serializeLeadEvents delimiter: ---EVENTS_JSON---[...]
  if (notesStr.includes(LEAD_EVENTS_ALT_DELIMITER)) {
    const parts = notesStr.split(LEAD_EVENTS_ALT_DELIMITER);
    const jsonPart = (parts[1] || '').trim();
    if (jsonPart) {
      try {
        const endBracket = jsonPart.lastIndexOf(']');
        const candidate = endBracket >= 0 ? jsonPart.slice(0, endBracket + 1) : jsonPart;
        const parsed = JSON.parse(candidate);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch {
        // fall through to HTML comment marker check
      }
    }
  }

  // 2. HTML comment markers: <!--LEAD_EVENTS_JSON_START-->[...]<!--LEAD_EVENTS_JSON_END-->
  const startIdx = notesStr.indexOf(LEAD_EVENTS_START_MARKER);
  const endIdx = notesStr.indexOf(LEAD_EVENTS_END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return [];
  try {
    const jsonText = notesStr.slice(startIdx + LEAD_EVENTS_START_MARKER.length, endIdx).trim();
    const parsed = JSON.parse(jsonText);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseEventsArrayField(rawEvents: unknown): any[] {
  if (!rawEvents) return [];
  if (Array.isArray(rawEvents)) return rawEvents;
  if (typeof rawEvents === 'string') {
    const trimmed = rawEvents.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
  }
  return [];
}

export interface UpcomingEventSortOptions {
  todayYMD?: string;
  ordersByLeadId?: Map<string, any>;
  ordersByOrderId?: Map<string, any>;
  leadsByLeadId?: Map<string, any>;
  leadsByOrderId?: Map<string, any>;
  eventsByLeadId?: Map<string, any[]>;
  eventsByOrderId?: Map<string, any[]>;
}

interface CandidateEventEntry {
  ymd: string;
  timeMinutes: number;
}

/**
 * Extracts all valid normalized event dates (and optional start times) from an Order, Lead,
 * or Dashboard summary/modal row, including multi-event sub-records.
 */
export function extractRecordEventDates(
  record: any,
  options?: UpcomingEventSortOptions
): CandidateEventEntry[] {
  if (!record || typeof record !== 'object') return [];

  const entries: CandidateEventEntry[] = [];
  const seen = new Set<string>();

  const pushSingleCandidate = (dateVal: unknown, timeVal?: unknown) => {
    const ymd = normalizeToYMD(dateVal);
    if (!ymd) return;
    const timeMinutes = parseTimeMinutes(timeVal);
    if (timeMinutes < 0) {
      // If this calendar date was already captured (potentially with a specific start time), skip redundant untimed entry
      if (entries.some((e) => e.ymd === ymd)) return;
    } else {
      // Upgrade any existing untimed placeholder on this exact calendar date
      const untimedIdx = entries.findIndex((e) => e.ymd === ymd && e.timeMinutes < 0);
      if (untimedIdx >= 0) {
        entries.splice(untimedIdx, 1);
        seen.delete(`${ymd}#-1`);
      }
    }
    const key = `${ymd}#${timeMinutes}`;
    if (!seen.has(key)) {
      seen.add(key);
      entries.push({ ymd, timeMinutes });
    }
  };

  const pushCandidate = (dateVal: unknown, timeVal?: unknown) => {
    if (typeof dateVal === 'string') {
      // Handle pipe-separated display dates like "09/12/2026 | 11/12/2026"
      if (dateVal.includes('|')) {
        for (const part of dateVal.split('|')) {
          pushCandidate(part.trim(), timeVal);
        }
        return;
      }
      // Handle comma-separated multi-date strings like "09 Dec 2026, 11 Dec 2026" without breaking single "Dec 9, 2026"
      if (dateVal.includes(',')) {
        const parts = dateVal.split(',').map((p) => p.trim()).filter(Boolean);
        if (parts.length >= 2) {
          const validParts = parts.filter((p) => normalizeToYMD(p) !== null);
          if (validParts.length >= 2) {
            for (const p of validParts) {
              pushSingleCandidate(p, timeVal);
            }
            return;
          }
        }
      }
    }
    pushSingleCandidate(dateVal, timeVal);
  };

  const leadId = String(
    record.lead_id ||
      record.leadId ||
      record['Lead ID'] ||
      record.lead?.lead_id ||
      record.leadObj?.lead_id ||
      record.rawLead?.lead_id ||
      record.order?.lead_id ||
      record.orderObj?.lead_id ||
      record.rawOrder?.lead_id ||
      ''
  ).trim();

  const orderId = String(
    record.order_id ||
      record.orderId ||
      record['Order ID'] ||
      (typeof record.orders === 'string' ? record.orders : '') ||
      record.order?.order_id ||
      record.orderObj?.order_id ||
      record.rawOrder?.order_id ||
      record.lead?.order_id ||
      record.leadObj?.order_id ||
      record.rawLead?.order_id ||
      ''
  ).trim();

  const linkedOrder =
    record.order ||
    record.orderObj ||
    record.rawOrder ||
    (orderId && options?.ordersByOrderId ? options.ordersByOrderId.get(orderId) : undefined) ||
    (leadId && options?.ordersByLeadId ? options.ordersByLeadId.get(leadId) : undefined);

  const linkedLead =
    record.lead ||
    record.leadObj ||
    record.rawLead ||
    (leadId && options?.leadsByLeadId ? options.leadsByLeadId.get(leadId) : undefined) ||
    (orderId && options?.leadsByOrderId ? options.leadsByOrderId.get(orderId) : undefined);

  // 1. Parse all child lead_events / sub-event arrays on record, linked order/lead, lookup maps, and serialized notes
  const eventArrays: any[][] = [
    parseEventsArrayField(record.matchingEvents),
    parseEventsArrayField(record.events),
    parseEventsArrayField((record as any).lead_events),
    parseEventsArrayField(linkedOrder?.events),
    parseEventsArrayField((linkedOrder as any)?.lead_events),
    parseEventsArrayField(linkedLead?.events),
    parseEventsArrayField((linkedLead as any)?.lead_events),
    orderId && options?.eventsByOrderId ? options.eventsByOrderId.get(orderId) || [] : [],
    leadId && options?.eventsByLeadId ? options.eventsByLeadId.get(leadId) || [] : [],
    extractEmbeddedNotesEvents(record.notes_special_customizations),
    extractEmbeddedNotesEvents(linkedLead?.notes_special_customizations),
    extractEmbeddedNotesEvents(linkedOrder?.notes_special_customizations),
  ];

  for (const arr of eventArrays) {
    for (const ev of arr) {
      if (!ev || typeof ev !== 'object') continue;
      pushCandidate(
        ev.event_date ?? ev.event_start_date ?? ev.Event_Date ?? ev.reporting_date ?? ev.Reporting_date ?? ev.start_date ?? ev.eventDate ?? ev.date,
        ev.event_start_time ?? ev.event_time ?? ev.Event_Start_Time ?? ev.reporting_time ?? ev.Reporting_time ?? ev.start_time ?? ev.eventStartTime ?? ev.time
      );
    }
  }

  // 2. Fall back to parent event_date / reporting_date fields when no dated child sub-events exist
  // (prevents stale parent lead.event_date values from polluting updated multi-event records while
  // still capturing all single-event records whose date lives only on parent event_date / Reporting_date)
  if (entries.length === 0) {
    const directTime =
      record.event_time ??
      record.event_start_time ??
      record.reporting_time ??
      linkedOrder?.event_time ??
      linkedOrder?.reporting_time ??
      linkedLead?.event_time;

    pushCandidate(record.effectiveEventDate, directTime);
    pushCandidate(record.event_date, directTime);
    pushCandidate(record.eventDate, directTime);
    pushCandidate(record.Event_Date, directTime);
    pushCandidate(record.event_start_date, directTime);
    pushCandidate(record['Event Date'], directTime);
    pushCandidate(record.reporting_date ?? record.Reporting_date ?? record.reportingDate, directTime);
    pushCandidate(linkedOrder?.event_date, linkedOrder?.event_time ?? directTime);
    pushCandidate(linkedOrder?.Reporting_date ?? linkedOrder?.reporting_date, linkedOrder?.reporting_time ?? directTime);
    pushCandidate(linkedLead?.event_date, linkedLead?.event_time ?? directTime);
    pushCandidate(linkedLead?.Reporting_date ?? linkedLead?.reporting_date, directTime);
    pushCandidate(record.rawOps?.event_date, directTime);
    pushCandidate(record.rawProd?.event_date, directTime);
  }

  return entries;
}

/**
 * Extracts unique normalized event dates (YYYY-MM-DD) for a record in strict
 * ascending chronological order (e.g., ['2026-10-02', '2026-10-03', '2026-10-04']).
 */
export function extractChronologicalEventDateYMDs(
  record: any,
  options?: UpcomingEventSortOptions
): string[] {
  const entries = extractRecordEventDates(record, options);
  if (entries.length === 0) return [];
  const uniqueYmds = Array.from(new Set(entries.map((e) => e.ymd)));
  uniqueYmds.sort((a, b) => a.localeCompare(b));
  return uniqueYmds;
}

/**
 * Sorts an array of sub-events within a Lead or Order row in ascending chronological order
 * (earliest date first: 9 Dec -> 11 Dec), placing undated sub-events at the end
 * while preserving original array order on ties and never mutating event objects or IDs.
 */
export function sortSubEventsChronologically<T = any>(events: T[]): T[] {
  if (!Array.isArray(events) || events.length <= 1) {
    return Array.isArray(events) ? [...events] : [];
  }
  return events
    .map((ev, origIdx) => {
      const obj: any = ev && typeof ev === 'object' ? ev : {};
      const rawDate =
        obj.event_date ??
        obj.event_start_date ??
        obj.Event_Date ??
        obj.reporting_date ??
        obj.Reporting_date ??
        obj.start_date ??
        obj.eventDate ??
        obj.date ??
        '';
      const rawTime =
        obj.event_start_time ??
        obj.event_time ??
        obj.Event_Start_Time ??
        obj.reporting_time ??
        obj.Reporting_time ??
        obj.start_time ??
        obj.eventStartTime ??
        obj.time ??
        '';
      const ymd = normalizeToYMD(rawDate);
      const timeMin = toAscTimeMinutes(parseTimeMinutes(rawTime));
      return { ev, origIdx, ymd, timeMin };
    })
    .sort((a, b) => {
      if (a.ymd && b.ymd) {
        if (a.ymd !== b.ymd) return a.ymd.localeCompare(b.ymd);
        if (a.timeMin !== b.timeMin) return a.timeMin - b.timeMin;
        return a.origIdx - b.origIdx;
      }
      if (a.ymd && !b.ymd) return -1;
      if (!a.ymd && b.ymd) return 1;
      return a.origIdx - b.origIdx;
    })
    .map((item) => item.ev);
}

export interface EffectiveEventSortKey {
  /**
   * 0 = Group A: Upcoming / Today & Future (ymd >= todayYMD) -> earliest upcoming picked, sorted ASC
   * 1 = Group B: Past (all events < todayYMD) -> most recent past picked, sorted DESC
   * 2 = Group C: Null / empty / missing event date -> strictly at bottom
   */
  bucket: 0 | 1 | 2;
  ymd: string | null;
  timeMinutes: number;
}

export function resolveEffectiveEventSortKey(
  record: any,
  options?: UpcomingEventSortOptions
): EffectiveEventSortKey {
  const todayYMD = options?.todayYMD || getLocalTodayYMD();
  const entries = extractRecordEventDates(record, options);

  if (entries.length === 0) {
    return { bucket: 2, ymd: null, timeMinutes: -1 };
  }

  // Group A: Any event on Today or in the Future (>= todayYMD) -> pick EARLIEST upcoming event date
  const upcoming = entries.filter((e) => e.ymd >= todayYMD);
  if (upcoming.length > 0) {
    upcoming.sort((a, b) => {
      if (a.ymd !== b.ymd) return a.ymd < b.ymd ? -1 : 1;
      return toAscTimeMinutes(a.timeMinutes) - toAscTimeMinutes(b.timeMinutes);
    });
    return {
      bucket: 0,
      ymd: upcoming[0].ymd,
      timeMinutes: toAscTimeMinutes(upcoming[0].timeMinutes),
    };
  }

  // Group B: All event dates on the record are in the Past (< todayYMD) -> pick MOST RECENT past event date
  const past = [...entries].sort((a, b) => {
    if (a.ymd !== b.ymd) return a.ymd > b.ymd ? -1 : 1;
    return toDescTimeMinutes(b.timeMinutes) - toDescTimeMinutes(a.timeMinutes);
  });
  return {
    bucket: 1,
    ymd: past[0].ymd,
    timeMinutes: toDescTimeMinutes(past[0].timeMinutes),
  };
}

function extractNumericIdSeq(val: unknown): number {
  if (!val) return -1;
  const s = String(val).trim();
  if (!s || s === '—' || s === '-' || s === 'N/A') return -1;
  const matches = s.match(/\d+/g);
  if (!matches || matches.length === 0) return -1;
  const num = parseInt(matches[matches.length - 1], 10);
  return Number.isNaN(num) ? -1 : num;
}

function compareFallbackIdentity(a: any, b: any): number {
  const ordA = String(a?.order_id || a?.orderId || a?.['Order ID'] || a?.order?.order_id || a?.orderObj?.order_id || a?.rawOrder?.order_id || '').trim();
  const ordB = String(b?.order_id || b?.orderId || b?.['Order ID'] || b?.order?.order_id || b?.orderObj?.order_id || b?.rawOrder?.order_id || '').trim();
  const ordSeqA = extractNumericIdSeq(ordA);
  const ordSeqB = extractNumericIdSeq(ordB);
  if (ordSeqA >= 0 && ordSeqB >= 0 && ordSeqA !== ordSeqB) {
    return ordSeqB - ordSeqA;
  }

  const leadA = String(a?.lead_id || a?.leadId || a?.['Lead ID'] || a?.lead?.lead_id || a?.leadObj?.lead_id || a?.rawLead?.lead_id || '').trim();
  const leadB = String(b?.lead_id || b?.leadId || b?.['Lead ID'] || b?.lead?.lead_id || b?.leadObj?.lead_id || b?.rawLead?.lead_id || '').trim();
  const leadSeqA = extractNumericIdSeq(leadA);
  const leadSeqB = extractNumericIdSeq(leadB);
  if (leadSeqA >= 0 && leadSeqB >= 0 && leadSeqA !== leadSeqB) {
    return leadSeqB - leadSeqA;
  }

  const createdA = normalizeToYMD(a?.created_at || a?.created_date || a?.['Created Date']);
  const createdB = normalizeToYMD(b?.created_at || b?.created_date || b?.['Created Date']);
  if (createdA && createdB && createdA !== createdB) {
    return createdB.localeCompare(createdA);
  }
  if (createdA && !createdB) return -1;
  if (!createdA && createdB) return 1;

  const idStrA = ordA || leadA || String(a?.id || '');
  const idStrB = ordB || leadB || String(b?.id || '');
  return idStrB.localeCompare(idStrA, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * Nearest-upcoming-first 3-group comparator for Order and Lead rows:
 * - Group A (bucket 0, event_date >= Today): Pick earliest upcoming event date on record, sort ASCENDING (Today -> Tomorrow -> Future).
 * - Group B (bucket 1, all events < Today): Pick most recent past event date on record, sort DESCENDING (yesterday -> older) below Group A.
 * - Group C (bucket 2, no event date / null): Always place strictly at the bottom.
 */
export function compareByUpcomingEventDate(
  a: any,
  b: any,
  options?: UpcomingEventSortOptions
): number {
  const keyA = resolveEffectiveEventSortKey(a, options);
  const keyB = resolveEffectiveEventSortKey(b, options);

  if (keyA.bucket !== keyB.bucket) {
    return keyA.bucket - keyB.bucket;
  }

  if (keyA.bucket === 0 && keyA.ymd && keyB.ymd) {
    if (keyA.ymd !== keyB.ymd) {
      return keyA.ymd < keyB.ymd ? -1 : 1;
    }
    if (keyA.timeMinutes !== keyB.timeMinutes) {
      return keyA.timeMinutes - keyB.timeMinutes;
    }
  } else if (keyA.bucket === 1 && keyA.ymd && keyB.ymd) {
    if (keyA.ymd !== keyB.ymd) {
      return keyA.ymd > keyB.ymd ? -1 : 1;
    }
    if (keyA.timeMinutes !== keyB.timeMinutes) {
      return keyB.timeMinutes - keyA.timeMinutes;
    }
  }

  return compareFallbackIdentity(a, b);
}

/**
 * Explicit Event Date comparator:
 * - Always keeps null/empty event dates strictly at the bottom in ALL modes!
 * - 'upcoming': Group A nearest upcoming (>= Today) ASC, Group B past (< Today) DESC, Group C null/empty at bottom.
 * - 'asc' ("Oldest Event Date on Top"): uses the EARLIEST event date in multi-event records and sorts pure ascending oldest-to-newest.
 * - 'desc': uses the LATEST event date in multi-event records and sorts pure descending newest-to-oldest.
 */
export function compareByEventDateColumnMode(
  a: any,
  b: any,
  mode: 'upcoming' | 'asc' | 'desc' = 'upcoming',
  options?: UpcomingEventSortOptions
): number {
  if (mode === 'upcoming') {
    return compareByUpcomingEventDate(a, b, options);
  }

  const entriesA = extractRecordEventDates(a, options);
  const entriesB = extractRecordEventDates(b, options);
  const hasA = entriesA.length > 0;
  const hasB = entriesB.length > 0;

  // Null / empty event dates ALWAYS go to the bottom regardless of sort direction
  if (!hasA && !hasB) return compareFallbackIdentity(a, b);
  if (hasA && !hasB) return -1;
  if (!hasA && hasB) return 1;

  const sortedA = [...entriesA].sort((x, y) =>
    mode === 'asc'
      ? x.ymd !== y.ymd
        ? x.ymd.localeCompare(y.ymd)
        : toAscTimeMinutes(x.timeMinutes) - toAscTimeMinutes(y.timeMinutes)
      : x.ymd !== y.ymd
      ? y.ymd.localeCompare(x.ymd)
      : toDescTimeMinutes(y.timeMinutes) - toDescTimeMinutes(x.timeMinutes)
  );
  const sortedB = [...entriesB].sort((x, y) =>
    mode === 'asc'
      ? x.ymd !== y.ymd
        ? x.ymd.localeCompare(y.ymd)
        : toAscTimeMinutes(x.timeMinutes) - toAscTimeMinutes(y.timeMinutes)
      : x.ymd !== y.ymd
      ? y.ymd.localeCompare(x.ymd)
      : toDescTimeMinutes(y.timeMinutes) - toDescTimeMinutes(x.timeMinutes)
  );

  const pickA = sortedA[0];
  const pickB = sortedB[0];
  if (pickA.ymd !== pickB.ymd) {
    return mode === 'asc'
      ? pickA.ymd.localeCompare(pickB.ymd)
      : pickB.ymd.localeCompare(pickA.ymd);
  }

  const timeA = mode === 'asc' ? toAscTimeMinutes(pickA.timeMinutes) : toDescTimeMinutes(pickA.timeMinutes);
  const timeB = mode === 'asc' ? toAscTimeMinutes(pickB.timeMinutes) : toDescTimeMinutes(pickB.timeMinutes);
  if (timeA !== timeB) {
    return mode === 'asc' ? timeA - timeB : timeB - timeA;
  }

  return compareFallbackIdentity(a, b);
}

/**
 * Comparator for Leads, Orders, Assign Crew popups, and toolbar "SORT RECORDS":
 * - Default ('latest' / 'upcoming'): Nearest upcoming event first (Today -> Tomorrow -> Future ASC, then Past DESC, then empty/null at bottom).
 * - 'oldest' ("Oldest Event Date on Top"): Descending date order from newest/most recent down to oldest (using most recent event date on multi-event records), with empty/null at bottom.
 */
export function compareRecordsByEventDateOrder(
  a: any,
  b: any,
  order: 'latest' | 'oldest' | 'upcoming' = 'latest',
  options?: UpcomingEventSortOptions
): number {
  if (order === 'oldest') {
    return compareByEventDateColumnMode(a, b, 'desc', options);
  }
  return compareByUpcomingEventDate(a, b, options);
}

/**
 * Sorts an array of Lead or Order records according to default nearest-upcoming-first ('latest' / 'upcoming')
 * or descending newest-to-oldest ('oldest'), keeping null/empty event dates at the bottom.
 */
export function sortRecordsByEventDateOrder<T>(
  records: T[],
  order: 'latest' | 'oldest' | 'upcoming' = 'latest',
  options?: UpcomingEventSortOptions
): T[] {
  if (!Array.isArray(records) || records.length <= 1) {
    return Array.isArray(records) ? [...records] : [];
  }
  return [...records].sort((a, b) => compareRecordsByEventDateOrder(a, b, order, options));
}

/**
 * Returns a new array of Order or Lead records sorted with earliest upcoming event date
 * at the top and null/empty event dates at the bottom.
 */
export function sortRecordsByUpcomingEventDate<T>(
  records: T[],
  options?: UpcomingEventSortOptions
): T[] {
  if (!Array.isArray(records) || records.length <= 1) {
    return Array.isArray(records) ? [...records] : [];
  }
  const todayYMD = options?.todayYMD || getLocalTodayYMD();
  const mergedOptions: UpcomingEventSortOptions = { ...options, todayYMD };
  return [...records].sort((a, b) => compareByUpcomingEventDate(a, b, mergedOptions));
}

/**
 * Builds lookup maps from orders, leads, and lead_events arrays so server and client
 * resolve multi-event and cross-linked event dates identically in O(N).
 */
export function buildEventSortLookupContext(params: {
  orders?: any[];
  leads?: any[];
  leadEvents?: any[];
  todayYMD?: string;
}): UpcomingEventSortOptions {
  const ordersByLeadId = new Map<string, any>();
  const ordersByOrderId = new Map<string, any>();
  for (const o of params.orders || []) {
    const lid = String(o?.lead_id || '').trim();
    if (lid && !ordersByLeadId.has(lid)) {
      ordersByLeadId.set(lid, o);
    }
    const oid = String(o?.order_id || '').trim();
    if (oid && !ordersByOrderId.has(oid)) {
      ordersByOrderId.set(oid, o);
    }
  }

  const leadsByLeadId = new Map<string, any>();
  const leadsByOrderId = new Map<string, any>();
  for (const l of params.leads || []) {
    const lid = String(l?.lead_id || '').trim();
    if (lid && !leadsByLeadId.has(lid)) {
      leadsByLeadId.set(lid, l);
    }
    const oid = String(l?.order_id || '').trim();
    if (oid && !leadsByOrderId.has(oid)) {
      leadsByOrderId.set(oid, l);
    }
  }

  const eventsByLeadId = new Map<string, any[]>();
  const eventsByOrderId = new Map<string, any[]>();
  for (const ev of params.leadEvents || []) {
    if (!ev) continue;
    const lid = String(ev.lead_id || '').trim();
    if (lid) {
      const list = eventsByLeadId.get(lid);
      if (list) list.push(ev);
      else eventsByLeadId.set(lid, [ev]);
    }
    const oid = String(ev.order_id || '').trim();
    if (oid) {
      const list = eventsByOrderId.get(oid);
      if (list) list.push(ev);
      else eventsByOrderId.set(oid, [ev]);
    }
  }

  return {
    todayYMD: params.todayYMD || getLocalTodayYMD(),
    ordersByLeadId,
    ordersByOrderId,
    leadsByLeadId,
    leadsByOrderId,
    eventsByLeadId,
    eventsByOrderId,
  };
}
