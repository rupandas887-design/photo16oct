import { supabaseClient } from '../../supabaseClient';
import { formatDateDDMMYY, formatTime12Hour, resolveStorageUrl } from '../../utils';

export type UploadStageType = 'equipment_received' | 'event_start' | 'event_end';

export interface EventProofImage {
  id: string;
  url: string;
  title: string;
  uploadType: UploadStageType;
  uploadedDate: string;
  uploadedTime: string;
  rawTimestamp?: string;
}

export interface CategorizedProofsResult {
  equipmentReceivedProofs: EventProofImage[];
  eventStartProofs: EventProofImage[];
  eventEndProofs: EventProofImage[];
  allProofs: EventProofImage[];
}

export interface OperationsReportEvent {
  key: string;
  assignmentId: string;
  orderId: string;
  leadId: string;
  eventId: string;
  eventName?: string;
  customerName: string;
  customerMobile: string;
  eventCategory: string;
  reportingDate: string;
  rawReportingDate: string;
  reportingTime: string;
  rawReportingTime: string;
  proofs: EventProofImage[];
  equipmentReceivedProofs: EventProofImage[];
  eventStartProofs: EventProofImage[];
  eventEndProofs: EventProofImage[];
  isCompleted: boolean;
  eventCompleteDate: string;
  currentStatus: string;
  venue: string;
  staffName?: string;
  staffId?: string;
  staffRole?: string;
  staffMobile?: string;
  isMultiEvent?: boolean;
}

export interface StaffEventDataset {
  staffAssignments: any[];
  leadEvents: any[];
  orders: any[];
  leads: any[];
  operations: any[];
  leadEquipmentHistory: any[];
}

export interface StaffIdentifierProfile {
  ids: Set<string>;
  name: string;
  mobiles: Set<string>;
}

const PAGINATION_PAGE_SIZE = 1000;
const PAGINATION_MAX_ROWS = 50000;

/** Remove zero-width / BOM characters and trim whitespace */
export const stripInvisibleChars = (val?: string | number | null): string => {
  if (val === null || val === undefined) return '';
  return String(val).replace(/[\uFEFF\u200B-\u200D\u2060]/g, '').trim();
};

/** Normalize staff name for deterministic equality checks */
export const normalizeStaffName = (val?: string | null): string => {
  return stripInvisibleChars(val).toLowerCase().replace(/\s+/g, ' ');
};

/** Normalize phone number to last 10 digits */
export const normalizeMobile10 = (val?: string | number | null): string => {
  const digits = stripInvisibleChars(val).replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
};

/** Expand a staff_id into all canonical forms (UUID, STF-xxx, 55555555-... synthetic UUID) */
export const expandCanonicalStaffId = (rawId?: string | null): string[] => {
  const clean = stripInvisibleChars(rawId).toLowerCase();
  if (!clean || clean === 'null' || clean === 'undefined' || clean === 'unassigned' || clean === 'stf-temp') {
    return [];
  }

  const results = new Set<string>([clean]);

  if (clean.startsWith('stf-')) {
    const suffix = clean.slice(4).replace(/\D/g, '');
    if (suffix) {
      const num = parseInt(suffix, 10);
      if (!Number.isNaN(num)) {
        results.add(`stf-${num}`);
        results.add(`stf-${String(num).padStart(3, '0')}`);
        results.add(`55555555-5555-5555-5555-${String(num).padStart(12, '0')}`);
      }
    }
  } else if (clean.startsWith('55555555-5555-5555-5555-')) {
    const suffix = clean.replace('55555555-5555-5555-5555-', '');
    if (suffix && suffix !== '999999999999' && /^\d+$/.test(suffix)) {
      const num = parseInt(suffix, 10);
      if (!Number.isNaN(num)) {
        results.add(`stf-${num}`);
        results.add(`stf-${String(num).padStart(3, '0')}`);
      }
    }
  }

  return Array.from(results);
};

/** Extract auth_user_id from staff notes JSON if present */
const extractAuthUserIdFromNotes = (notes?: any): string => {
  if (!notes) return '';
  if (typeof notes === 'object' && notes.auth_user_id) {
    return stripInvisibleChars(notes.auth_user_id);
  }
  if (typeof notes === 'string' && notes.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(notes);
      if (parsed && typeof parsed === 'object' && parsed.auth_user_id) {
        return stripInvisibleChars(parsed.auth_user_id);
      }
    } catch (_) {}
  }
  return '';
};

/** Build canonical identifier profile for a staff member */
export const buildStaffIdentifierProfile = (staffMember: any): StaffIdentifierProfile => {
  const ids = new Set<string>();
  if (staffMember && typeof staffMember === 'object') {
    const rawCandidates = [
      staffMember.staff_id,
      staffMember.id,
      staffMember.auth_user_id,
      extractAuthUserIdFromNotes(staffMember.notes)
    ];
    rawCandidates.forEach((cid) => {
      expandCanonicalStaffId(cid).forEach((expanded) => ids.add(expanded));
    });
  }

  const mobiles = new Set<string>();
  const m1 = normalizeMobile10(staffMember?.mobile);
  const m2 = normalizeMobile10(staffMember?.whatsapp_number);
  if (m1) mobiles.add(m1);
  if (m2) mobiles.add(m2);

  return {
    ids,
    name: normalizeStaffName(staffMember?.name),
    mobiles
  };
};

/**
 * Match an assignment/event candidate against a target staff member:
 * 1. If the candidate has an explicit staffId and the staff member has canonical IDs,
 *    require a canonical ID match (prevents cross-matching staff with similar names).
 * 2. When candidate staffId is absent (legacy name/mobile assignments on events or operations),
 *    match by exact 10-digit mobile or exact normalized name.
 */
export const doesCandidateMatchStaff = (
  staffOrProfile: any,
  candidate: {
    staffId?: string | null;
    staffName?: string | null;
    staffMobile?: string | number | null;
  }
): boolean => {
  if (!staffOrProfile) return false;
  const profile: StaffIdentifierProfile =
    staffOrProfile.ids instanceof Set
      ? (staffOrProfile as StaffIdentifierProfile)
      : buildStaffIdentifierProfile(staffOrProfile);

  const candidateIds = expandCanonicalStaffId(candidate.staffId);
  if (candidateIds.length > 0 && profile.ids.size > 0) {
    return candidateIds.some((cid) => profile.ids.has(cid));
  }

  const candMobile = normalizeMobile10(candidate.staffMobile);
  if (candMobile && profile.mobiles.has(candMobile)) {
    return true;
  }

  const candName = normalizeStaffName(candidate.staffName);
  if (!candName || candName === 'unassigned' || candName === 'staff') {
    return false;
  }
  if (profile.name && candName === profile.name) {
    return true;
  }

  return false;
};

/**
 * Fetch all rows of a Supabase table using 1,000-row range pagination
 * so tables exceeding 1,000 rows are never truncated by PostgREST's default limit.
 */
export async function fetchPaginatedTableRows(
  table: string,
  options?: {
    orderColumn?: string;
    ascending?: boolean;
    eqColumn?: string;
    eqValue?: string;
  }
): Promise<{ rows: any[]; ok: boolean }> {
  if (!supabaseClient) {
    return { rows: [], ok: false };
  }

  const allRows: any[] = [];
  let offset = 0;

  while (offset < PAGINATION_MAX_ROWS) {
    let batch: any[] | null = null;
    let lastError: any = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        let query = supabaseClient.from(table).select('*');
        if (options?.eqColumn && options.eqValue !== undefined) {
          query = query.eq(options.eqColumn, options.eqValue);
        }
        if (options?.orderColumn && attempt === 0) {
          query = query.order(options.orderColumn, { ascending: options.ascending ?? true });
        }
        const { data, error } = await query.range(offset, offset + PAGINATION_PAGE_SIZE - 1);
        if (!error && Array.isArray(data)) {
          batch = data;
          lastError = null;
          break;
        }
        lastError = error;
      } catch (err) {
        lastError = err;
      }
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 300));
      }
    }

    if (lastError || !batch) {
      return { rows: allRows, ok: allRows.length > 0 };
    }

    allRows.push(...batch);
    if (batch.length < PAGINATION_PAGE_SIZE) {
      break;
    }
    offset += PAGINATION_PAGE_SIZE;
  }

  return { rows: allRows, ok: true };
}

/** Merge two row arrays by a primary key selector without losing records */
function mergeRowsByKey(primary: any[], fallback: any[], getKey: (row: any, idx: number) => string): any[] {
  if (!primary || primary.length === 0) return fallback || [];
  if (!fallback || fallback.length === 0) return primary;
  const map = new Map<string, any>();
  fallback.forEach((row, idx) => {
    if (!row) return;
    map.set(getKey(row, idx), row);
  });
  primary.forEach((row, idx) => {
    if (!row) return;
    map.set(getKey(row, idx), row);
  });
  return Array.from(map.values());
}

/**
 * Fetch a complete, paginated dataset for Staff Roster event lookup.
 * Paginates past 1,000 rows via Supabase range queries, with authenticated /api/db/select-all
 * fallback and clean merging with in-memory context data.
 */
export async function fetchFreshStaffEventDataset(
  fallback: Partial<StaffEventDataset>,
  targetStaffMember?: any
): Promise<StaffEventDataset> {
  const base: StaffEventDataset = {
    staffAssignments: fallback.staffAssignments || [],
    leadEvents: fallback.leadEvents || [],
    orders: fallback.orders || [],
    leads: fallback.leads || [],
    operations: fallback.operations || [],
    leadEquipmentHistory: fallback.leadEquipmentHistory || []
  };

  // Optional direct paginated query scoped specifically to target staff's UUID if valid
  const rawStaffId = stripInvisibleChars(targetStaffMember?.staff_id || targetStaffMember?.id);
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const dbStaffUuid = uuidRegex.test(rawStaffId)
    ? rawStaffId
    : (rawStaffId.toUpperCase().startsWith('STF-')
        ? `55555555-5555-5555-5555-${rawStaffId.slice(4).replace(/\D/g, '').padStart(12, '0')}`
        : '');

  const [
    saAllRes,
    saDirectRes,
    leRes,
    ordRes,
    leadsRes,
    opsRes,
    histRes
  ] = await Promise.all([
    fetchPaginatedTableRows('staff_assignments', { orderColumn: 'assignment_id', ascending: true }),
    dbStaffUuid
      ? fetchPaginatedTableRows('staff_assignments', {
          eqColumn: 'staff_id',
          eqValue: dbStaffUuid,
          orderColumn: 'assignment_id',
          ascending: true
        })
      : Promise.resolve({ rows: [], ok: true }),
    fetchPaginatedTableRows('lead_events', { orderColumn: 'id', ascending: true }),
    fetchPaginatedTableRows('orders', { orderColumn: 'order_id', ascending: false }),
    fetchPaginatedTableRows('leads', { orderColumn: 'lead_id', ascending: false }),
    fetchPaginatedTableRows('operations', { orderColumn: 'operation_id', ascending: true }),
    fetchPaginatedTableRows('lead_equipment_history', { orderColumn: 'id', ascending: false })
  ]);

  let serverDataSlots: any[] | null = null;
  if (!saAllRes.ok || !leRes.ok || !ordRes.ok || !leadsRes.ok) {
    try {
      const { getErpAuthHeaders } = await import('../../utils/authHeaders');
      const authHeaders = await getErpAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/db/select-all', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders,
        body: JSON.stringify({ force: false })
      });
      if (res.ok) {
        const json = await res.json();
        if (json?.success && Array.isArray(json.data)) {
          serverDataSlots = json.data;
        }
      }
    } catch (_) {}
  }

  const combinedDirectAndAllSa = mergeRowsByKey(
    saDirectRes.rows,
    saAllRes.ok ? saAllRes.rows : (serverDataSlots?.[13] || []),
    (r, i) => String(r.assignment_id || `${r.order_id}_${r.event_id}_${r.staff_id}_${i}`)
  );

  return {
    staffAssignments: mergeRowsByKey(
      combinedDirectAndAllSa,
      base.staffAssignments,
      (r, i) => String(r.assignment_id || `${r.order_id}_${r.event_id}_${r.staff_id}_${i}`)
    ),
    leadEvents: mergeRowsByKey(
      leRes.ok ? leRes.rows : (serverDataSlots?.[18] || []),
      base.leadEvents,
      (r, i) => String(r.id || r.event_id || `${r.lead_id}_${r.event_name}_${i}`)
    ),
    orders: mergeRowsByKey(
      ordRes.ok ? ordRes.rows : (serverDataSlots?.[2] || []),
      base.orders,
      (r, i) => String(r.order_id || r.id || i)
    ),
    leads: mergeRowsByKey(
      leadsRes.ok ? leadsRes.rows : (serverDataSlots?.[1] || []),
      base.leads,
      (r, i) => String(r.lead_id || i)
    ),
    operations: mergeRowsByKey(
      opsRes.ok ? opsRes.rows : (serverDataSlots?.[3] || []),
      base.operations,
      (r, i) => String(r.operation_id || r.order_id || i)
    ),
    leadEquipmentHistory: mergeRowsByKey(
      histRes.ok ? histRes.rows : (serverDataSlots?.[17] || []),
      base.leadEquipmentHistory,
      (r, i) => String(r.id || `${r.order_id}_${r.returned_at}_${i}`)
    )
  };
}

/** Clean Order ID helper: returns strictly clean Order ID, never UUIDs or internal IDs */
export const resolveCleanOrderId = (rawOrderId?: string, leadId?: string, orders: any[] = []): string => {
  const val = stripInvisibleChars(rawOrderId);
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
  const isEdr = /^EDR-/i.test(val);

  if (val && !isUuid && !isEdr && !/^LD-/i.test(val)) {
    return val;
  }

  if (val && (isUuid || isEdr || /^LD-/i.test(val))) {
    const matched = orders.find(
      (o) =>
        o.order_id === val ||
        o.id === val ||
        (leadId && o.lead_id === leadId) ||
        (val.startsWith('LD-') && o.lead_id === val)
    );
    if (matched?.order_id && !/^[0-9a-f]{8}-/i.test(matched.order_id) && !/^EDR-/i.test(matched.order_id)) {
      return matched.order_id;
    }
    if (/^LD-/i.test(val)) {
      return `OR-${val.replace(/^LD-?/i, '')}`;
    }
  }

  if (leadId) {
    const matched = orders.find((o) => o.lead_id === leadId);
    if (matched?.order_id && !/^[0-9a-f]{8}-/i.test(matched.order_id) && !/^EDR-/i.test(matched.order_id)) {
      return matched.order_id;
    }
    return `OR-${leadId.replace(/^LD-?/i, '')}`;
  }

  return val && !isUuid && !isEdr ? val : 'OR-PENDING';
};

const getEventCategoryLabel = (ev: any, lead: any, order?: any, saEventName?: string): string => {
  if (ev) {
    if (ev.event_type === 'Other') {
      const customLabel = stripInvisibleChars(
        ev.custom_event_type || ev.custom_event_name || ev.event_name || lead?.custom_event_type
      );
      return customLabel || 'Other';
    }
    if (stripInvisibleChars(ev.event_type)) {
      return stripInvisibleChars(ev.event_type);
    }
    if (stripInvisibleChars(ev.event_name)) {
      return stripInvisibleChars(ev.event_name);
    }
  }
  if (stripInvisibleChars(saEventName)) {
    return stripInvisibleChars(saEventName);
  }
  if (lead?.event_type === 'Other') {
    return stripInvisibleChars(lead.custom_event_type) || 'Other';
  }
  if (stripInvisibleChars(lead?.event_type)) {
    return stripInvisibleChars(lead.event_type);
  }
  if (stripInvisibleChars(order?.event_type)) {
    return stripInvisibleChars(order.event_type);
  }
  return 'Event';
};

export const extractProofsForAssignedEvent = (
  orderId: string,
  leadId: string,
  eventId: string,
  eventName: string,
  assignmentId: string,
  sa: any,
  isMultiEventOrder: boolean,
  currentStaffName: string,
  currentStaffId: string,
  leadEquipmentHistory: any[]
): CategorizedProofsResult => {
  const eqRecMap = new Map<string, EventProofImage>();
  const evStartMap = new Map<string, EventProofImage>();
  const evEndMap = new Map<string, EventProofImage>();

  const addProofToSection = (
    type: UploadStageType,
    url: string | null | undefined,
    title: string,
    timestamp?: string | null
  ) => {
    if (!url) return;
    const cleanUrl = stripInvisibleChars(url);
    if (!cleanUrl || cleanUrl === 'N/A' || cleanUrl === '—') return;
    const resolved = resolveStorageUrl(cleanUrl) || cleanUrl;

    const targetMap =
      type === 'equipment_received' ? eqRecMap : type === 'event_start' ? evStartMap : evEndMap;

    if (targetMap.has(resolved)) return;

    let upDate = '—';
    let upTime = '—';
    if (timestamp && timestamp !== 'N/A' && timestamp !== '—') {
      upDate = formatDateDDMMYY(timestamp) || timestamp;
      upTime = formatTime12Hour(timestamp) || timestamp;
    }

    targetMap.set(resolved, {
      id: `${type}_${targetMap.size}_${cleanUrl.slice(-10)}`,
      url: resolved,
      title:
        title ||
        (type === 'equipment_received'
          ? 'Equipment Received Proof'
          : type === 'event_start'
            ? 'Event Start Proof'
            : 'Event End Proof'),
      uploadType: type,
      uploadedDate: upDate,
      uploadedTime: upTime,
      rawTimestamp: timestamp || undefined
    });
  };

  if (sa) {
    if (sa.equipment_received_photo) {
      addProofToSection('equipment_received', sa.equipment_received_photo, 'Equipment Received', sa.equipment_received_time);
    }
    if (sa.event_start_photo) {
      addProofToSection('event_start', sa.event_start_photo, 'Event Start', sa.event_start_time);
    }
    if (sa.event_end_photo) {
      addProofToSection('event_end', sa.event_end_photo, 'Event End / Complete', sa.event_end_time);
    }

    if (sa.proofs) {
      let parsedSaProofs: any = null;
      try {
        parsedSaProofs = typeof sa.proofs === 'string' ? JSON.parse(sa.proofs) : sa.proofs;
      } catch (_) {}

      if (parsedSaProofs) {
        if (parsedSaProofs.equipment_received_photo) {
          addProofToSection(
            'equipment_received',
            parsedSaProofs.equipment_received_photo,
            'Equipment Received',
            parsedSaProofs.equipment_received_time || sa.equipment_received_time
          );
        }
        if (parsedSaProofs.event_start_photo) {
          addProofToSection(
            'event_start',
            parsedSaProofs.event_start_photo,
            'Event Start',
            parsedSaProofs.event_start_time || sa.event_start_time
          );
        }
        if (parsedSaProofs.event_end_photo) {
          addProofToSection(
            'event_end',
            parsedSaProofs.event_end_photo,
            'Event End / Complete',
            parsedSaProofs.event_end_time || sa.event_end_time
          );
        }
      }
    }

    if (sa.proof_photos && Array.isArray(sa.proof_photos)) {
      sa.proof_photos.forEach((p: any) => {
        if (!p?.photoUrl) return;
        const pName = (p.equipmentName || '').toLowerCase();
        if (pName.includes('event start')) {
          addProofToSection('event_start', p.photoUrl, 'Event Start', p.capturedAt);
        } else if (pName.includes('event complete') || pName.includes('event end') || pName.includes('completion')) {
          addProofToSection('event_end', p.photoUrl, 'Event End / Complete', p.capturedAt);
        } else {
          addProofToSection('equipment_received', p.photoUrl, p.equipmentName || 'Equipment Received', p.capturedAt);
        }
      });
    }
  }

  const normStaff = normalizeStaffName(currentStaffName);
  const curStaffIds = new Set(expandCanonicalStaffId(currentStaffId));
  const curAsgnId = stripInvisibleChars(assignmentId);
  const curEvId = stripInvisibleChars(eventId);
  const curEvName = stripInvisibleChars(eventName).toLowerCase();
  const isGenericEv = !curEvId || curEvId === 'ev' || curEvId === 'gen' || curEvId.startsWith('asgn_');

  (leadEquipmentHistory || []).forEach((h) => {
    const matchOrder = (orderId && h.order_id === orderId) || (leadId && h.lead_id === leadId);
    if (!matchOrder) return;

    let parsed: any = {};
    if (h.remarks) {
      try {
        parsed = typeof h.remarks === 'string' ? JSON.parse(h.remarks) : h.remarks;
      } catch (_) {}
    }

    const recordStaff = normalizeStaffName(h.returned_by || parsed.staff_name || parsed.uploaded_by);
    const recordStaffIds = expandCanonicalStaffId(parsed.staff_id || h.assigned_to_id);
    const idMatched = recordStaffIds.length > 0 && curStaffIds.size > 0 && recordStaffIds.some((id) => curStaffIds.has(id));
    const nameMatched = Boolean(recordStaff && normStaff && recordStaff === normStaff);
    const staffMatches = (!normStaff && curStaffIds.size === 0) || idMatched || (recordStaffIds.length === 0 && nameMatched);
    if (!staffMatches) return;

    const hAsgnId = stripInvisibleChars(h.assignment_id || parsed.assignment_id);
    if (hAsgnId && curAsgnId && hAsgnId !== curAsgnId) return;

    const hEvId = stripInvisibleChars(h.event_id || parsed.event_id);
    const isGenericHEv = !hEvId || hEvId === 'ev' || hEvId === 'gen';
    if (!isGenericEv && !isGenericHEv && hEvId !== curEvId) return;

    const hEvName = stripInvisibleChars(h.event_name || parsed.event_name).toLowerCase();
    if (hEvName && curEvName && hEvName !== curEvName) return;

    if (isMultiEventOrder) {
      const hasSpecificMatch =
        (hAsgnId && curAsgnId && hAsgnId === curAsgnId) ||
        (!isGenericEv && !isGenericHEv && hEvId === curEvId) ||
        (hEvName && curEvName && hEvName === curEvName);
      if (!hasSpecificMatch) return;
    }

    const photoUrl = parsed.photo_url || h.photo_url || '';
    if (!photoUrl) return;

    const recTime = parsed.uploaded_at || h.returned_at || h.created_at || null;
    const proofTypeStr = (parsed.proof_type || h.proof_type || '').toLowerCase();
    const eqNameStr = (h.equipment_name || '').toLowerCase();
    const eqStatusStr = (h.equipment_status || '').toLowerCase();
    const assetIdStr = (parsed.asset_id || h.asset_id || '').toLowerCase();

    const isStart =
      proofTypeStr.includes('event start') ||
      proofTypeStr.includes('event_start') ||
      eqNameStr.includes('event start') ||
      assetIdStr.includes('event start');

    const isEnd =
      proofTypeStr.includes('event end') ||
      proofTypeStr.includes('event complete') ||
      proofTypeStr.includes('event_end') ||
      proofTypeStr.includes('event_complete') ||
      eqNameStr.includes('event complete') ||
      eqNameStr.includes('event completion') ||
      eqNameStr.includes('event end') ||
      eqStatusStr.includes('event ended') ||
      eqStatusStr.includes('completed');

    if (isStart) {
      addProofToSection('event_start', photoUrl, 'Event Start', recTime);
    } else if (isEnd) {
      addProofToSection('event_end', photoUrl, 'Event End / Complete', recTime);
    } else {
      const itemTitle = h.equipment_name || parsed.proof_type || 'Equipment Received';
      addProofToSection('equipment_received', photoUrl, itemTitle, recTime);
    }
  });

  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem('staff_equipment_proofs_v2');
      if (saved) {
        const parsedProofs = JSON.parse(saved);
        const staffKey = `${orderId}_${eventId || 'ev'}_${normStaff}`;
        const asgnKey = assignmentId ? `${orderId}_${assignmentId}_${normStaff}` : '';
        const exactStaffKey = assignmentId ? `${orderId}_${eventId || 'ev'}_${assignmentId}_${normStaff}` : '';

        [exactStaffKey, staffKey, asgnKey].filter(Boolean).forEach((k) => {
          const localObj = parsedProofs[k];
          if (localObj) {
            (localObj.equipmentReceivedProofs || []).forEach((p: any) => {
              addProofToSection('equipment_received', p.photoUrl, p.equipmentName || 'Equipment Received', p.capturedAt);
            });
            (localObj.eventStartProofs || []).forEach((p: any) => {
              const pName = (p.equipmentName || '').toLowerCase();
              if (pName.includes('event start')) {
                addProofToSection('event_start', p.photoUrl, 'Event Start', p.capturedAt);
              } else {
                addProofToSection('equipment_received', p.photoUrl, p.equipmentName || 'Equipment Received', p.capturedAt);
              }
            });
            (localObj.completeProofs || []).forEach((p: any) => {
              addProofToSection('event_end', p.photoUrl, 'Event End / Complete', p.capturedAt);
            });
          }
        });
      }
    }
  } catch (_) {}

  const eqArr = Array.from(eqRecMap.values());
  const stArr = Array.from(evStartMap.values());
  const endArr = Array.from(evEndMap.values());

  return {
    equipmentReceivedProofs: eqArr,
    eventStartProofs: stArr,
    eventEndProofs: endArr,
    allProofs: [...eqArr, ...stArr, ...endArr]
  };
};

const parseEventsArray = (raw: any): any[] => {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {}
  }
  return [];
};

/**
 * Build unified OperationsReportEvent list across BOTH single-event and multi-event orders,
 * joining `staff_assignments`, `lead_events` (table + embedded `lead.events`/`order.events`),
 * `operations` role/equipment_kit slots, `orders`, and `leads`.
 */
export function buildOperationsEventsDataset(dataset: StaffEventDataset): OperationsReportEvent[] {
  const {
    staffAssignments = [],
    leadEvents = [],
    orders = [],
    leads = [],
    operations = [],
    leadEquipmentHistory = []
  } = dataset;

  const orderById = new Map<string, any>();
  const orderByLeadId = new Map<string, any>();
  orders.forEach((o) => {
    if (!o) return;
    if (o.order_id) orderById.set(String(o.order_id).trim(), o);
    if (o.id) orderById.set(String(o.id).trim(), o);
    if (o.lead_id) orderByLeadId.set(String(o.lead_id).trim(), o);
  });

  const leadById = new Map<string, any>();
  leads.forEach((l) => {
    if (!l || !l.lead_id) return;
    leadById.set(String(l.lead_id).trim(), l);
  });

  // Merge public.lead_events table rows + embedded lead.events / order.events
  const eventById = new Map<string, any>();
  const eventsByLeadId = new Map<string, any[]>();

  const registerEvent = (leadIdHint: string, ev: any, fallbackIdx: number) => {
    if (!ev || typeof ev !== 'object') return;
    const resolvedLeadId = stripInvisibleChars(ev.lead_id || leadIdHint);
    const evId = stripInvisibleChars(ev.id || ev.event_id) || `${resolvedLeadId || 'lead'}_evt_${fallbackIdx}`;
    const existing = eventById.get(evId.toLowerCase());
    const merged = existing ? { ...ev, ...existing, id: existing.id || ev.id || evId } : { ...ev, id: ev.id || evId };
    eventById.set(evId.toLowerCase(), merged);

    if (resolvedLeadId) {
      const list = eventsByLeadId.get(resolvedLeadId) || [];
      const existingIdx = list.findIndex(
        (item) => stripInvisibleChars(item.id || item.event_id).toLowerCase() === evId.toLowerCase()
      );
      if (existingIdx >= 0) {
        list[existingIdx] = merged;
      } else {
        list.push(merged);
      }
      eventsByLeadId.set(resolvedLeadId, list);
    }
  };

  leadEvents.forEach((ev, idx) => registerEvent(ev?.lead_id || '', ev, idx));
  leads.forEach((l) => {
    parseEventsArray(l?.events).forEach((ev, idx) => registerEvent(l.lead_id, ev, idx));
  });
  orders.forEach((o) => {
    parseEventsArray(o?.events).forEach((ev, idx) => registerEvent(o.lead_id || '', ev, idx));
  });

  const activeAssignments = staffAssignments.filter((sa) => {
    if (!sa) return false;
    const aStatus = stripInvisibleChars(sa.assignment_status).toLowerCase();
    const tStatus = stripInvisibleChars(sa.task_status).toLowerCase();
    if (aStatus === 'cancelled' || aStatus === 'rejected' || tStatus === 'cancelled') {
      return false;
    }
    const sName = stripInvisibleChars(sa.staff_name).toLowerCase();
    const sId = stripInvisibleChars(sa.staff_id);
    if (!sId && (!sName || sName === 'unassigned')) {
      return false;
    }
    return true;
  });

  const eventsList: OperationsReportEvent[] = [];
  const processedKeys = new Set<string>();
  // Track covered (orderId, eventId, staffCanonicalKey) so supplementary sources don't duplicate staff_assignments
  const coveredOrderEventStaff = new Set<string>();

  const markCovered = (orderId: string, eventId: string, staffId?: string, staffName?: string) => {
    const cleanOrd = orderId.toLowerCase();
    const cleanEv = (eventId || 'single').toLowerCase();
    expandCanonicalStaffId(staffId).forEach((cid) => {
      coveredOrderEventStaff.add(`${cleanOrd}|${cleanEv}|id:${cid}`);
      coveredOrderEventStaff.add(`${cleanOrd}|any|id:${cid}`);
    });
    const normName = normalizeStaffName(staffName);
    if (normName) {
      coveredOrderEventStaff.add(`${cleanOrd}|${cleanEv}|name:${normName}`);
      coveredOrderEventStaff.add(`${cleanOrd}|any|name:${normName}`);
    }
  };

  const isAlreadyCovered = (orderId: string, eventId: string, staffId?: string, staffName?: string): boolean => {
    const cleanOrd = orderId.toLowerCase();
    const cleanEv = (eventId || 'single').toLowerCase();
    for (const cid of expandCanonicalStaffId(staffId)) {
      if (coveredOrderEventStaff.has(`${cleanOrd}|${cleanEv}|id:${cid}`)) return true;
      if (cleanEv === 'single' && coveredOrderEventStaff.has(`${cleanOrd}|any|id:${cid}`)) return true;
    }
    const normName = normalizeStaffName(staffName);
    if (normName) {
      if (coveredOrderEventStaff.has(`${cleanOrd}|${cleanEv}|name:${normName}`)) return true;
      if (cleanEv === 'single' && coveredOrderEventStaff.has(`${cleanOrd}|any|name:${normName}`)) return true;
    }
    return false;
  };

  const createReportEventRecord = (params: {
    uniqueKey: string;
    assignmentId: string;
    orderId: string;
    leadId: string;
    eventId: string;
    ev: any | null;
    lead: any | null;
    order: any | null;
    sa: any | null;
    isMultiEventOrder: boolean;
    staffName: string;
    staffId: string;
    staffRole: string;
    staffMobile: string;
    fallbackStatus?: string;
  }) => {
    const {
      uniqueKey,
      assignmentId,
      orderId,
      leadId,
      eventId,
      ev,
      lead,
      order,
      sa,
      isMultiEventOrder,
      staffName,
      staffId,
      staffRole,
      staffMobile,
      fallbackStatus
    } = params;

    if (processedKeys.has(uniqueKey)) return;
    processedKeys.add(uniqueKey);

    const customerName =
      stripInvisibleChars(lead?.customer_name || order?.customer_name || lead?.client_name) || 'Client';
    const customerMobile = stripInvisibleChars(lead?.mobile || order?.mobile);
    const saEventName = stripInvisibleChars(sa?.event_name || sa?.['event name']);
    const eventCategory = getEventCategoryLabel(ev, lead, order, saEventName);
    const displayEventName =
      stripInvisibleChars(ev?.event_name || ev?.custom_event_name) || saEventName || eventCategory;

    const rawReportingDate = stripInvisibleChars(
      ev?.Reporting_date ||
        ev?.reporting_date ||
        sa?.Reporting_date ||
        sa?.reporting_date ||
        ev?.event_date ||
        sa?.event_date ||
        lead?.Reporting_date ||
        lead?.reporting_date ||
        lead?.event_date ||
        order?.Reporting_date ||
        order?.event_date ||
        sa?.assignment_date ||
        ''
    );
    const reportingDate = rawReportingDate ? formatDateDDMMYY(rawReportingDate) || rawReportingDate : '—';

    const rawReportingTime = stripInvisibleChars(
      ev?.reporting_time ||
        ev?.Reporting_time ||
        sa?.reporting_time ||
        sa?.Reporting_time ||
        ev?.event_start_time ||
        ev?.event_time ||
        lead?.reporting_time ||
        lead?.event_start_time ||
        lead?.event_time ||
        order?.reporting_time ||
        order?.event_time ||
        ''
    );
    const reportingTime = rawReportingTime ? formatTime12Hour(rawReportingTime) || rawReportingTime : '—';

    const { equipmentReceivedProofs, eventStartProofs, eventEndProofs, allProofs } =
      extractProofsForAssignedEvent(
        orderId,
        leadId,
        eventId,
        displayEventName,
        assignmentId,
        sa,
        isMultiEventOrder,
        staffName,
        staffId,
        leadEquipmentHistory
      );

    const rawStatus =
      stripInvisibleChars(sa?.task_status || sa?.assignment_status || ev?.proof_type || ev?.status || fallbackStatus) ||
      'Assigned Crew';
    const lowerRawStatus = rawStatus.toLowerCase();

    const isCompleted = Boolean(
      sa?.event_end_photo ||
        sa?.event_end_time ||
        eventEndProofs.length > 0 ||
        [
          'completed',
          'event complete',
          'event completed',
          'event ended',
          'footage handover',
          'verified footage',
          'footage handover verified',
          'raw footage received',
          'project completed',
          'delivered',
          'project delivered',
          'closed',
          'order closed'
        ].includes(lowerRawStatus)
    );

    let eventCompleteDate = 'Not Completed';
    if (isCompleted) {
      const rawCompDate = stripInvisibleChars(
        sa?.event_end_time ||
          sa?.proofs?.equipment_handover_date ||
          sa?.event_complete_date ||
          ev?.event_end_date ||
          ev?.event_date ||
          lead?.Event_End_Date ||
          lead?.event_end_date ||
          lead?.event_date ||
          order?.event_date ||
          ''
      );
      eventCompleteDate = rawCompDate ? formatDateDDMMYY(rawCompDate) || rawCompDate : 'Completed';
    }

    let currentStatus = rawStatus;
    if (lowerRawStatus === 'pending' || lowerRawStatus === 'assigned') {
      currentStatus = 'Assigned Crew';
    }
    if (
      isCompleted &&
      ![
        'completed',
        'event complete',
        'event completed',
        'verified footage',
        'footage handover',
        'order closed',
        'closed'
      ].includes(currentStatus.toLowerCase())
    ) {
      currentStatus = 'Completed';
    } else if (
      !isCompleted &&
      allProofs.length > 0 &&
      ['assigned crew', 'assigned', 'pending'].includes(currentStatus.toLowerCase())
    ) {
      currentStatus = 'Event Started';
    }

    const venue =
      stripInvisibleChars(ev?.event_location || lead?.event_location || order?.event_location) || '—';

    markCovered(orderId, eventId, staffId, staffName);

    eventsList.push({
      key: uniqueKey,
      assignmentId,
      orderId,
      leadId,
      eventId,
      eventName: displayEventName,
      customerName,
      customerMobile,
      eventCategory,
      reportingDate,
      rawReportingDate,
      reportingTime,
      rawReportingTime,
      proofs: allProofs,
      equipmentReceivedProofs,
      eventStartProofs,
      eventEndProofs,
      isCompleted,
      eventCompleteDate,
      currentStatus,
      venue,
      staffName: stripInvisibleChars(staffName) || 'Staff',
      staffId: stripInvisibleChars(staffId),
      staffRole: stripInvisibleChars(staffRole) || 'Crew',
      staffMobile: stripInvisibleChars(staffMobile),
      isMultiEvent: isMultiEventOrder
    });
  };

  // 1. Authoritative staff_assignments (covers both single-event and multi-event slots)
  activeAssignments.forEach((sa, idx) => {
    const rawOrdId = stripInvisibleChars(sa.order_id);
    const rawLeadId = stripInvisibleChars(sa.lead_id);
    const matchedOrder =
      (rawOrdId && orderById.get(rawOrdId)) || (rawLeadId && orderByLeadId.get(rawLeadId)) || null;
    const resolvedLeadId = rawLeadId || stripInvisibleChars(matchedOrder?.lead_id);
    const matchedLead = (resolvedLeadId && leadById.get(resolvedLeadId)) || null;
    const cleanOrderId = resolveCleanOrderId(rawOrdId || matchedOrder?.order_id, resolvedLeadId, orders);

    const leadEvList = resolvedLeadId ? eventsByLeadId.get(resolvedLeadId) || [] : [];
    const saEvId = stripInvisibleChars(sa.event_id);
    const saEvName = stripInvisibleChars(sa.event_name || sa['event name']).toLowerCase();

    let matchedEvent: any = null;
    if (saEvId) {
      matchedEvent = eventById.get(saEvId.toLowerCase()) || null;
    }
    if (!matchedEvent && leadEvList.length > 0) {
      if (saEvName) {
        matchedEvent =
          leadEvList.find(
            (e) =>
              stripInvisibleChars(e.event_name).toLowerCase() === saEvName ||
              stripInvisibleChars(e.custom_event_name).toLowerCase() === saEvName ||
              stripInvisibleChars(e.event_type).toLowerCase() === saEvName
          ) || null;
      }
      if (!matchedEvent && leadEvList.length === 1) {
        matchedEvent = leadEvList[0];
      }
    }

    const finalEventId =
      saEvId || stripInvisibleChars(matchedEvent?.id || matchedEvent?.event_id) || 'single';
    const isMultiEventOrder = leadEvList.length > 1;
    const assignmentId = stripInvisibleChars(sa.assignment_id);
    const uniqueKey = assignmentId
      ? `sa_${assignmentId}`
      : `sa_${cleanOrderId}_${finalEventId}_${stripInvisibleChars(sa.staff_id || sa.staff_name)}_${sa.slot_number ?? idx}`;

    createReportEventRecord({
      uniqueKey,
      assignmentId,
      orderId: cleanOrderId,
      leadId: resolvedLeadId,
      eventId: finalEventId,
      ev: matchedEvent,
      lead: matchedLead,
      order: matchedOrder,
      sa,
      isMultiEventOrder,
      staffName: sa.staff_name || 'Staff',
      staffId: sa.staff_id || '',
      staffRole: sa.staff_role || 'Crew',
      staffMobile: sa.mobile ? String(sa.mobile) : ''
    });
  });

  // 2. Supplementary multi-event / single-event assignments on lead_events (assigned_staff_names / assigned_staff_ids)
  eventsByLeadId.forEach((evList, leadId) => {
    const matchedLead = leadById.get(leadId) || null;
    const matchedOrder = orderByLeadId.get(leadId) || null;
    const cleanOrderId = resolveCleanOrderId(matchedOrder?.order_id, leadId, orders);
    const isMultiEventOrder = evList.length > 1;

    evList.forEach((ev, evIdx) => {
      const evId = stripInvisibleChars(ev.id || ev.event_id) || `evt_${evIdx}`;
      const names = ev.assigned_staff_names
        ? String(ev.assigned_staff_names)
            .split(',')
            .map((s) => stripInvisibleChars(s))
            .filter((s) => s && s.toLowerCase() !== 'unassigned')
        : [];
      const ids = ev.assigned_staff_ids
        ? String(ev.assigned_staff_ids)
            .split(',')
            .map((s) => stripInvisibleChars(s))
        : [];
      const mobiles = ev.assigned_staff_mobiles
        ? String(ev.assigned_staff_mobiles)
            .split(',')
            .map((s) => stripInvisibleChars(s))
        : [];

      const count = Math.max(names.length, ids.filter(Boolean).length);
      for (let i = 0; i < count; i++) {
        const sName = names[i] || '';
        const sId = ids[i] || '';
        const sMob = mobiles[i] || '';
        if (!sName && !sId) continue;
        if (isAlreadyCovered(cleanOrderId, evId, sId, sName)) continue;

        createReportEventRecord({
          uniqueKey: `ev_${cleanOrderId}_${evId}_${sId || sName}_${i}`,
          assignmentId: '',
          orderId: cleanOrderId,
          leadId,
          eventId: evId,
          ev,
          lead: matchedLead,
          order: matchedOrder,
          sa: null,
          isMultiEventOrder,
          staffName: sName || 'Staff',
          staffId: sId,
          staffRole: 'Crew',
          staffMobile: sMob
        });
      }
    });
  });

  // 3. Supplementary operations table assignments (equipment_kit JSON slots & role columns)
  operations.forEach((op, opIdx) => {
    if (!op) return;
    const rawOrdId = stripInvisibleChars(op.order_id);
    const matchedOrder = (rawOrdId && orderById.get(rawOrdId)) || null;
    const resolvedLeadId = stripInvisibleChars(matchedOrder?.lead_id);
    const matchedLead = (resolvedLeadId && leadById.get(resolvedLeadId)) || null;
    const cleanOrderId = resolveCleanOrderId(rawOrdId || matchedOrder?.order_id, resolvedLeadId, orders);
    const leadEvList = resolvedLeadId ? eventsByLeadId.get(resolvedLeadId) || [] : [];
    const isMultiEventOrder = leadEvList.length > 1;

    // 3a. Structured slots inside operations.equipment_kit JSON array
    if (typeof op.equipment_kit === 'string' && op.equipment_kit.trim().startsWith('[')) {
      try {
        const kitSlots = JSON.parse(op.equipment_kit);
        if (Array.isArray(kitSlots)) {
          kitSlots.forEach((slot: any, sIdx: number) => {
            if (!slot || typeof slot !== 'object') return;
            const sName = stripInvisibleChars(slot.staff_name);
            const sId = stripInvisibleChars(slot.staff_id);
            if ((!sName || sName.toLowerCase() === 'unassigned') && !sId) return;
            const slotEvId = stripInvisibleChars(slot.event_id) || 'single';
            if (isAlreadyCovered(cleanOrderId, slotEvId, sId, sName)) return;

            const matchedEv =
              (slotEvId !== 'single' && eventById.get(slotEvId.toLowerCase())) ||
              (leadEvList.length === 1 ? leadEvList[0] : null);

            createReportEventRecord({
              uniqueKey: `opkit_${cleanOrderId}_${slotEvId}_${slot.assignment_id || sIdx}`,
              assignmentId: stripInvisibleChars(slot.assignment_id),
              orderId: cleanOrderId,
              leadId: resolvedLeadId,
              eventId: slotEvId,
              ev: matchedEv,
              lead: matchedLead,
              order: matchedOrder,
              sa: null,
              isMultiEventOrder,
              staffName: sName || 'Staff',
              staffId: sId,
              staffRole: stripInvisibleChars(slot.staff_role) || 'Crew',
              staffMobile: stripInvisibleChars(slot.mobile),
              fallbackStatus: op.event_status
            });
          });
        }
      } catch (_) {}
    }

    // 3b. Direct role columns on operations row (single-event fallback)
    const roleColumns: Array<{ col: string; label: string }> = [
      { col: 'photographer_assigned', label: 'Photographer' },
      { col: 'videographer_assigned', label: 'Videographer' },
      { col: 'drone_operator_assigned', label: 'Drone Operator' },
      { col: 'assistant_assigned', label: 'Assistant' }
    ];
    roleColumns.forEach(({ col, label }) => {
      const rawVal = stripInvisibleChars(op[col]);
      if (!rawVal || rawVal.toLowerCase() === 'unassigned') return;
      rawVal
        .split(',')
        .map((n) => stripInvisibleChars(n))
        .filter((n) => n && n.toLowerCase() !== 'unassigned')
        .forEach((sName, rIdx) => {
          if (isAlreadyCovered(cleanOrderId, 'single', '', sName)) return;
          const singleEv = leadEvList.length === 1 ? leadEvList[0] : null;
          const evId = stripInvisibleChars(singleEv?.id || singleEv?.event_id) || 'single';
          createReportEventRecord({
            uniqueKey: `oprol_${cleanOrderId}_${col}_${opIdx}_${rIdx}`,
            assignmentId: '',
            orderId: cleanOrderId,
            leadId: resolvedLeadId,
            eventId: evId,
            ev: singleEv,
            lead: matchedLead,
            order: matchedOrder,
            sa: null,
            isMultiEventOrder,
            staffName: sName,
            staffId: '',
            staffRole: label,
            staffMobile: '',
            fallbackStatus: op.event_status
          });
        });
    });
  });

  return eventsList;
}

/** Filter and sort all assigned events strictly belonging to a specific staff member */
export function filterEventsForStaffMember(
  allEvents: OperationsReportEvent[],
  staffMember: any
): OperationsReportEvent[] {
  if (!staffMember) return [];
  const profile = buildStaffIdentifierProfile(staffMember);
  const matched = allEvents.filter((ev) =>
    doesCandidateMatchStaff(profile, {
      staffId: ev.staffId,
      staffName: ev.staffName,
      staffMobile: ev.staffMobile
    })
  );

  return [...matched].sort((a, b) => {
    const da = a.rawReportingDate || '';
    const db = b.rawReportingDate || '';
    if (da && db && da !== db) {
      return db.localeCompare(da);
    }
    if (da && !db) return -1;
    if (!da && db) return 1;
    return b.orderId.localeCompare(a.orderId);
  });
}
