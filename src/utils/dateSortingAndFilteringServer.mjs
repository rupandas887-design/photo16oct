const MONTH_NAME_TO_NUM = {
  jan: "01",
  january: "01",
  feb: "02",
  february: "02",
  mar: "03",
  march: "03",
  apr: "04",
  april: "04",
  may: "05",
  jun: "06",
  june: "06",
  jul: "07",
  july: "07",
  aug: "08",
  august: "08",
  sep: "09",
  sept: "09",
  september: "09",
  oct: "10",
  october: "10",
  nov: "11",
  november: "11",
  dec: "12",
  december: "12"
};
const EMPTY_DATE_TOKENS = /* @__PURE__ */ new Set([
  "",
  "-",
  "\u2014",
  "\u2013",
  "n/a",
  "na",
  "null",
  "undefined",
  "tbd",
  "pending",
  "not set",
  "unassigned",
  "invalid date",
  "none"
]);
const LEAD_EVENTS_START_MARKER = "<!--LEAD_EVENTS_JSON_START-->";
const LEAD_EVENTS_END_MARKER = "<!--LEAD_EVENTS_JSON_END-->";
function isValidCalendarYMD(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1900 || year > 2100) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > 31) return false;
  const check = new Date(year, month - 1, day);
  return check.getFullYear() === year && check.getMonth() === month - 1 && check.getDate() === day;
}
function formatPartsYMD(year, month, day) {
  if (!isValidCalendarYMD(year, month, day)) return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
function getLocalTodayYMD(refDate = /* @__PURE__ */ new Date()) {
  const y = refDate.getFullYear();
  const m = String(refDate.getMonth() + 1).padStart(2, "0");
  const d = String(refDate.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
function getCurrentMonthRangeYMD(refDate = /* @__PURE__ */ new Date()) {
  const year = refDate.getFullYear();
  const month = refDate.getMonth();
  const first = new Date(year, month, 1);
  const last = new Date(year, month + 1, 0);
  return {
    start: getLocalTodayYMD(first),
    end: getLocalTodayYMD(last)
  };
}
function normalizeToYMD(input) {
  if (input === null || input === void 0) return null;
  if (input instanceof Date) {
    if (isNaN(input.getTime())) return null;
    return formatPartsYMD(input.getFullYear(), input.getMonth() + 1, input.getDate());
  }
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input <= 0) return null;
    const d = new Date(input);
    if (isNaN(d.getTime())) return null;
    return formatPartsYMD(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  const raw = String(input).trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (EMPTY_DATE_TOKENS.has(lower) || lower.includes("unassigned")) {
    return null;
  }
  const ymdLead = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:$|[\sT,])/);
  if (ymdLead) {
    const year = parseInt(ymdLead[1], 10);
    const month = parseInt(ymdLead[2], 10);
    const day = parseInt(ymdLead[3], 10);
    const formatted = formatPartsYMD(year, month, day);
    if (formatted) return formatted;
  }
  const dMmmY = raw.match(/^(\d{1,2})[\s\-/. ,]+([a-zA-Z]{3,9})[\s\-/. ,]+(\d{2,4})(?:$|[\sT,])/);
  if (dMmmY) {
    const day = parseInt(dMmmY[1], 10);
    const mKey = dMmmY[2].toLowerCase();
    const mStr = MONTH_NAME_TO_NUM[mKey] || MONTH_NAME_TO_NUM[mKey.slice(0, 3)];
    if (mStr) {
      let year = parseInt(dMmmY[3], 10);
      if (dMmmY[3].length === 2) {
        year += year >= 70 ? 1900 : 2e3;
      }
      const formatted = formatPartsYMD(year, parseInt(mStr, 10), day);
      if (formatted) return formatted;
    }
  }
  const mmmDY = raw.match(/^([a-zA-Z]{3,9})[\s\-/.]+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{2,4})(?:$|[\sT,])/);
  if (mmmDY) {
    const mKey = mmmDY[1].toLowerCase();
    const mStr = MONTH_NAME_TO_NUM[mKey] || MONTH_NAME_TO_NUM[mKey.slice(0, 3)];
    const day = parseInt(mmmDY[2], 10);
    if (mStr) {
      let year = parseInt(mmmDY[3], 10);
      if (mmmDY[3].length === 2) {
        year += year >= 70 ? 1900 : 2e3;
      }
      const formatted = formatPartsYMD(year, parseInt(mStr, 10), day);
      if (formatted) return formatted;
    }
  }
  const dmy = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})(?:$|[\sT,])/);
  if (dmy) {
    const p1 = parseInt(dmy[1], 10);
    const p2 = parseInt(dmy[2], 10);
    let year = parseInt(dmy[3], 10);
    if (dmy[3].length === 2) {
      year += year >= 70 ? 1900 : 2e3;
    }
    const asDMY = formatPartsYMD(year, p2, p1);
    if (asDMY) return asDMY;
    const asMDY = formatPartsYMD(year, p1, p2);
    if (asMDY) return asMDY;
  }
  const parsed = new Date(raw);
  if (!isNaN(parsed.getTime())) {
    return formatPartsYMD(parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate());
  }
  return null;
}
function normalizeDateRangeBounds(startInput, endInput) {
  const s = normalizeToYMD(startInput);
  const e = normalizeToYMD(endInput);
  if (s && e && s > e) {
    return { start: e, end: s };
  }
  return { start: s, end: e };
}
function isWithinInclusiveDateRange(dateInput, startInput, endInput) {
  const { start, end } = normalizeDateRangeBounds(startInput, endInput);
  if (!start && !end) return true;
  const target = normalizeToYMD(dateInput);
  if (!target) return false;
  if (start && target < start) return false;
  if (end && target > end) return false;
  return true;
}
function doesAnyDateMatchInclusiveRange(dateInputs, startInput, endInput) {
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
function parseTimeMinutes(timeVal) {
  if (!timeVal) return -1;
  const s = String(timeVal).trim();
  if (!s) return -1;
  const ampmMatch = s.match(/^(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*(AM|PM|am|pm)$/);
  if (ampmMatch) {
    let h = parseInt(ampmMatch[1], 10);
    const m = ampmMatch[2] ? parseInt(ampmMatch[2], 10) : 0;
    const mer = ampmMatch[3].toUpperCase();
    if (mer === "PM" && h < 12) h += 12;
    if (mer === "AM" && h === 12) h = 0;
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
function toAscTimeMinutes(timeMinutes) {
  return timeMinutes >= 0 ? timeMinutes : 9999;
}
function toDescTimeMinutes(timeMinutes) {
  return timeMinutes >= 0 ? timeMinutes : -1;
}
const LEAD_EVENTS_ALT_DELIMITER = "---EVENTS_JSON---";
function extractEmbeddedNotesEvents(notesStr) {
  if (!notesStr || typeof notesStr !== "string") return [];
  if (notesStr.includes(LEAD_EVENTS_ALT_DELIMITER)) {
    const parts = notesStr.split(LEAD_EVENTS_ALT_DELIMITER);
    const jsonPart = (parts[1] || "").trim();
    if (jsonPart) {
      try {
        const endBracket = jsonPart.lastIndexOf("]");
        const candidate = endBracket >= 0 ? jsonPart.slice(0, endBracket + 1) : jsonPart;
        const parsed = JSON.parse(candidate);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch {
      }
    }
  }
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
function parseEventsArrayField(rawEvents) {
  if (!rawEvents) return [];
  if (Array.isArray(rawEvents)) return rawEvents;
  if (typeof rawEvents === "string") {
    const trimmed = rawEvents.trim();
    if (trimmed.startsWith("[")) {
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
function extractRecordEventDates(record, options) {
  if (!record || typeof record !== "object") return [];
  const entries = [];
  const seen = /* @__PURE__ */ new Set();
  const pushSingleCandidate = (dateVal, timeVal) => {
    const ymd = normalizeToYMD(dateVal);
    if (!ymd) return;
    const timeMinutes = parseTimeMinutes(timeVal);
    if (timeMinutes < 0) {
      if (entries.some((e) => e.ymd === ymd)) return;
    } else {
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
  const pushCandidate = (dateVal, timeVal) => {
    if (typeof dateVal === "string") {
      if (dateVal.includes("|")) {
        for (const part of dateVal.split("|")) {
          pushCandidate(part.trim(), timeVal);
        }
        return;
      }
      if (dateVal.includes(",")) {
        const parts = dateVal.split(",").map((p) => p.trim()).filter(Boolean);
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
    record.lead_id || record.leadId || record["Lead ID"] || record.lead?.lead_id || record.leadObj?.lead_id || record.rawLead?.lead_id || record.order?.lead_id || record.orderObj?.lead_id || record.rawOrder?.lead_id || ""
  ).trim();
  const orderId = String(
    record.order_id || record.orderId || record["Order ID"] || (typeof record.orders === "string" ? record.orders : "") || record.order?.order_id || record.orderObj?.order_id || record.rawOrder?.order_id || record.lead?.order_id || record.leadObj?.order_id || record.rawLead?.order_id || ""
  ).trim();
  const linkedOrder = record.order || record.orderObj || record.rawOrder || (orderId && options?.ordersByOrderId ? options.ordersByOrderId.get(orderId) : void 0) || (leadId && options?.ordersByLeadId ? options.ordersByLeadId.get(leadId) : void 0);
  const linkedLead = record.lead || record.leadObj || record.rawLead || (leadId && options?.leadsByLeadId ? options.leadsByLeadId.get(leadId) : void 0) || (orderId && options?.leadsByOrderId ? options.leadsByOrderId.get(orderId) : void 0);
  const eventArrays = [
    parseEventsArrayField(record.matchingEvents),
    parseEventsArrayField(record.events),
    parseEventsArrayField(record.lead_events),
    parseEventsArrayField(linkedOrder?.events),
    parseEventsArrayField(linkedOrder?.lead_events),
    parseEventsArrayField(linkedLead?.events),
    parseEventsArrayField(linkedLead?.lead_events),
    orderId && options?.eventsByOrderId ? options.eventsByOrderId.get(orderId) || [] : [],
    leadId && options?.eventsByLeadId ? options.eventsByLeadId.get(leadId) || [] : [],
    extractEmbeddedNotesEvents(record.notes_special_customizations),
    extractEmbeddedNotesEvents(linkedLead?.notes_special_customizations),
    extractEmbeddedNotesEvents(linkedOrder?.notes_special_customizations)
  ];
  for (const arr of eventArrays) {
    for (const ev of arr) {
      if (!ev || typeof ev !== "object") continue;
      pushCandidate(
        ev.event_date ?? ev.event_start_date ?? ev.Event_Date ?? ev.reporting_date ?? ev.Reporting_date ?? ev.start_date ?? ev.eventDate ?? ev.date,
        ev.event_start_time ?? ev.event_time ?? ev.Event_Start_Time ?? ev.reporting_time ?? ev.Reporting_time ?? ev.start_time ?? ev.eventStartTime ?? ev.time
      );
    }
  }
  if (entries.length === 0) {
    const directTime = record.event_time ?? record.event_start_time ?? record.reporting_time ?? linkedOrder?.event_time ?? linkedOrder?.reporting_time ?? linkedLead?.event_time;
    pushCandidate(record.effectiveEventDate, directTime);
    pushCandidate(record.event_date, directTime);
    pushCandidate(record.eventDate, directTime);
    pushCandidate(record.Event_Date, directTime);
    pushCandidate(record.event_start_date, directTime);
    pushCandidate(record["Event Date"], directTime);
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
function extractChronologicalEventDateYMDs(record, options) {
  const entries = extractRecordEventDates(record, options);
  if (entries.length === 0) return [];
  const uniqueYmds = Array.from(new Set(entries.map((e) => e.ymd)));
  uniqueYmds.sort((a, b) => a.localeCompare(b));
  return uniqueYmds;
}
function sortSubEventsChronologically(events) {
  if (!Array.isArray(events) || events.length <= 1) {
    return Array.isArray(events) ? [...events] : [];
  }
  return events.map((ev, origIdx) => {
    const obj = ev && typeof ev === "object" ? ev : {};
    const rawDate = obj.event_date ?? obj.event_start_date ?? obj.Event_Date ?? obj.reporting_date ?? obj.Reporting_date ?? obj.start_date ?? obj.eventDate ?? obj.date ?? "";
    const rawTime = obj.event_start_time ?? obj.event_time ?? obj.Event_Start_Time ?? obj.reporting_time ?? obj.Reporting_time ?? obj.start_time ?? obj.eventStartTime ?? obj.time ?? "";
    const ymd = normalizeToYMD(rawDate);
    const timeMin = toAscTimeMinutes(parseTimeMinutes(rawTime));
    return { ev, origIdx, ymd, timeMin };
  }).sort((a, b) => {
    if (a.ymd && b.ymd) {
      if (a.ymd !== b.ymd) return a.ymd.localeCompare(b.ymd);
      if (a.timeMin !== b.timeMin) return a.timeMin - b.timeMin;
      return a.origIdx - b.origIdx;
    }
    if (a.ymd && !b.ymd) return -1;
    if (!a.ymd && b.ymd) return 1;
    return a.origIdx - b.origIdx;
  }).map((item) => item.ev);
}
function resolveEffectiveEventSortKey(record, options) {
  const todayYMD = options?.todayYMD || getLocalTodayYMD();
  const entries = extractRecordEventDates(record, options);
  if (entries.length === 0) {
    return { bucket: 2, ymd: null, timeMinutes: -1 };
  }
  const upcoming = entries.filter((e) => e.ymd >= todayYMD);
  if (upcoming.length > 0) {
    upcoming.sort((a, b) => {
      if (a.ymd !== b.ymd) return a.ymd < b.ymd ? -1 : 1;
      return toAscTimeMinutes(a.timeMinutes) - toAscTimeMinutes(b.timeMinutes);
    });
    return {
      bucket: 0,
      ymd: upcoming[0].ymd,
      timeMinutes: toAscTimeMinutes(upcoming[0].timeMinutes)
    };
  }
  const past = [...entries].sort((a, b) => {
    if (a.ymd !== b.ymd) return a.ymd > b.ymd ? -1 : 1;
    return toDescTimeMinutes(b.timeMinutes) - toDescTimeMinutes(a.timeMinutes);
  });
  return {
    bucket: 1,
    ymd: past[0].ymd,
    timeMinutes: toDescTimeMinutes(past[0].timeMinutes)
  };
}
function extractNumericIdSeq(val) {
  if (!val) return -1;
  const s = String(val).trim();
  if (!s || s === "\u2014" || s === "-" || s === "N/A") return -1;
  const matches = s.match(/\d+/g);
  if (!matches || matches.length === 0) return -1;
  const num = parseInt(matches[matches.length - 1], 10);
  return Number.isNaN(num) ? -1 : num;
}
function compareFallbackIdentity(a, b) {
  const ordA = String(a?.order_id || a?.orderId || a?.["Order ID"] || a?.order?.order_id || a?.orderObj?.order_id || a?.rawOrder?.order_id || "").trim();
  const ordB = String(b?.order_id || b?.orderId || b?.["Order ID"] || b?.order?.order_id || b?.orderObj?.order_id || b?.rawOrder?.order_id || "").trim();
  const ordSeqA = extractNumericIdSeq(ordA);
  const ordSeqB = extractNumericIdSeq(ordB);
  if (ordSeqA >= 0 && ordSeqB >= 0 && ordSeqA !== ordSeqB) {
    return ordSeqB - ordSeqA;
  }
  const leadA = String(a?.lead_id || a?.leadId || a?.["Lead ID"] || a?.lead?.lead_id || a?.leadObj?.lead_id || a?.rawLead?.lead_id || "").trim();
  const leadB = String(b?.lead_id || b?.leadId || b?.["Lead ID"] || b?.lead?.lead_id || b?.leadObj?.lead_id || b?.rawLead?.lead_id || "").trim();
  const leadSeqA = extractNumericIdSeq(leadA);
  const leadSeqB = extractNumericIdSeq(leadB);
  if (leadSeqA >= 0 && leadSeqB >= 0 && leadSeqA !== leadSeqB) {
    return leadSeqB - leadSeqA;
  }
  const createdA = normalizeToYMD(a?.created_at || a?.created_date || a?.["Created Date"]);
  const createdB = normalizeToYMD(b?.created_at || b?.created_date || b?.["Created Date"]);
  if (createdA && createdB && createdA !== createdB) {
    return createdB.localeCompare(createdA);
  }
  if (createdA && !createdB) return -1;
  if (!createdA && createdB) return 1;
  const idStrA = ordA || leadA || String(a?.id || "");
  const idStrB = ordB || leadB || String(b?.id || "");
  return idStrB.localeCompare(idStrA, void 0, { numeric: true, sensitivity: "base" });
}
function compareByUpcomingEventDate(a, b, options) {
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
function compareByEventDateColumnMode(a, b, mode = "upcoming", options) {
  if (mode === "upcoming") {
    return compareByUpcomingEventDate(a, b, options);
  }
  const entriesA = extractRecordEventDates(a, options);
  const entriesB = extractRecordEventDates(b, options);
  const hasA = entriesA.length > 0;
  const hasB = entriesB.length > 0;
  if (!hasA && !hasB) return compareFallbackIdentity(a, b);
  if (hasA && !hasB) return -1;
  if (!hasA && hasB) return 1;
  const sortedA = [...entriesA].sort(
    (x, y) => mode === "asc" ? x.ymd !== y.ymd ? x.ymd.localeCompare(y.ymd) : toAscTimeMinutes(x.timeMinutes) - toAscTimeMinutes(y.timeMinutes) : x.ymd !== y.ymd ? y.ymd.localeCompare(x.ymd) : toDescTimeMinutes(y.timeMinutes) - toDescTimeMinutes(x.timeMinutes)
  );
  const sortedB = [...entriesB].sort(
    (x, y) => mode === "asc" ? x.ymd !== y.ymd ? x.ymd.localeCompare(y.ymd) : toAscTimeMinutes(x.timeMinutes) - toAscTimeMinutes(y.timeMinutes) : x.ymd !== y.ymd ? y.ymd.localeCompare(x.ymd) : toDescTimeMinutes(y.timeMinutes) - toDescTimeMinutes(x.timeMinutes)
  );
  const pickA = sortedA[0];
  const pickB = sortedB[0];
  if (pickA.ymd !== pickB.ymd) {
    return mode === "asc" ? pickA.ymd.localeCompare(pickB.ymd) : pickB.ymd.localeCompare(pickA.ymd);
  }
  const timeA = mode === "asc" ? toAscTimeMinutes(pickA.timeMinutes) : toDescTimeMinutes(pickA.timeMinutes);
  const timeB = mode === "asc" ? toAscTimeMinutes(pickB.timeMinutes) : toDescTimeMinutes(pickB.timeMinutes);
  if (timeA !== timeB) {
    return mode === "asc" ? timeA - timeB : timeB - timeA;
  }
  return compareFallbackIdentity(a, b);
}
function compareRecordsByEventDateOrder(a, b, order = "latest", options) {
  if (order === "oldest") {
    return compareByEventDateColumnMode(a, b, "desc", options);
  }
  return compareByUpcomingEventDate(a, b, options);
}
function sortRecordsByEventDateOrder(records, order = "latest", options) {
  if (!Array.isArray(records) || records.length <= 1) {
    return Array.isArray(records) ? [...records] : [];
  }
  return [...records].sort((a, b) => compareRecordsByEventDateOrder(a, b, order, options));
}
function sortRecordsByUpcomingEventDate(records, options) {
  if (!Array.isArray(records) || records.length <= 1) {
    return Array.isArray(records) ? [...records] : [];
  }
  const todayYMD = options?.todayYMD || getLocalTodayYMD();
  const mergedOptions = { ...options, todayYMD };
  return [...records].sort((a, b) => compareByUpcomingEventDate(a, b, mergedOptions));
}
function buildEventSortLookupContext(params) {
  const ordersByLeadId = /* @__PURE__ */ new Map();
  const ordersByOrderId = /* @__PURE__ */ new Map();
  for (const o of params.orders || []) {
    const lid = String(o?.lead_id || "").trim();
    if (lid && !ordersByLeadId.has(lid)) {
      ordersByLeadId.set(lid, o);
    }
    const oid = String(o?.order_id || "").trim();
    if (oid && !ordersByOrderId.has(oid)) {
      ordersByOrderId.set(oid, o);
    }
  }
  const leadsByLeadId = /* @__PURE__ */ new Map();
  const leadsByOrderId = /* @__PURE__ */ new Map();
  for (const l of params.leads || []) {
    const lid = String(l?.lead_id || "").trim();
    if (lid && !leadsByLeadId.has(lid)) {
      leadsByLeadId.set(lid, l);
    }
    const oid = String(l?.order_id || "").trim();
    if (oid && !leadsByOrderId.has(oid)) {
      leadsByOrderId.set(oid, l);
    }
  }
  const eventsByLeadId = /* @__PURE__ */ new Map();
  const eventsByOrderId = /* @__PURE__ */ new Map();
  for (const ev of params.leadEvents || []) {
    if (!ev) continue;
    const lid = String(ev.lead_id || "").trim();
    if (lid) {
      const list = eventsByLeadId.get(lid);
      if (list) list.push(ev);
      else eventsByLeadId.set(lid, [ev]);
    }
    const oid = String(ev.order_id || "").trim();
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
    eventsByOrderId
  };
}
export {
  buildEventSortLookupContext,
  compareByEventDateColumnMode,
  compareByUpcomingEventDate,
  compareRecordsByEventDateOrder,
  doesAnyDateMatchInclusiveRange,
  extractChronologicalEventDateYMDs,
  extractRecordEventDates,
  getCurrentMonthRangeYMD,
  getLocalTodayYMD,
  isWithinInclusiveDateRange,
  normalizeDateRangeBounds,
  normalizeToYMD,
  resolveEffectiveEventSortKey,
  sortRecordsByEventDateOrder,
  sortRecordsByUpcomingEventDate,
  sortSubEventsChronologically
};
