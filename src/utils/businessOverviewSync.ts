import {
  deserializeLeadEvents,
  extractEventsList,
  extractTeamMembersConfig,
  getEventRolesForEvent,
  parseQtyAndText,
} from '../utils';
import {
  generateDeterministicAssignmentId,
  generateDeterministicTaskId,
} from '../services/operationsAssignmentService';
import { getCalculatedOrderStage, getStageRank } from './orderStageCalculator';
import { compareAlphanumeric } from '../components/ui/ListSortFilter';
import { isWithinInclusiveDateRange } from './dateSortingAndFiltering';

export interface OperationsManagerBuckets {
  newProjectArrived: any[];
  assignedCrew: any[];
  eventStarted: any[];
  eventEnded: any[];
  footageHandover: any[];
  verifiedFootage: any[];
}

export interface ProductionManagerBuckets {
  allProductionProjects: any[];
  newProjectReceived: any[];
  editingStarted: any[];
  customerReview: any[];
  editingCompleted: any[];
  clientAcceptance: any[];
  projectOverdue: any[];
}

const NON_OVERDUE_FINAL_STATUSES = new Set([
  'editing completed',
  'editing complete',
  'client acceptance',
  'client accepted',
  'final approval',
  'approved',
  'ready for delivery',
  'delivered',
  'project delivered',
  'completed',
  'project completed',
  'order closed',
  'order close',
  'closed',
  'project closed',
  'project cancelled',
  'cancelled',
  'canceled',
  'event cancelled',
]);

export function parseDeadlineDateTimestamp(dateStr?: string | null): number {
  if (!dateStr || typeof dateStr !== 'string') return 0;
  const s = dateStr.trim();
  if (!s || s === 'N/A' || s === '—' || s === 'Pending' || s === 'Not Set') return 0;

  const dmyMatch = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:[T\s].*)?$/);
  if (dmyMatch) {
    const day = parseInt(dmyMatch[1], 10);
    const month = parseInt(dmyMatch[2], 10) - 1;
    const year = parseInt(dmyMatch[3], 10);
    const d = new Date(year, month, day);
    d.setHours(0, 0, 0, 0);
    return isNaN(d.getTime()) ? 0 : d.getTime();
  }

  const ymdMatch = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (ymdMatch) {
    const year = parseInt(ymdMatch[1], 10);
    const month = parseInt(ymdMatch[2], 10) - 1;
    const day = parseInt(ymdMatch[3], 10);
    const d = new Date(year, month, day);
    d.setHours(0, 0, 0, 0);
    return isNaN(d.getTime()) ? 0 : d.getTime();
  }

  const d = new Date(s);
  if (isNaN(d.getTime())) return 0;
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function isProductionEditingOverdue(params: {
  prod: any;
  order?: any;
  lead?: any;
  displayStatus?: string;
  productionStatus?: string;
  targetDeliveryDate?: string | null;
  referenceToday?: Date;
}): boolean {
  const { prod, order, lead, displayStatus, productionStatus, targetDeliveryDate, referenceToday } = params;
  if (!prod) return false;

  const normalize = (v?: any) => String(v || '').trim().toLowerCase();
  const statusesToCheck = [
    displayStatus,
    productionStatus,
    prod.editing_status,
    prod.production_status,
    prod.current_status,
    order?.current_stage,
    order?.order_status,
    lead?.status,
    lead?.current_status,
  ];
  if (statusesToCheck.some(s => NON_OVERDUE_FINAL_STATUSES.has(normalize(s)))) {
    return false;
  }

  const effectiveDeadline =
    targetDeliveryDate ||
    prod.target_delivery_date ||
    prod.expected_delivery_date ||
    lead?.delivery_target_date ||
    '';

  const dueTime = parseDeadlineDateTimestamp(effectiveDeadline);
  if (dueTime <= 0) return false;

  const today = referenceToday ? new Date(referenceToday) : new Date();
  today.setHours(0, 0, 0, 0);

  return dueTime < today.getTime();
}

export type ProductionDeliveryTone = 'overdue' | 'due_soon' | 'on_time' | 'completed' | 'pending' | 'not_set';

export function getProductionDeliveryStatus(params: {
  prod: any;
  order?: any;
  displayStatus?: string;
  productionStatus?: string;
  deliveryDate?: string | null;
  assignedEditorsText?: string;
  referenceToday?: Date;
}): { label: string; tone: ProductionDeliveryTone } {
  const { prod, order, displayStatus, productionStatus, deliveryDate, assignedEditorsText, referenceToday } = params;
  const editorsVal = (assignedEditorsText ?? prod?.assigned_editor ?? prod?.editor ?? prod?.assigned_staff ?? prod?.editor_assigned ?? '').trim();
  const isAssigned = Boolean(editorsVal && editorsVal !== 'Unassigned');

  const statusCandidates = [
    displayStatus,
    productionStatus,
    prod?.editing_status,
    prod?.production_status,
    prod?.current_status,
    order?.current_stage,
  ];
  const isFinished = statusCandidates.some(s =>
    ['project completed', 'completed', 'delivered', 'project delivered', 'project cancelled', 'cancelled', 'canceled', 'closed', 'project closed', 'order closed'].includes(
      String(s || '').trim().toLowerCase()
    )
  );

  if (!isAssigned) {
    return { label: 'Pending', tone: 'pending' };
  }

  const dueTime = parseDeadlineDateTimestamp(deliveryDate);
  if (dueTime > 0) {
    const today = referenceToday ? new Date(referenceToday) : new Date();
    today.setHours(0, 0, 0, 0);
    const daysRem = Math.round((dueTime - today.getTime()) / (1000 * 60 * 60 * 24));
    if (daysRem < 0) {
      return isFinished
        ? { label: 'Completed', tone: 'completed' }
        : { label: `Overdue by ${Math.abs(daysRem)} Days`, tone: 'overdue' };
    }
    if (daysRem <= 3) {
      return isFinished
        ? { label: 'Completed', tone: 'completed' }
        : { label: `${daysRem} days (Due Soon)`, tone: 'due_soon' };
    }
    return isFinished
      ? { label: 'Completed', tone: 'completed' }
      : { label: `${daysRem} days (On Time)`, tone: 'on_time' };
  }

  return isFinished
    ? { label: 'Completed', tone: 'completed' }
    : { label: 'Not Set', tone: 'not_set' };
}

const POST_OP_STAGES = [
  'Verified Footage', 'Footage Handover Verified',
  'Raw Footage Received', 'Editor Assigned', 'Editing Started', 'Editing In Progress',
  'Internal QC Review', 'Client Review Sent', 'Internal Review', 'Client Review',
  'Revision Required', 'Revision In Progress', 'Revision', 'Final Approval',
  'Ready for Delivery', 'Project Delivered', 'Delivered', 'Project Completed', 'Completed', 'Order Closed'
];

const defaultGetLeadCurrentStatus = (lead: any): string => {
  return (lead?.current_status || lead?.status || 'New Lead') as string;
};

const findLeadForOrder = (ord: any, leadsList: any[]) => {
  return (leadsList || []).find((l: any) =>
    (ord.lead_id && (l.lead_id === ord.lead_id || l.id === ord.lead_id)) ||
    (l.order_id && l.order_id === ord.order_id) ||
    (ord.quotation_id && l.quotation_id && l.quotation_id === ord.quotation_id) ||
    (ord.customer_name && ord.mobile && l.customer_name === ord.customer_name && l.mobile === ord.mobile)
  );
};

const getOrderEventsList = (ord: any, lead?: any) => {
  let rawList: any[] = [];
  if (lead?.events) {
    let evs = lead.events;
    if (typeof evs === 'string') {
      try { evs = JSON.parse(evs); } catch (_) {}
    }
    if (Array.isArray(evs) && evs.length > 0) {
      rawList = evs;
    }
  }
  if (rawList.length === 0 && ord?.events) {
    let evs = ord.events;
    if (typeof evs === 'string') {
      try { evs = JSON.parse(evs); } catch (_) {}
    }
    if (Array.isArray(evs) && evs.length > 0) {
      rawList = evs;
    }
  }
  if (rawList.length === 0 && lead?.notes_special_customizations) {
    rawList = deserializeLeadEvents(lead.notes_special_customizations).events;
  }
  if (rawList.length === 0 && ord?.notes_special_customizations) {
    rawList = deserializeLeadEvents(ord.notes_special_customizations).events;
  }

  if (rawList.length > 0) {
    return rawList.map((ev: any, idx: number) => ({
      ...ev,
      id: ev.id || ev.event_id || `ev_${idx}`,
    }));
  }

  return [{
    id: 'gen',
    event_id: 'gen',
    event_name: ord.custom_event_name || ord.event_type || lead?.custom_event_name || lead?.event_type || 'Main Event',
    event_date: ord.event_date || lead?.event_date || '',
    event_time: ord.event_time || lead?.event_time || '',
    reporting_date: ord.event_date || lead?.Reporting_date || lead?.event_date || '',
    reporting_time: ord.reporting_time || '',
    assigned_staff_names: ord.assigned_staff_names || '',
  }];
};

/**
 * Computes Operations Manager Dashboard cards & filtered order lists with 100% parity
 * to `OperationsLeads.tsx` (`stats` useMemo + `isVerifiedFootageOrder` + `getCalculatedOrderStage`).
 */
export function computeOperationsManagerBuckets(params: {
  orders: any[];
  leads: any[];
  operations: any[];
  production: any[];
  staffAssignments: any[];
  leadEquipmentHistory: any[];
  leadPackages: any[];
  getLeadCurrentStatus?: (lead: any) => string;
}): OperationsManagerBuckets {
  const {
    orders = [],
    leads = [],
    operations = [],
    production = [],
    staffAssignments = [],
    leadEquipmentHistory = [],
    leadPackages = [],
    getLeadCurrentStatus = defaultGetLeadCurrentStatus,
  } = params;

  const newProjectArrived: any[] = [];
  const assignedCrew: any[] = [];
  const eventStarted: any[] = [];
  const eventEnded: any[] = [];
  const footageHandover: any[] = [];
  const verifiedFootage: any[] = [];

  const isVerifiedFootageOrder = (o: any) => {
    const stage = (o.current_stage || o.order_status || '').trim();
    if (POST_OP_STAGES.includes(stage)) return true;

    const lead = (leads || []).find((l: any) => l.lead_id === o.lead_id || l.lead_id === o.order_id);
    if (lead) {
      const leadStatus = (lead.current_status || lead.status || '').trim();
      if (POST_OP_STAGES.includes(leadStatus)) return true;
    }

    const op = (operations || []).find((x: any) => x.order_id === o.order_id);
    if (op) {
      const opStatus = (op.event_status || '').trim();
      if (POST_OP_STAGES.includes(opStatus)) return true;
    }

    const hasEqVerification = (leadEquipmentHistory || []).some((h: any) =>
      (h.order_id === o.order_id || (o.lead_id && h.lead_id === o.lead_id)) &&
      (h.equipment_name === 'Raw Footage Verification' &&
        (h.equipment_status === 'Verified Footage' || h.equipment_status === 'Verified' || h.status === 'Verified'))
    );
    if (hasEqVerification) return true;

    const hasProdRecord = (production || []).some((p: any) =>
      (p.order_id === o.order_id || (o.lead_id && p.lead_id === o.lead_id) || p.tracking_id === o.order_id) &&
      POST_OP_STAGES.includes((p.editing_status || p.production_status || p.current_status || '').trim())
    );
    if (hasProdRecord) return true;

    return false;
  };

  const getStaffTaskStatus = (
    orderId: string,
    eventId: string | undefined,
    eventIndex: number,
    staffName: string,
    ord: any,
    assignmentId?: string,
    staffRole?: string
  ): string => {
    if (!staffName) return 'Pending';
    const nameLower = staffName.trim().toLowerCase();

    let sa = assignmentId ? (staffAssignments || []).find((s: any) => s.assignment_id === assignmentId) : undefined;

    if (!sa) {
      sa = (staffAssignments || []).find((s: any) =>
        (s.order_id === orderId || s.order_id === ord.lead_id) &&
        s.staff_name?.trim().toLowerCase() === nameLower &&
        (eventId && s.event_id ? (s.event_id === eventId || s.event_id === `ev_${eventIndex}`) : (!eventId || eventId === 'gen' || !s.event_id)) &&
        (!staffRole || s.staff_role?.trim().toLowerCase() === staffRole.trim().toLowerCase())
      );
    }

    if (!sa && (!eventId || eventId === 'gen')) {
      sa = (staffAssignments || []).find((s: any) =>
        (s.order_id === orderId || s.order_id === ord.lead_id) &&
        s.staff_name?.trim().toLowerCase() === nameLower
      );
    }

    const matchingHist = (leadEquipmentHistory || []).filter((h: any) => {
      if (h.order_id !== orderId && (!ord.lead_id || h.lead_id !== ord.lead_id)) return false;
      const retBy = (h.returned_by || '').trim().toLowerCase();
      let parsed: any = {};
      try { parsed = JSON.parse(h.remarks || '{}'); } catch (_) {}
      const parsedName = (parsed.staff_name || parsed.uploaded_by || '').trim().toLowerCase();
      if (retBy !== nameLower && parsedName !== nameLower) return false;

      const hAssignId = h.assignment_id || parsed.assignment_id;
      if (assignmentId && hAssignId) {
        return hAssignId === assignmentId;
      }

      const hEventId = parsed.event_id || h.event_id;
      if (eventId && eventId !== 'gen' && hEventId && hEventId !== 'gen' && hEventId !== eventId && hEventId !== `ev_${eventIndex}`) {
        return false;
      }
      return true;
    }).sort((a: any, b: any) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime())[0];

    if (matchingHist) {
      let histStatus = matchingHist.equipment_status;
      try {
        const parsed = JSON.parse(matchingHist.remarks || '{}');
        if (parsed.current_status) histStatus = parsed.current_status;
      } catch (_) {}
      if (histStatus && ['Completed', 'Event Completed', 'Event Ended', 'Event Started', 'Footage Handover', 'Verified Footage'].includes(histStatus)) {
        return histStatus;
      }
    }

    if (sa) {
      if (sa.task_status) return sa.task_status;
      if (sa.assignment_status && !['Assigned', 'Unassigned'].includes(sa.assignment_status)) {
        return sa.assignment_status;
      }
    }

    return 'Pending';
  };

  const getAssignedStaffDetailsForOrder = (ord: any, lead: any) => {
    const orderAssignments = (staffAssignments || []).filter((sa: any) =>
      (sa.order_id === ord.order_id || sa.order_id === ord.lead_id || (ord.lead_id && sa.lead_id === ord.lead_id)) &&
      sa.assignment_status !== 'Cancelled'
    );

    const resolvedEvents = getOrderEventsList(ord, lead);
    const hasEventsAssignments = resolvedEvents.some((ev: any) => ev.assigned_staff_names && ev.assigned_staff_names.trim());

    if (orderAssignments.length === 0 && !hasEventsAssignments) {
      return [];
    }

    const staffDetailsList: { staff_name: string; staff_status: string; event_id?: string; assignment_id?: string }[] = [];
    const targetLeadPkgs = (leadPackages || []).filter((lp: any) => lp.lead_id === (lead?.lead_id || ord.lead_id));
    const teamMembersConfig = extractTeamMembersConfig(lead, targetLeadPkgs);
    const totalEvents = resolvedEvents.length;

    resolvedEvents.forEach((ev: any, evIdx: number) => {
      const evId = String(ev.id || ev.event_id || `ev_${evIdx}`).trim();
      const rawId = ev.id ? String(ev.id).trim() : '';
      const rawEvId = ev.event_id ? String(ev.event_id).trim() : '';

      const otherEventIds = new Set(
        resolvedEvents
          .filter((_: any, oIdx: number) => oIdx !== evIdx)
          .flatMap((oe: any, oIdx: number) => [
            String(oe.id || oe.event_id || `ev_${oIdx}`).trim(),
            oe.id ? String(oe.id).trim() : '',
            oe.event_id ? String(oe.event_id).trim() : '',
            `ev_${oIdx}`
          ])
          .filter(Boolean)
      );

      const evOrderAssignments = orderAssignments.filter((sa: any) => {
        const saEvId = sa.event_id ? String(sa.event_id).trim() : '';
        if (saEvId) {
          if (otherEventIds.has(saEvId)) return false;
          if (saEvId === evId || (rawId && saEvId === rawId) || (rawEvId && saEvId === rawEvId) || saEvId === `ev_${evIdx}`) {
            return true;
          }
        }
        if (sa.assignment_id && ((evId && sa.assignment_id.includes(`-${evId}-`)) || (rawId && sa.assignment_id.includes(`-${rawId}-`)))) {
          return true;
        }
        if (sa.task_id && ((evId && sa.task_id.includes(`_${evId}_`)) || (rawId && sa.task_id.includes(`_${rawId}_`)))) {
          return true;
        }
        if (totalEvents === 1) return true;
        return false;
      });

      const includedRoles = getEventRolesForEvent(ev, evIdx, teamMembersConfig, totalEvents);

      if (evOrderAssignments.length > 0) {
        const taskSlotRoles: { roleName: string; slotNumber: number; taskId: string; assignId: string }[] = [];
        includedRoles.forEach((roleStr: string) => {
          const { qty, text } = parseQtyAndText(roleStr);
          const roleName = (text || roleStr).trim();
          const targetQty = qty || 1;
          for (let q = 1; q <= targetQty; q++) {
            taskSlotRoles.push({
              roleName,
              slotNumber: q,
              taskId: generateDeterministicTaskId(ord.order_id, evId, roleName, q),
              assignId: generateDeterministicAssignmentId(ord.order_id, evId, roleName, q)
            });
          }
        });

        const usedSaIds = new Set<string>();
        taskSlotRoles.forEach(slot => {
          let matchedSa = evOrderAssignments.find((sa: any) => {
            const saId = sa.assignment_id || sa.id;
            if (usedSaIds.has(saId)) return false;
            return (
              sa.task_id === slot.taskId ||
              sa.assignment_id === slot.assignId ||
              ((sa.staff_role || '').trim().toLowerCase() === slot.roleName.toLowerCase() && Number(sa.slot_number || 1) === slot.slotNumber)
            );
          });

          if (!matchedSa && slot.slotNumber === 1) {
            matchedSa = evOrderAssignments.find((sa: any) => {
              const saId = sa.assignment_id || sa.id;
              if (usedSaIds.has(saId)) return false;
              return (
                (sa.staff_role || '').trim().toLowerCase() === slot.roleName.toLowerCase() &&
                (sa.slot_number === undefined || sa.slot_number === null || Number(sa.slot_number) === 1)
              );
            });
          }

          if (matchedSa) {
            usedSaIds.add(matchedSa.assignment_id || matchedSa.id);
            const staffTaskStatus = getStaffTaskStatus(ord.order_id, evId, evIdx, matchedSa.staff_name, ord, matchedSa.assignment_id, slot.roleName);
            staffDetailsList.push({
              staff_name: matchedSa.staff_name,
              staff_status: staffTaskStatus,
              event_id: evId,
              assignment_id: matchedSa.assignment_id
            });
          }
        });
      } else if (ev.assigned_staff_names && ev.assigned_staff_names.trim()) {
        const names = ev.assigned_staff_names.split(',').map((n: string) => n.trim()).filter(Boolean);
        const taskSlotRoles: string[] = [];
        includedRoles.forEach((roleStr: string) => {
          const { qty, text } = parseQtyAndText(roleStr);
          const roleName = (text || roleStr).trim();
          const targetQty = qty || 1;
          for (let q = 0; q < targetQty; q++) {
            taskSlotRoles.push(roleName);
          }
        });

        names.forEach((name: string, nameIdx: number) => {
          const saMatch = orderAssignments.find((sa: any) =>
            sa.staff_name?.toLowerCase() === name.toLowerCase() &&
            (sa.event_id === evId || (ev.id && sa.event_id === String(ev.id)) || sa.event_id === `ev_${evIdx}`)
          );
          const rawTask = taskSlotRoles[nameIdx] || saMatch?.staff_role || 'Staff';
          const parsedRole = parseQtyAndText(rawTask);
          const roleClean = (parsedRole.text || rawTask).trim();
          const staffTaskStatus = getStaffTaskStatus(ord.order_id, evId, evIdx, name, ord, saMatch?.assignment_id, roleClean);
          staffDetailsList.push({
            staff_name: name,
            staff_status: staffTaskStatus,
            event_id: evId,
            assignment_id: saMatch?.assignment_id
          });
        });
      }
    });

    if (orderAssignments.length > 0) {
      orderAssignments.forEach((sa: any, saIdx: number) => {
        const alreadyAdded = staffDetailsList.some(sd =>
          (sd.assignment_id && sa.assignment_id && sd.assignment_id === sa.assignment_id) ||
          (sd.staff_name.toLowerCase() === (sa.staff_name || '').toLowerCase() && sd.event_id === sa.event_id)
        );
        if (!alreadyAdded && sa.staff_name && sa.staff_name.toLowerCase() !== 'unassigned' && sa.staff_name.toLowerCase() !== 'none') {
          const name = sa.staff_name;
          const matchedEv = resolvedEvents.find((e: any, eIdx: number) => {
            const eEvId = String(e.id || e.event_id || `ev_${eIdx}`).trim();
            const eRawId = e.id ? String(e.id).trim() : '';
            const eRawEvId = e.event_id ? String(e.event_id).trim() : '';
            const saEvId = String(sa.event_id || '').trim();
            return saEvId && (saEvId === eEvId || saEvId === eRawId || saEvId === eRawEvId);
          });
          if (totalEvents > 1 && !matchedEv) {
            return;
          }
          const assignedTask = sa.staff_role || 'Staff';
          const staffTaskStatus = getStaffTaskStatus(ord.order_id, sa.event_id, saIdx, name, ord, sa.assignment_id, assignedTask);
          staffDetailsList.push({
            staff_name: name,
            staff_status: staffTaskStatus,
            event_id: sa.event_id || matchedEv?.id || (totalEvents === 1 ? 'ev_0' : ''),
            assignment_id: sa.assignment_id
          });
        }
      });
    }

    return staffDetailsList;
  };

  (orders || []).forEach((o: any) => {
    const lead = findLeadForOrder(o, leads || []);
    const op = (operations || []).find((x: any) => x.order_id === o.order_id);

    const buildOpsRow = (stageLabel: string) => {
      const crewNames = Array.from(new Set([
        ...((staffAssignments || [])
          .filter((sa: any) =>
            (sa.order_id === o.order_id || sa.order_id === o.lead_id || (o.lead_id && sa.lead_id === o.lead_id)) &&
            sa.assignment_status !== 'Cancelled'
          )
          .map((sa: any) => sa.staff_name)),
        op?.photographer_assigned,
        op?.videographer_assigned,
        op?.drone_operator_assigned,
        op?.assistant_assigned,
      ].filter((n: any) => n && typeof n === 'string' && n.trim() && !['unassigned', 'none', 'n/a'].includes(n.trim().toLowerCase()))));

      return {
        id: o.order_id || o.lead_id || Math.random().toString(36).slice(2),
        lead_id: o.lead_id || lead?.lead_id || '',
        order_id: o.order_id || '',
        customer_name: o.customer_name || lead?.customer_name || 'Client',
        mobile: o.customer_phone || o.mobile || lead?.mobile || '',
        custom_event_name: o.custom_event_name || o.event_type || lead?.custom_event_name || lead?.event_type || 'Event',
        event_type: o.event_type || lead?.event_type || '',
        event_date: o.event_date || op?.event_date || lead?.event_date || '',
        assigned_staff: crewNames.length > 0 ? crewNames.join(', ') : 'Not Assigned',
        current_status: stageLabel,
        ops_status: stageLabel,
        created_at: o.created_at || lead?.created_date || lead?.created_at || '',
        updated_at: o.updated_at || op?.updated_at || lead?.updated_at || '',
        rawOrder: o,
        rawLead: lead,
        rawOps: op,
      };
    };

    if (isVerifiedFootageOrder(o)) {
      verifiedFootage.push(buildOpsRow(o.current_stage || 'Verified Footage'));
      return;
    }

    const assignedStaffDetails = getAssignedStaffDetailsForOrder(o, lead);
    const staffStatuses = assignedStaffDetails.map(s => s.staff_status);
    const baseStage = (o.current_stage || (lead ? getLeadCurrentStatus(lead) : 'Order Confirmed')).trim();
    const calculatedStage = getCalculatedOrderStage(baseStage, staffStatuses).trim();
    const normStage = calculatedStage.toLowerCase();

    if (
      normStage === 'verified footage' ||
      normStage === 'footage handover verified' ||
      normStage === 'raw footage received' ||
      getStageRank(calculatedStage) >= 4
    ) {
      verifiedFootage.push(buildOpsRow(calculatedStage));
    } else if (
      normStage === 'footage handover' ||
      normStage === 'equipment handover' ||
      normStage === 'equipment received' ||
      normStage === 'raw footage uploaded'
    ) {
      footageHandover.push(buildOpsRow(calculatedStage));
    } else if (
      normStage === 'event ended' ||
      normStage === 'event end' ||
      normStage === 'event completed' ||
      normStage === 'event complete'
    ) {
      eventEnded.push(buildOpsRow(calculatedStage));
    } else if (
      normStage === 'event started' ||
      normStage === 'event start' ||
      normStage === 'event starting'
    ) {
      eventStarted.push(buildOpsRow(calculatedStage));
    } else if (
      normStage === 'assigned crew' ||
      normStage === 'crew assigned' ||
      normStage === 'staff assigned' ||
      normStage === 'event scheduled' ||
      normStage === 'operations assigned'
    ) {
      assignedCrew.push(buildOpsRow(calculatedStage));
    } else {
      newProjectArrived.push(buildOpsRow(calculatedStage));
    }
  });

  return {
    newProjectArrived,
    assignedCrew,
    eventStarted,
    eventEnded,
    footageHandover,
    verifiedFootage,
  };
}

/**
 * Computes Production Manager Dashboard cards & filtered project lists with 100% parity
 * to `ProductionModule.tsx` (`leads` useMemo + `getAutomatedProductionStatus` +
 * `getProductionStatus` + `isNewProject`..`isClientAcceptance`).
 */
export function computeProductionManagerBuckets(params: {
  orders: any[];
  leads: any[];
  operations: any[];
  production: any[];
  rawFootage: any[];
  editorAssignments: any[];
  quotations?: any[];
  productionStaff?: any[];
  staff?: any[];
  statusHistory?: any[];
  datePreset?: string;
  startDate?: string;
  endDate?: string;
}): ProductionManagerBuckets {
  const {
    orders = [],
    leads: leadsData = [],
    operations = [],
    production = [],
    rawFootage = [],
    editorAssignments = [],
    quotations = [],
    productionStaff = [],
    staff = [],
    statusHistory = [],
    datePreset = 'all',
    startDate = '',
    endDate = '',
  } = params;

  const validProductionStages = [
    'Verified Footage', 'Footage Handover Verified', 'Raw Footage Received', 'Raw Footage Uploaded',
    'Assigned Editor', 'Editor Assigned', 'Assigned',
    'Editing Started', 'Editing In Progress', 'Editing', 'Internal QC Review',
    'Customer Review', 'Client Review Sent', 'Ready For Review', 'Revision Required', 'Revision In Progress',
    'Editing Completed', 'Editing Complete', 'Final Approval',
    'Client Acceptance', 'Order Closed', 'Closed', 'Completed', 'Project Closed', 'Approved', 'Payment Pending'
  ];

  const preProductionStages = [
    'New Lead', 'Follow Up', 'Follow-Up', 'Quotation Sent', 'Booking Requested',
    'Order Confirmed', 'Confirm Order', 'New Order', 'Order Created',
    'Operations Assigned', 'Assigned Crew', 'Staff Assigned', 'Crew Assigned',
    'Event Scheduled', 'Event Started', 'Event Completed', 'Event Ended',
    'Footage Handover'
  ];

  const candidatesMap = new Map<string, {
    key: string;
    lead?: any;
    order?: any;
    prod?: any;
    rawFootage?: any;
    assignments?: any[];
  }>();
  const candidateAliasIndex = new Map<string, any>();

  const registerCandidateAliases = (cand: any) => {
    if (!cand) return;
    const keys: any[] = [
      cand.key,
      cand.order?.order_id,
      cand.order?.lead_id,
      cand.lead?.lead_id,
      cand.lead?.order_id,
      cand.prod?.production_id,
      cand.prod?.tracking_id,
      cand.prod?.order_id,
      cand.prod?.lead_id,
      cand.rawFootage?.tracking_id,
      cand.rawFootage?.order_id,
      cand.rawFootage?.lead_id,
    ];
    for (const k of keys) {
      if (k && !candidateAliasIndex.has(k)) {
        candidateAliasIndex.set(k, cand);
      }
    }
  };

  // Pre-build O(1) lookup maps preserving first-match priority of Array.prototype.find
  const ordersByOrderId = new Map<string, any>();
  const ordersByLeadId = new Map<string, any>();
  for (const o of (orders || [])) {
    if (o?.order_id && !ordersByOrderId.has(o.order_id)) ordersByOrderId.set(o.order_id, o);
    if (o?.lead_id && !ordersByLeadId.has(o.lead_id)) ordersByLeadId.set(o.lead_id, o);
  }

  const leadsByLeadId = new Map<string, any>();
  const leadsByOrderId = new Map<string, any>();
  for (const l of (leadsData || [])) {
    if (l?.lead_id && !leadsByLeadId.has(l.lead_id)) leadsByLeadId.set(l.lead_id, l);
    if (l?.order_id && !leadsByOrderId.has(l.order_id)) leadsByOrderId.set(l.order_id, l);
  }

  const rfByTrackingId = new Map<string, any>();
  const rfByOrderId = new Map<string, any>();
  const rfByLeadId = new Map<string, any>();
  for (const rf of (rawFootage || [])) {
    if (rf?.tracking_id && !rfByTrackingId.has(rf.tracking_id)) rfByTrackingId.set(rf.tracking_id, rf);
    if (rf?.order_id && !rfByOrderId.has(rf.order_id)) rfByOrderId.set(rf.order_id, rf);
    if (rf?.lead_id && !rfByLeadId.has(rf.lead_id)) rfByLeadId.set(rf.lead_id, rf);
  }

  const prodByProdId = new Map<string, any>();
  const prodByTrackingId = new Map<string, any>();
  const prodByOrderId = new Map<string, any>();
  const prodByLeadId = new Map<string, any>();
  for (const p of (production || [])) {
    if (p?.production_id && !prodByProdId.has(p.production_id)) prodByProdId.set(p.production_id, p);
    if (p?.tracking_id && !prodByTrackingId.has(p.tracking_id)) prodByTrackingId.set(p.tracking_id, p);
    if (p?.order_id && !prodByOrderId.has(p.order_id)) prodByOrderId.set(p.order_id, p);
    if (p?.lead_id && !prodByLeadId.has(p.lead_id)) prodByLeadId.set(p.lead_id, p);
  }

  const assignmentsByKey = new Map<string, Set<any>>();
  for (const ea of (editorAssignments || [])) {
    if (ea?.order_id) {
      let s = assignmentsByKey.get(ea.order_id);
      if (!s) { s = new Set(); assignmentsByKey.set(ea.order_id, s); }
      s.add(ea);
    }
    if (ea?.production_id) {
      let s = assignmentsByKey.get(ea.production_id);
      if (!s) { s = new Set(); assignmentsByKey.set(ea.production_id, s); }
      s.add(ea);
    }
  }

  const opsByOrderId = new Map<string, any>();
  for (const op of (operations || [])) {
    if (op?.order_id && !opsByOrderId.has(op.order_id)) opsByOrderId.set(op.order_id, op);
  }

  const prodStagesSet = new Set([
    'verified footage', 'footage handover verified', 'raw footage received', 'raw footage uploaded',
    'assigned editor', 'editor assigned', 'editing started', 'editing in progress',
    'internal qc review', 'customer review', 'client review sent', 'revision required',
    'revision in progress', 'editing completed', 'final approval', 'client acceptance',
    'approved', 'project delivered', 'completed', 'order closed', 'closed'
  ]);
  const statusHistoryByKey = new Map<string, any[]>();
  if (Array.isArray(statusHistory)) {
    for (const h of statusHistory) {
      const st = String(h?.new_status || '').trim().toLowerCase();
      if (!prodStagesSet.has(st)) continue;
      if (h?.order_id) {
        const arr = statusHistoryByKey.get(h.order_id) || [];
        arr.push(h);
        statusHistoryByKey.set(h.order_id, arr);
      }
      if (h?.lead_id && h.lead_id !== h.order_id) {
        const arr = statusHistoryByKey.get(h.lead_id) || [];
        arr.push(h);
        statusHistoryByKey.set(h.lead_id, arr);
      }
    }
  }

  const findOrderByCandidate = (id?: string) => (id ? (ordersByOrderId.get(id) || ordersByLeadId.get(id)) : undefined);

  const getOrCreateCandidate = (key: string) => {
    if (!key) return null;
    let existing = candidatesMap.get(key) || candidateAliasIndex.get(key);
    if (!existing) {
      existing = { key };
      candidatesMap.set(key, existing);
      candidateAliasIndex.set(key, existing);
    }
    return existing;
  };

  (orders || []).forEach(order => {
    const key = order?.order_id || order?.lead_id;
    if (!key) return;
    const cand = getOrCreateCandidate(key);
    if (cand) {
      cand.order = order;
      registerCandidateAliases(cand);
    }
  });

  (rawFootage || []).forEach(rf => {
    const key = rf.order_id || rf.tracking_id;
    if (!key) return;
    const cand = getOrCreateCandidate(key);
    if (cand) {
      cand.rawFootage = rf;
      if (rf.order_id && !cand.order) {
        cand.order = ordersByOrderId.get(rf.order_id);
      }
      registerCandidateAliases(cand);
    }
  });

  (production || []).forEach(p => {
    const matchingRf =
      (p.tracking_id && (rfByTrackingId.get(p.tracking_id) || rfByOrderId.get(p.tracking_id))) ||
      (p.order_id && (rfByOrderId.get(p.order_id) || rfByTrackingId.get(p.order_id))) ||
      (p.production_id && (rfByTrackingId.get(p.production_id) || rfByOrderId.get(p.production_id))) ||
      undefined;

    const prodStripId = p.production_id && p.production_id.startsWith('PRD-') ? p.production_id.slice(4) : '';
    const matchingOrder =
      (p.order_id && ordersByOrderId.get(p.order_id)) ||
      (p.tracking_id && (ordersByOrderId.get(p.tracking_id) || ordersByLeadId.get(p.tracking_id))) ||
      (matchingRf && (ordersByOrderId.get(matchingRf.order_id) || ordersByLeadId.get(matchingRf.lead_id))) ||
      (p.production_id && (
        ordersByOrderId.get(p.production_id) ||
        ordersByLeadId.get(p.production_id) ||
        (prodStripId ? (ordersByLeadId.get(prodStripId) || ordersByOrderId.get(prodStripId)) : undefined)
      )) ||
      undefined;

    const matchingLead =
      (matchingOrder && (leadsByLeadId.get(matchingOrder.lead_id) || leadsByOrderId.get(matchingOrder.order_id))) ||
      (p.lead_id && (leadsByLeadId.get(p.lead_id) || leadsByOrderId.get(p.lead_id))) ||
      (p.tracking_id && (leadsByLeadId.get(p.tracking_id) || leadsByOrderId.get(p.tracking_id))) ||
      undefined;

    const key = matchingOrder?.order_id || matchingLead?.lead_id || p.order_id || matchingRf?.order_id || p.tracking_id || p.production_id;
    if (!key) return;
    const cand = getOrCreateCandidate(key);
    if (cand) {
      if (!cand.prod) {
        cand.prod = p;
      } else {
        const stageRank = (status?: string) => {
          const s = (status || '').toLowerCase().trim();
          if (['order closed', 'closed', 'completed', 'project closed'].includes(s)) return 10;
          if (['client acceptance', 'client accepted', 'approved', 'final approval'].includes(s)) return 9;
          if (['editing completed', 'editing complete'].includes(s)) return 8;
          if (['customer review', 'client review sent', 'revision in progress', 'revision required'].includes(s)) return 7;
          if (['internal qc review'].includes(s)) return 6;
          if (['editing in progress', 'editing started', 'editing'].includes(s)) return 5;
          if (['assigned editor', 'editor assigned', 'assigned'].includes(s)) return 4;
          if (['verified footage', 'footage handover verified', 'raw footage received'].includes(s)) return 3;
          return 1;
        };

        const rankExisting = stageRank(cand.prod.editing_status || cand.prod.production_status);
        const rankNew = stageRank(p.editing_status || p.production_status);

        if (rankNew > rankExisting) {
          cand.prod = {
            ...p,
            ...cand.prod,
            editing_status: p.editing_status,
            production_status: p.production_status,
            current_status: p.current_status,
            editor_assigned: (p.editor_assigned && p.editor_assigned !== 'Unassigned') ? p.editor_assigned : cand.prod.editor_assigned,
            assigned_staff: p.assigned_staff || cand.prod.assigned_staff
          };
        } else {
          cand.prod = {
            ...cand.prod,
            editor_assigned: (cand.prod.editor_assigned && cand.prod.editor_assigned !== 'Unassigned') ? cand.prod.editor_assigned : (p.editor_assigned || 'Unassigned'),
            assigned_staff: cand.prod.assigned_staff || p.assigned_staff,
            raw_footage_location: cand.prod.raw_footage_location || p.raw_footage_location,
            final_consolidated_drive_link: cand.prod.final_consolidated_drive_link || p.final_consolidated_drive_link
          };
        }
      }
      if (matchingOrder && !cand.order) cand.order = matchingOrder;
      if (matchingRf && !cand.rawFootage) cand.rawFootage = matchingRf;
      if (matchingLead && !cand.lead) cand.lead = matchingLead;
      registerCandidateAliases(cand);
    }
  });

  (editorAssignments || []).forEach(ea => {
    const key = ea.order_id || ea.production_id;
    if (!key) return;
    const cand = getOrCreateCandidate(key);
    if (cand) {
      if (!cand.assignments) cand.assignments = [];
      cand.assignments.push(ea);
    }
  });

  (leadsData || []).forEach(l => {
    const key = l.lead_id;
    if (!key) return;
    const cand = getOrCreateCandidate(key);
    if (cand) {
      cand.lead = l;
      registerCandidateAliases(cand);
    }
  });

  const candidatesList: any[] = [];
  const candidatesByOrderIdIdx = new Map<string, any>();
  const candidatesByTrackingIdIdx = new Map<string, any>();

  for (const cand of candidatesMap.values()) {
    if (!cand.rawFootage) {
      cand.rawFootage =
        (cand.order && (
          rfByOrderId.get(cand.order.order_id) ||
          rfByTrackingId.get(cand.order.order_id) ||
          (cand.order.lead_id && rfByLeadId.get(cand.order.lead_id))
        )) ||
        (cand.prod && (
          rfByTrackingId.get(cand.prod.tracking_id) ||
          rfByOrderId.get(cand.prod.tracking_id) ||
          rfByOrderId.get(cand.prod.order_id)
        )) ||
        (cand.lead && (
          rfByLeadId.get(cand.lead.lead_id) ||
          (cand.lead.order_id && rfByOrderId.get(cand.lead.order_id))
        )) ||
        (cand.key && (
          rfByTrackingId.get(cand.key) ||
          rfByOrderId.get(cand.key) ||
          rfByLeadId.get(cand.key)
        )) ||
        undefined;
    }

    if (!cand.order) {
      cand.order =
        (cand.lead && (
          ordersByLeadId.get(cand.lead.lead_id) ||
          ordersByOrderId.get(cand.lead.lead_id) ||
          (cand.lead.order_id && (ordersByOrderId.get(cand.lead.order_id) || ordersByLeadId.get(cand.lead.order_id)))
        )) ||
        (cand.rawFootage && (
          ordersByOrderId.get(cand.rawFootage.order_id) ||
          (cand.rawFootage.lead_id && ordersByLeadId.get(cand.rawFootage.lead_id))
        )) ||
        (cand.prod && (
          ordersByOrderId.get(cand.prod.order_id) ||
          ordersByOrderId.get(cand.prod.tracking_id) ||
          (cand.prod.lead_id && ordersByLeadId.get(cand.prod.lead_id))
        )) ||
        (cand.key && findOrderByCandidate(cand.key)) ||
        undefined;
    }

    if (!cand.lead) {
      cand.lead =
        (cand.order && (
          leadsByLeadId.get(cand.order.lead_id) ||
          leadsByOrderId.get(cand.order.order_id) ||
          (cand.order.order_id && leadsByLeadId.get(cand.order.order_id))
        )) ||
        (cand.rawFootage && (
          leadsByLeadId.get(cand.rawFootage.lead_id) ||
          (cand.rawFootage.order_id && (leadsByOrderId.get(cand.rawFootage.order_id) || leadsByLeadId.get(cand.rawFootage.order_id)))
        )) ||
        (cand.prod && (
          leadsByLeadId.get(cand.prod.lead_id) ||
          leadsByLeadId.get(cand.prod.tracking_id) ||
          (cand.prod.order_id && leadsByOrderId.get(cand.prod.order_id))
        )) ||
        (cand.key && (leadsByLeadId.get(cand.key) || leadsByOrderId.get(cand.key))) ||
        undefined;
    }

    if (!cand.order && cand.lead) {
      cand.order =
        (cand.lead.lead_id && (ordersByLeadId.get(cand.lead.lead_id) || ordersByOrderId.get(cand.lead.lead_id))) ||
        (cand.lead.order_id && (ordersByOrderId.get(cand.lead.order_id) || ordersByLeadId.get(cand.lead.order_id))) ||
        undefined;
    }

    if (!cand.prod) {
      cand.prod =
        (cand.rawFootage && (
          prodByTrackingId.get(cand.rawFootage.tracking_id) ||
          prodByOrderId.get(cand.rawFootage.order_id) ||
          prodByTrackingId.get(cand.rawFootage.order_id)
        )) ||
        (cand.order && (
          prodByOrderId.get(cand.order.order_id) ||
          prodByTrackingId.get(cand.order.order_id) ||
          prodByProdId.get(cand.order.order_id) ||
          (cand.order.lead_id && prodByLeadId.get(cand.order.lead_id)) ||
          prodByProdId.get(`PRD-${cand.order.order_id}`)
        )) ||
        (cand.lead && (
          prodByTrackingId.get(cand.lead.lead_id) ||
          prodByLeadId.get(cand.lead.lead_id) ||
          prodByProdId.get(`PRD-${cand.lead.lead_id}`)
        )) ||
        undefined;
    }

    if (!cand.assignments || cand.assignments.length === 0) {
      const orderId = cand.order?.order_id || cand.prod?.order_id || cand.prod?.tracking_id;
      const prodId = cand.prod?.production_id;
      const combined = new Set<any>();
      if (orderId) {
        const s = assignmentsByKey.get(orderId);
        if (s) s.forEach(item => combined.add(item));
      }
      if (prodId) {
        const s = assignmentsByKey.get(prodId);
        if (s) s.forEach(item => combined.add(item));
      }
      cand.assignments = Array.from(combined);
    }

    const orderStage = cand.order?.current_stage;
    const prodStatus = cand.prod?.editing_status || cand.prod?.production_status;
    const leadStatus = cand.lead?.status || cand.lead?.current_status;

    const hasAssignments = cand.assignments && cand.assignments.length > 0;
    const hasVerifiedRawFootage = !!cand.rawFootage && (cand.rawFootage.raw_received === true || cand.rawFootage.status === 'Received');
    const isProdStage = validProductionStages.includes(prodStatus) || validProductionStages.includes(orderStage) || validProductionStages.includes(leadStatus);
    const currentPrimaryStage = (orderStage || leadStatus || prodStatus || '').trim();

    if (preProductionStages.includes(currentPrimaryStage) && !validProductionStages.includes(orderStage) && !validProductionStages.includes(leadStatus)) {
      continue;
    }

    if (!isProdStage && !hasAssignments && !hasVerifiedRawFootage) {
      continue;
    }

    const l = cand.lead;
    const order = cand.order;
    const prod = cand.prod;
    const rf = cand.rawFootage;

    const trackingId = order?.order_id || rf?.tracking_id || prod?.tracking_id || l?.lead_id || cand.key;
    const prodId = prod?.production_id || `PRD-${trackingId}`;
    const computedStatus = prod?.editing_status || prod?.production_status || order?.current_stage || l?.current_status || l?.status || 'Pending';

    const eventsList = extractEventsList(l, order);
    const matchedEvt = prod?.event_id
      ? eventsList.find((e: any) => String(e.id || e.event_id || '').trim() === String(prod.event_id).trim())
      : null;
    const hasMultipleEvents = !matchedEvt && eventsList.length > 1;
    const primaryEvent = matchedEvt || eventsList[0] || null;
    const evtId = primaryEvent ? (primaryEvent.id || primaryEvent.event_id || 'EVT-01') : (prod?.event_id || order?.event_type || l?.event_type || 'EVT-01');
    const evtName = matchedEvt
      ? (matchedEvt.event_name || matchedEvt.event_type || '')
      : (hasMultipleEvents ? 'Multiple Events' : (primaryEvent ? (primaryEvent.event_name || primaryEvent.event_type || '') : (prod?.custom_event_name || order?.custom_event_name || l?.custom_event_name || order?.event_type || l?.event_type || 'Event')));
    const evtDate = matchedEvt
      ? (matchedEvt.event_date || '')
      : (hasMultipleEvents ? (eventsList.map((e: any) => e.event_date).filter(Boolean).join(', ') || 'Multiple Dates') : (primaryEvent ? primaryEvent.event_date : (order?.event_date || l?.event_date || '')));
    const evtTime = matchedEvt
      ? (matchedEvt.event_time || matchedEvt.event_start_time || '')
      : (hasMultipleEvents ? 'Multiple Times' : (primaryEvent ? (primaryEvent.event_time || primaryEvent.event_start_time || '') : (order?.event_time || l?.event_time || '')));

    let computedTargetDate = '';
    if (cand.assignments && cand.assignments.length > 0 && cand.assignments[0].target_finish_date) {
      computedTargetDate = cand.assignments[0].target_finish_date;
    } else if (prod?.target_delivery_date) {
      computedTargetDate = prod.target_delivery_date;
    } else if (prod?.expected_delivery_date) {
      computedTargetDate = prod.expected_delivery_date;
    } else if (l?.delivery_target_date) {
      computedTargetDate = l.delivery_target_date;
    }

    const realOrderId = order?.order_id ||
      l?.order_id ||
      (prod?.order_id && !prod.order_id.startsWith('TRK-') ? prod.order_id : '') ||
      (rf?.order_id && !rf.order_id.startsWith('TRK-') ? rf.order_id : '') ||
      l?.lead_id ||
      trackingId;

    const realCustomerName = order?.customer_name ||
      order?.client_name ||
      l?.customer_name ||
      l?.client_name ||
      l?.name ||
      (prod?.customer_name && prod.customer_name !== 'Client' ? prod.customer_name : '') ||
      'Client';

    const realCustomerMobile = order?.customer_phone ||
      order?.mobile ||
      order?.phone ||
      order?.whatsapp_number ||
      l?.mobile ||
      l?.whatsapp_number ||
      l?.customer_phone ||
      l?.phone ||
      (prod?.customer_mobile && prod.customer_mobile !== 'No contact phone' ? prod.customer_mobile : '') ||
      '';

    let transferTimestamp = 0;
    const targetOrdId = realOrderId || order?.order_id || l?.order_id || prod?.order_id || rf?.order_id || trackingId;
    const targetLdId = l?.lead_id || order?.lead_id || prod?.lead_id || rf?.lead_id;

    const candidateTimestamps: number[] = [];

    if (statusHistoryByKey.size > 0) {
      const seenHist = new Set<any>();
      if (targetOrdId) {
        for (const h of (statusHistoryByKey.get(targetOrdId) || [])) seenHist.add(h);
      }
      if (targetLdId) {
        for (const h of (statusHistoryByKey.get(targetLdId) || [])) seenHist.add(h);
      }
      seenHist.forEach((h: any) => {
        if (evtId && evtId !== 'MULTIPLE' && h.event_id && String(h.event_id) !== String(evtId)) return;
        if (h.created_at) {
          const t = new Date(h.created_at).getTime();
          if (!isNaN(t) && t > 0) candidateTimestamps.push(t);
        }
      });
    }

    if (prod) {
      if (prod.created_at) {
        const t = new Date(prod.created_at).getTime();
        if (!isNaN(t) && t > 0) candidateTimestamps.push(t);
      }
      if (prod.updated_at) {
        const t = new Date(prod.updated_at).getTime();
        if (!isNaN(t) && t > 0) candidateTimestamps.push(t);
      }
    }
    if (rf) {
      if (rf.uploaded_date) {
        const t = new Date(rf.uploaded_date).getTime();
        if (!isNaN(t) && t > 0) candidateTimestamps.push(t);
      }
      if (rf.created_at) {
        const t = new Date(rf.created_at).getTime();
        if (!isNaN(t) && t > 0) candidateTimestamps.push(t);
      }
    }
    if (order?.updated_at) {
      const t = new Date(order.updated_at).getTime();
      if (!isNaN(t) && t > 0) candidateTimestamps.push(t);
    }
    if (l?.updated_at) {
      const t = new Date(l.updated_at).getTime();
      if (!isNaN(t) && t > 0) candidateTimestamps.push(t);
    }
    const op = targetOrdId ? opsByOrderId.get(targetOrdId) : undefined;
    if (op?.updated_at) {
      const t = new Date(op.updated_at).getTime();
      if (!isNaN(t) && t > 0) candidateTimestamps.push(t);
    }
    if (order?.created_at) {
      const t = new Date(order.created_at).getTime();
      if (!isNaN(t) && t > 0) candidateTimestamps.push(t);
    }
    if (l?.created_at) {
      const t = new Date(l.created_at).getTime();
      if (!isNaN(t) && t > 0) candidateTimestamps.push(t);
    }

    transferTimestamp = candidateTimestamps.length > 0 ? Math.max(...candidateTimestamps) : 0;

    const candidateObj = {
      ...(prod || {}),
      production_id: prodId,
      tracking_id: trackingId,
      order_id: realOrderId,
      lead_id: l?.lead_id || order?.lead_id || trackingId,
      event_id: hasMultipleEvents ? 'MULTIPLE' : evtId,
      custom_event_name: evtName,
      events: eventsList,
      customer_name: realCustomerName,
      customer_mobile: realCustomerMobile,
      editor_assigned: prod?.editor_assigned || l?.assigned_editor || 'Unassigned',
      assigned_staff: prod?.assigned_staff || l?.assigned_editors || '',
      raw_footage_location: prod?.raw_footage_location || rf?.server_path || order?.raw_footage_link || '',
      editing_status: computedStatus,
      remarks: prod?.remarks || l?.remarks || order?.remarks || '',
      project_priority: prod?.project_priority || 'Medium',
      target_delivery_date: computedTargetDate,
      expected_delivery_date: prod?.expected_delivery_date || computedTargetDate,
      event_date: evtDate,
      event_time: evtTime,
      production_entry_timestamp: transferTimestamp,
      created_at: prod?.created_at || (transferTimestamp > 0 ? new Date(transferTimestamp).toISOString() : order?.created_at || l?.created_at || new Date().toISOString()),
      updated_at: prod?.updated_at || (transferTimestamp > 0 ? new Date(transferTimestamp).toISOString() : order?.updated_at || l?.updated_at || new Date().toISOString())
    };

    const existing =
      (candidateObj.order_id && candidatesByOrderIdIdx.get(candidateObj.order_id)) ||
      (candidateObj.tracking_id && candidatesByTrackingIdIdx.get(candidateObj.tracking_id));

    if (existing) {
      if (candidateObj.events && candidateObj.events.length > (existing.events?.length || 0)) {
        existing.events = candidateObj.events;
      }
      if (candidateObj.editor_assigned && candidateObj.editor_assigned !== 'Unassigned' && existing.editor_assigned === 'Unassigned') {
        existing.editor_assigned = candidateObj.editor_assigned;
      }
      if (candidateObj.raw_footage_location && !existing.raw_footage_location) {
        existing.raw_footage_location = candidateObj.raw_footage_location;
      }
    } else {
      candidatesList.push(candidateObj);
      if (candidateObj.order_id && !candidatesByOrderIdIdx.has(candidateObj.order_id)) {
        candidatesByOrderIdIdx.set(candidateObj.order_id, candidateObj);
      }
      if (candidateObj.tracking_id && !candidatesByTrackingIdIdx.has(candidateObj.tracking_id)) {
        candidatesByTrackingIdIdx.set(candidateObj.tracking_id, candidateObj);
      }
    }
  }

  candidatesList.sort((a, b) => {
    const timeA = a.production_entry_timestamp || (a.created_at ? new Date(a.created_at).getTime() : 0);
    const timeB = b.production_entry_timestamp || (b.created_at ? new Date(b.created_at).getTime() : 0);
    if (timeA !== timeB && timeA > 0 && timeB > 0) {
      return timeB - timeA;
    }
    if (timeA > 0 && timeB === 0) return -1;
    if (timeB > 0 && timeA === 0) return 1;
    const idA = String(a.order_id || a.tracking_id || a.production_id || '');
    const idB = String(b.order_id || b.tracking_id || b.production_id || '');
    return compareAlphanumeric(idB, idA);
  });

  const resolveOrderAndLead = (prodItem: any) => {
    if (!prodItem) return { order: undefined, lead: undefined };

    let order = (orders || []).find(o =>
      (prodItem.order_id && o.order_id === prodItem.order_id) ||
      (prodItem.tracking_id && (o.order_id === prodItem.tracking_id || o.lead_id === prodItem.tracking_id)) ||
      (prodItem.lead_id && (o.lead_id === prodItem.lead_id || o.order_id === prodItem.lead_id)) ||
      (prodItem.production_id && (
        o.order_id === prodItem.production_id ||
        o.lead_id === prodItem.production_id ||
        (prodItem.production_id.startsWith('PRD-') && (o.order_id === prodItem.production_id.replace(/^PRD-/, '') || o.lead_id === prodItem.production_id.replace(/^PRD-/, '')))
      ))
    );

    const rf = (rawFootage || []).find(f =>
      (prodItem.tracking_id && (f.tracking_id === prodItem.tracking_id || f.order_id === prodItem.tracking_id)) ||
      (prodItem.order_id && (f.order_id === prodItem.order_id || f.tracking_id === prodItem.order_id)) ||
      (prodItem.production_id && (
        f.tracking_id === prodItem.production_id ||
        f.order_id === prodItem.production_id ||
        (prodItem.production_id.startsWith('PRD-') && (f.tracking_id === prodItem.production_id.replace(/^PRD-/, '') || f.order_id === prodItem.production_id.replace(/^PRD-/, '')))
      ))
    );

    if (!order && rf) {
      order = (orders || []).find(o =>
        (rf.order_id && (o.order_id === rf.order_id || o.lead_id === rf.order_id)) ||
        (rf.lead_id && (o.lead_id === rf.lead_id || o.order_id === rf.lead_id)) ||
        (rf.tracking_id && (o.order_id === rf.tracking_id || o.lead_id === rf.tracking_id))
      );
    }

    if (!order) {
      const ea = (editorAssignments || []).find(a =>
        (prodItem.production_id && (a.production_id === prodItem.production_id || a.order_id === prodItem.production_id)) ||
        (prodItem.tracking_id && (a.production_id === prodItem.tracking_id || a.order_id === prodItem.tracking_id)) ||
        (prodItem.order_id && (a.order_id === prodItem.order_id || a.production_id === prodItem.order_id))
      );
      if (ea && (ea.order_id || ea.production_id)) {
        order = (orders || []).find(o =>
          o.order_id === ea.order_id ||
          o.lead_id === ea.order_id ||
          o.order_id === ea.production_id ||
          o.lead_id === ea.production_id
        );
      }
    }

    if (!order) {
      const op = (operations || []).find(o =>
        (prodItem.order_id && o.order_id === prodItem.order_id) ||
        (prodItem.tracking_id && (o.order_id === prodItem.tracking_id || o.lead_id === prodItem.tracking_id)) ||
        (rf?.order_id && (o.order_id === rf.order_id || o.lead_id === rf.order_id)) ||
        (rf?.tracking_id && (o.order_id === rf.tracking_id || o.lead_id === rf.tracking_id))
      );
      if (op) {
        order = (orders || []).find(o => o.order_id === op.order_id || o.lead_id === op.order_id);
      }
    }

    const lead = (leadsData || []).find(l =>
      (order?.lead_id && l.lead_id === order.lead_id) ||
      (order?.order_id && (l.order_id === order.order_id || l.lead_id === order.order_id)) ||
      (prodItem.lead_id && (l.lead_id === prodItem.lead_id || l.order_id === prodItem.lead_id)) ||
      (prodItem.order_id && (l.order_id === prodItem.order_id || l.lead_id === prodItem.order_id)) ||
      (prodItem.tracking_id && (l.lead_id === prodItem.tracking_id || l.order_id === prodItem.tracking_id || l.tracking_id === prodItem.tracking_id)) ||
      (rf?.lead_id && (l.lead_id === rf.lead_id || l.order_id === rf.lead_id)) ||
      (rf?.order_id && (l.order_id === rf.order_id || l.lead_id === rf.order_id))
    );

    if (!order && lead) {
      order = (orders || []).find(o =>
        (lead.lead_id && (o.lead_id === lead.lead_id || o.order_id === lead.lead_id)) ||
        (lead.order_id && (o.order_id === lead.order_id || o.lead_id === lead.order_id))
      );
    }

    if (!order && quotations && quotations.length > 0) {
      const q = quotations.find(quo =>
        (prodItem.order_id && quo.order_id === prodItem.order_id) ||
        (prodItem.lead_id && (quo.lead_id === prodItem.lead_id || quo.order_id === prodItem.lead_id)) ||
        (lead?.lead_id && (quo.lead_id === lead.lead_id || quo.order_id === lead.lead_id)) ||
        (lead?.order_id && (quo.order_id === lead.order_id || quo.lead_id === lead.order_id)) ||
        (rf?.order_id && (quo.order_id === rf.order_id || quo.lead_id === rf.order_id))
      );
      if (q) {
        order = (orders || []).find(o =>
          (q.order_id && o.order_id === q.order_id) ||
          (q.lead_id && (o.lead_id === q.lead_id || o.order_id === q.lead_id))
        );
      }
    }

    return { order, lead };
  };

  const getProductionStatus = (prod: any): string => {
    const { order, lead } = resolveOrderAndLead(prod);
    if (order && ['Order Closed', 'Closed', 'Completed', 'Project Closed'].includes(order.current_stage)) {
      return 'Order Closed';
    }
    if (lead && ['Order Closed', 'Closed', 'Completed', 'Project Closed'].includes(lead.status)) {
      return 'Order Closed';
    }

    const status = (prod.editing_status || prod.current_status || prod.production_status || order?.current_stage || lead?.status || 'Pending') as string;

    const assignments = (editorAssignments || []).filter(a =>
      a.production_id === prod.production_id ||
      a.production_id === prod.order_id ||
      a.production_id === prod.tracking_id ||
      a.order_id === prod.order_id ||
      a.order_id === prod.tracking_id
    );
    if (assignments && assignments.length > 0) return 'Assigned Editor';

    if (['Raw Footage Received', 'Verified Footage', 'Footage Handover Verified', 'Raw Footage Uploaded'].includes(status)) return 'Verified Footage';
    if (['Editor Assigned', 'Assigned Editor', 'Assigned'].includes(status)) return 'Assigned Editor';
    if (['Editing Started', 'Editing', 'Editing In Progress'].includes(status)) return 'Editing Started';
    if (['Internal QC Review'].includes(status)) return 'Internal QC Review';
    if (['Ready For Review', 'Client Review Sent', 'Customer Review'].includes(status)) return 'Customer Review';
    if (['Editing Completed', 'Editing Complete'].includes(status)) return 'Editing Completed';
    if (['Client Acceptance', 'Client Accepted'].includes(status)) return 'Client Acceptance';
    if (['Revision Required'].includes(status)) return 'Revision Required';
    if (['Revision In Progress'].includes(status)) return 'Revision In Progress';
    if (['Approved', 'Final Approval'].includes(status)) return 'Final Approval';
    if (['Delivered', 'Project Delivered', 'Payment Pending'].includes(status)) return 'Project Delivered';
    if (['Order Closed'].includes(status)) return 'Order Closed';
    if (['Closed', 'Project Closed', 'Completed', 'Project Completed'].includes(status)) return 'Completed';
    if (['Project Cancelled', 'Cancelled', 'Canceled'].includes(status)) return 'Project Cancelled';
    if (['Confirm Order', 'Order Confirmed'].includes(status)) return 'Order Confirmed';
    if (['Operations Assigned'].includes(status)) return 'Operations Assigned';
    if (['Assigned Crew', 'Staff Assigned', 'Crew Assigned'].includes(status)) return 'Assigned Crew';
    if (['Event Scheduled'].includes(status)) return 'Event Scheduled';
    if (['Event Started', 'Event Start'].includes(status)) return 'Event Started';
    if (['Event Ended', 'Event End', 'Event Completed', 'Event Complete'].includes(status)) return 'Event Completed';
    if (['Footage Handover'].includes(status)) return 'Footage Handover';
    if (['Pending', 'New Project', 'New Project Arrived', 'New Lead', 'Follow Up'].includes(status)) return 'Pending';
    return status;
  };

  const getAutomatedProductionStatus = (prod: any): string => {
    const baseStatus = (prod.editing_status || 'Pending') as string;
    const { order, lead } = resolveOrderAndLead(prod);
    if (order && ['Order Closed', 'Closed', 'Completed', 'Project Closed'].includes(order.current_stage)) {
      return 'Order Closed';
    }
    if (lead && ['Order Closed', 'Closed', 'Completed', 'Project Closed'].includes(lead.status)) {
      return 'Order Closed';
    }
    if (['Order Closed', 'Closed', 'Completed', 'Project Closed'].includes(baseStatus)) {
      return 'Order Closed';
    }
    if (
      baseStatus === 'Client Accepted' ||
      prod.production_status === 'Client Accepted' ||
      prod.current_status === 'Client Accepted' ||
      baseStatus === 'Client Acceptance' ||
      prod.production_status === 'Client Acceptance' ||
      prod.current_status === 'Client Acceptance'
    ) {
      return 'Client Acceptance';
    }

    const assignments = (editorAssignments || []).filter(a =>
      a.production_id === prod.production_id ||
      a.production_id === prod.order_id ||
      a.production_id === prod.tracking_id ||
      a.order_id === prod.order_id ||
      a.order_id === prod.tracking_id
    );

    if (assignments.length > 0) {
      const getTaskStageRank = (st: string, driveLink?: string) => {
        const status = st || '';
        if (['Client Accepted', 'Client Acceptance'].includes(status)) return 5;
        if (['Completed', 'Editing Completed', 'Editing Complete'].includes(status)) return 4;
        if (['Customer Review', 'Client Review', 'Client Review Sent'].includes(status) || (driveLink && driveLink.trim() !== '')) return 3;
        if (['Editing Started', 'In Progress', 'Editing In Progress'].includes(status)) return 2;
        if (['Assigned Editor', 'Editor Assigned', 'Assigned'].includes(status)) return 1;
        return 0;
      };

      const ranks = assignments.map(a => getTaskStageRank(a.status, a.edited_drive_link));
      const minRank = Math.min(...ranks);

      if (minRank >= 5) return 'Client Acceptance';
      if (minRank >= 4) return 'Editing Completed';
      if (minRank >= 3) return 'Customer Review';
      if (minRank >= 2) return 'Editing Started';
      if (minRank >= 1) return 'Assigned Editor';
    }

    if (['Raw Footage Received', 'Verified Footage', 'Footage Handover Verified', 'Raw Footage Uploaded'].includes(baseStatus)) return 'Verified Footage';
    if (['Confirm Order', 'Order Confirmed'].includes(baseStatus)) return 'Order Confirmed';
    if (['Operations Assigned'].includes(baseStatus)) return 'Operations Assigned';
    if (['Assigned Crew', 'Staff Assigned', 'Crew Assigned'].includes(baseStatus)) return 'Assigned Crew';
    if (['Event Scheduled'].includes(baseStatus)) return 'Event Scheduled';
    if (['Event Started', 'Event Start'].includes(baseStatus)) return 'Event Started';
    if (['Event Completed', 'Event Complete', 'Event Ended', 'Event End'].includes(baseStatus)) return 'Event Completed';
    if (['Footage Handover'].includes(baseStatus)) return 'Footage Handover';
    if (['Pending', 'New Project', 'New Project Arrived', 'New Lead', 'Follow Up'].includes(baseStatus)) return 'Pending';

    return baseStatus;
  };

  const isClientAcceptance = (prod: any) => {
    const autoS = getAutomatedProductionStatus(prod);
    const s = getProductionStatus(prod);
    const raw = (prod.editing_status || '') as string;
    return (
      autoS === 'Client Acceptance' ||
      s === 'Client Acceptance' ||
      s === 'Final Approval' ||
      s === 'Project Delivered' ||
      s === 'Order Closed' ||
      s === 'Completed' ||
      ['Client Acceptance', 'Client Accepted', 'Approved', 'Final Approval', 'Delivered', 'Project Delivered', 'Completed', 'Project Completed', 'Order Closed', 'Closed', 'Project Closed'].includes(raw)
    );
  };

  const isEditingCompleted = (prod: any) => {
    if (isClientAcceptance(prod)) return false;
    const autoS = getAutomatedProductionStatus(prod);
    const s = getProductionStatus(prod);
    const raw = (prod.editing_status || '') as string;
    return autoS === 'Editing Completed' || s === 'Editing Completed' || ['Editing Completed', 'Editing Complete'].includes(raw);
  };

  const isCustomerReview = (prod: any) => {
    if (isClientAcceptance(prod) || isEditingCompleted(prod)) return false;
    const autoS = getAutomatedProductionStatus(prod);
    const s = getProductionStatus(prod);
    const raw = (prod.editing_status || '') as string;
    return (
      autoS === 'Customer Review' ||
      s === 'Customer Review' ||
      s === 'Client Review Sent' ||
      ['Customer Review', 'Client Review', 'Client Review Sent', 'Ready For Review', 'Revision Required', 'Revision'].includes(raw)
    );
  };

  const isEditingStarted = (prod: any) => {
    if (isClientAcceptance(prod) || isEditingCompleted(prod) || isCustomerReview(prod)) return false;
    const autoS = getAutomatedProductionStatus(prod);
    const s = getProductionStatus(prod);
    const raw = (prod.editing_status || '') as string;
    return (
      autoS === 'Editing Started' ||
      s === 'Editing Started' ||
      s === 'Internal QC Review' ||
      ['Editing Started', 'Editing', 'Editing In Progress', 'In Progress', 'Internal QC Review', 'Revision In Progress'].includes(raw)
    );
  };

  const isNewProject = (prod: any) => {
    if (isClientAcceptance(prod) || isEditingCompleted(prod) || isCustomerReview(prod) || isEditingStarted(prod)) return false;
    const autoS = getAutomatedProductionStatus(prod);
    const s = getProductionStatus(prod);
    const raw = (prod.editing_status || '') as string;
    return (
      autoS === 'Verified Footage' ||
      autoS === 'Raw Footage Received' ||
      autoS === 'Assigned Editor' ||
      s === 'Verified Footage' ||
      s === 'Raw Footage Received' ||
      s === 'Assigned Editor' ||
      ['Raw Footage Received', 'Verified Footage', 'Footage Handover Verified', 'Editor Assigned', 'Assigned Editor', 'Pending', 'Footage Handover', 'New Project', 'New Project Arrived'].includes(raw)
    );
  };

  const isProductionStaffAssignment = (a: any) => {
    if (!a) return false;
    const sName = (a.staff_name || a.name || '').trim();
    const sId = (a.staff_id || '').trim();
    const prodStaffRec = (productionStaff || []).find(s => (sId && s.staff_id === sId) || (sName && s.name && s.name.toLowerCase() === sName.toLowerCase()));
    const genStaffRec = (staff || []).find(s => (sId && s.staff_id === sId) || (sName && s.name && s.name.toLowerCase() === sName.toLowerCase()));
    const dept = (prodStaffRec?.department || genStaffRec?.department || a.department || '').trim().toLowerCase();
    const role = (prodStaffRec?.role || prodStaffRec?.production_role_speciality || genStaffRec?.role || a.staff_role || a.speciality || '').trim().toLowerCase();
    const nonProdRoles = ['photographer', 'cinematographer', 'drone operator', 'dop', 'camera', 'camera operator', 'operation staff', 'operations executive', 'operation manager', 'venue manager', 'operations', 'sales', 'sales executive', 'sales staff', 'sales manager', 'accountant'];
    if (dept === 'operations' || dept === 'operation' || dept === 'sales' || dept === 'accounts' || dept === 'hr') return false;
    if (nonProdRoles.some(r => role.includes(r))) return false;
    if (prodStaffRec) return true;
    if (dept.includes('production') || dept.includes('editing') || dept.includes('post')) return true;
    const prodRoles = ['editor', 'editing', 'album', 'teaser', 'colorist', 'audio', 'sound', 'designer', 'quality', 'qa', 'promo', 'trailer', 'post production', 'production', 'retoucher'];
    if (prodRoles.some(r => role.includes(r))) return true;
    if (genStaffRec) {
      const gDept = (genStaffRec.department || '').toLowerCase();
      const gRole = (genStaffRec.role || '').toLowerCase();
      if (gDept.includes('operation') || gDept.includes('sales') || nonProdRoles.some(r => gRole.includes(r))) return false;
      if (gDept.includes('production') || prodRoles.some(r => gRole.includes(r))) return true;
    }
    return true;
  };

  const getAssignedEditorsText = (prod: any): string => {
    const fromAssignments = (editorAssignments || []).filter(a =>
      (a.production_id === prod.production_id ||
       a.production_id === prod.order_id ||
       a.production_id === prod.tracking_id ||
       a.order_id === prod.order_id ||
       a.order_id === prod.tracking_id) &&
      isProductionStaffAssignment(a)
    );
    if (fromAssignments.length > 0) {
      const names = Array.from(new Set(fromAssignments.map(a => a.staff_name).filter(Boolean)));
      if (names.length > 0) return names.join(', ');
    }
    const staffStr = prod.assigned_staff || prod.editor_assigned;
    if (staffStr && staffStr !== 'Unassigned') {
      return staffStr;
    }
    return 'Unassigned';
  };

  const getTargetDeliveryDate = (prod: any): string => {
    if (editorAssignments && editorAssignments.length > 0) {
      const prodOrderId = prod.order_id || prod.tracking_id || prod.production_id;
      const matching = editorAssignments.filter(a =>
        a.production_id === prod.production_id ||
        a.production_id === prod.tracking_id ||
        a.production_id === prodOrderId ||
        a.order_id === prodOrderId ||
        a.order_id === prod.tracking_id ||
        a.order_id === prod.production_id
      );
      if (matching.length > 0) {
        const refined = (prod.event_id && prod.event_id !== 'MULTIPLE')
          ? (matching.filter(a => a.event_id === prod.event_id).length > 0 ? matching.filter(a => a.event_id === prod.event_id) : matching)
          : matching;
        const valid = refined.map(a => a.target_finish_date).filter((d: any) => d && typeof d === 'string' && !['N/A', '—', 'Pending', 'Not Set', ''].includes(d.trim()));
        if (valid.length > 0) return valid[0];
        const anyValid = matching.map(a => a.target_finish_date).filter((d: any) => d && typeof d === 'string' && !['N/A', '—', 'Pending', 'Not Set', ''].includes(d.trim()));
        if (anyValid.length > 0) return anyValid[0];
      }
    }
    if (prod.target_delivery_date && !['N/A', '—', 'Pending', 'Not Set', ''].includes(String(prod.target_delivery_date).trim())) {
      return prod.target_delivery_date;
    }
    if (prod.expected_delivery_date && !['N/A', '—', 'Pending', 'Not Set', ''].includes(String(prod.expected_delivery_date).trim())) {
      return prod.expected_delivery_date;
    }
    return '';
  };

  const isProjectOverdue = (prod: any): boolean => {
    if (isClientAcceptance(prod) || isEditingCompleted(prod)) return false;
    const { order, lead } = resolveOrderAndLead(prod);
    return isProductionEditingOverdue({
      prod,
      order,
      lead,
      displayStatus: getAutomatedProductionStatus(prod),
      productionStatus: getProductionStatus(prod),
      targetDeliveryDate: getTargetDeliveryDate(prod),
    });
  };

  const isWithinDateFilter = (prod: any) => {
    if (datePreset === 'all' || (!startDate && !endDate)) return true;
    const { order, lead } = resolveOrderAndLead(prod);
    const eventDate = order?.event_date || prod.event_date || lead?.event_date || prod.created_at || order?.created_at || '';
    return isWithinInclusiveDateRange(eventDate, startDate, endDate);
  };

  const filteredProductionLeads = candidatesList.filter(isWithinDateFilter);

  const mapProdToRow = (prod: any) => {
    const { order, lead } = resolveOrderAndLead(prod);
    const displayStatus = getAutomatedProductionStatus(prod);
    const productionStatus = getProductionStatus(prod);
    const editorsText = getAssignedEditorsText(prod);
    const deliveryDate = getTargetDeliveryDate(prod);
    const deliveryStatusInfo = getProductionDeliveryStatus({
      prod,
      order,
      displayStatus,
      productionStatus,
      deliveryDate,
      assignedEditorsText: editorsText,
    });
    const valUploads = (prod.validated_server_uploads && typeof prod.validated_server_uploads === 'object') ? prod.validated_server_uploads : {};
    const proofUrl =
      prod.proof_url ||
      prod.proof_link ||
      prod.delivery_link ||
      prod.client_communication_proof ||
      prod.server_link ||
      valUploads.server_link ||
      '';

    const dueTime = parseDeadlineDateTimestamp(
      deliveryDate ||
      prod.target_delivery_date ||
      prod.expected_delivery_date ||
      lead?.delivery_target_date ||
      ''
    );
    const todayMidnight = new Date();
    todayMidnight.setHours(0, 0, 0, 0);
    const overdueDaysCalc =
      dueTime > 0 && dueTime < todayMidnight.getTime()
        ? Math.max(0, Math.round((todayMidnight.getTime() - dueTime) / (1000 * 60 * 60 * 24)))
        : 0;

    return {
      ...prod,
      id: prod.production_id || prod.order_id || prod.tracking_id,
      production_id: prod.production_id,
      lead_id: prod.lead_id || lead?.lead_id || order?.lead_id || '',
      order_id: prod.order_id || order?.order_id || prod.tracking_id || '',
      customer_name: prod.customer_name || order?.customer_name || lead?.customer_name || 'Client',
      custom_event_name: prod.custom_event_name || order?.custom_event_name || order?.event_type || lead?.custom_event_name || lead?.event_type || 'Event Project',
      event_date: prod.event_date || order?.event_date || lead?.event_date || '',
      delivery_date: deliveryDate,
      delivery_status: deliveryStatusInfo.label,
      delivery_status_tone: deliveryStatusInfo.tone,
      overdue_days: overdueDaysCalc,
      editor: editorsText,
      assigned_editor: editorsText,
      prod_status: displayStatus,
      current_status: displayStatus,
      proof_url: proofUrl,
      rawProd: prod,
      rawOrder: order,
      rawLead: lead,
    };
  };

  const allProductionProjects = filteredProductionLeads.map(mapProdToRow);
  const newProjectReceived = filteredProductionLeads.filter(isNewProject).map(mapProdToRow);
  const editingStarted = filteredProductionLeads.filter(isEditingStarted).map(mapProdToRow);
  const customerReview = filteredProductionLeads.filter(isCustomerReview).map(mapProdToRow);
  const editingCompleted = filteredProductionLeads.filter(isEditingCompleted).map(mapProdToRow);
  const clientAcceptance = filteredProductionLeads.filter(isClientAcceptance).map(mapProdToRow);
  const projectOverdue = [...filteredProductionLeads.filter(isProjectOverdue)]
    .sort((a, b) => {
      const targetA = getTargetDeliveryDate(a);
      const targetB = getTargetDeliveryDate(b);
      const dueA = parseDeadlineDateTimestamp(targetA);
      const dueB = parseDeadlineDateTimestamp(targetB);
      const infoA = getProductionDeliveryStatus({
        prod: a,
        displayStatus: getAutomatedProductionStatus(a),
        productionStatus: getProductionStatus(a),
        deliveryDate: targetA,
        assignedEditorsText: getAssignedEditorsText(a),
      });
      const infoB = getProductionDeliveryStatus({
        prod: b,
        displayStatus: getAutomatedProductionStatus(b),
        productionStatus: getProductionStatus(b),
        deliveryDate: targetB,
        assignedEditorsText: getAssignedEditorsText(b),
      });
      const isOverdueA = infoA.tone === 'overdue';
      const isOverdueB = infoB.tone === 'overdue';
      if (isOverdueA !== isOverdueB) return isOverdueA ? -1 : 1;
      if (dueA > 0 && dueB > 0 && dueA !== dueB) {
        return dueA - dueB;
      }
      if (dueA > 0 && dueB <= 0) return -1;
      if (dueA <= 0 && dueB > 0) return 1;
      return 0;
    })
    .map(mapProdToRow);

  return {
    allProductionProjects,
    newProjectReceived,
    editingStarted,
    customerReview,
    editingCompleted,
    clientAcceptance,
    projectOverdue,
  };
}
