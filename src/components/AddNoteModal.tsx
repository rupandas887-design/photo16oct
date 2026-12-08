import React, { useState, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { X, Save, User, FileText } from 'lucide-react';
import { motion } from 'motion/react';
import { useRole } from './RoleContext';
import { supabaseClient } from '../supabaseClient';
import { formatDateDDMMYY, formatTime12Hour } from '../utils';
import { fetchWithTimeout, fetchWriteWithRetry, withTimeout } from '../utils/asyncTimeout';
import { getErpAuthHeaders } from '../utils/authHeaders';

interface NoteHistory {
  id: string;
  lead_id: string;
  order_id?: string;
  remarks: string;
  changed_by: string;
  changed_by_role?: string;
  created_at: string;
}

interface AddNoteModalProps {
  isOpen: boolean;
  onClose: () => void;
  leadId: string;
  orderId?: string;
  customerName: string;
  initialMode?: 'view' | 'add' | 'all';
}

export const AddNoteModal: React.FC<AddNoteModalProps> = ({ 
  isOpen, 
  onClose, 
  leadId, 
  orderId, 
  customerName,
  initialMode = 'add'
}) => {
  const { currentRole, currentUser, staff, productionStaff, orders, statusHistory, syncStatusHistoryEntries } = useRole();
  const [note, setNote] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [history, setHistory] = useState<NoteHistory[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'view' | 'add' | 'all'>(initialMode || 'add');
  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  const historyRef = React.useRef<HTMLDivElement>(null);
  const savingLockRef = React.useRef(false);

  // Cross-resolve leadId and orderId from loaded orders so missing/null IDs never drop notes or violate DB constraints
  const { resolvedLeadId, resolvedOrderId } = useMemo(() => {
    const cleanLead = typeof leadId === 'string' ? leadId.trim() : '';
    const cleanOrder = typeof orderId === 'string' ? orderId.trim() : '';
    if (cleanLead && cleanOrder) {
      return { resolvedLeadId: cleanLead, resolvedOrderId: cleanOrder };
    }
    if (cleanOrder && !cleanLead) {
      const matchedOrd = (orders || []).find(o => o.order_id === cleanOrder);
      return {
        resolvedLeadId: matchedOrd?.lead_id ? String(matchedOrd.lead_id).trim() : '',
        resolvedOrderId: cleanOrder
      };
    }
    if (cleanLead && !cleanOrder) {
      const matchedOrd = (orders || []).find(o => o.lead_id === cleanLead);
      return {
        resolvedLeadId: cleanLead,
        resolvedOrderId: matchedOrd?.order_id ? String(matchedOrd.order_id).trim() : ''
      };
    }
    return { resolvedLeadId: '', resolvedOrderId: '' };
  }, [leadId, orderId, orders]);

  // Compute author name
  let resolvedName = currentUser?.name;
  if (!resolvedName && currentUser?.email) {
    const s = [...(staff || []), ...(productionStaff || [])].find(x => x.email?.toLowerCase() === currentUser.email?.toLowerCase());
    if (s?.staff_name || s?.name) {
      resolvedName = s.staff_name || s.name;
    }
  }
  const authorName = resolvedName || currentUser?.email?.split('@')[0] || currentRole || 'System';

  const getCachedNotesFromContext = (): NoteHistory[] => {
    if (!resolvedLeadId && !resolvedOrderId) return [];
    const matching = (statusHistory || []).filter((h: any) => {
      if (!h || h.new_status !== 'NOTE') return false;
      const hLead = h.lead_id ? String(h.lead_id).trim() : '';
      const hOrd = h.order_id ? String(h.order_id).trim() : '';
      return (resolvedLeadId && hLead === resolvedLeadId) || (resolvedOrderId && hOrd === resolvedOrderId);
    });
    const dedup = new Map<string, NoteHistory>();
    for (const item of matching) {
      if (item?.id !== undefined && item?.id !== null) {
        dedup.set(String(item.id), item);
      }
    }
    return Array.from(dedup.values()).sort((a, b) => {
      const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
      const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
      return tb - ta;
    });
  };

  useEffect(() => {
    if (isOpen) {
      setNote('');
      setNoteError(null);
      const cached = getCachedNotesFromContext();
      setHistory(cached);
      fetchHistory(cached.length === 0);
      setActiveTab(initialMode || 'add');
      
      if (initialMode === 'add') {
        setTimeout(() => {
          textareaRef.current?.focus();
        }, 120);
      } else if (initialMode === 'view') {
        setTimeout(() => {
          historyRef.current?.scrollIntoView({ behavior: 'smooth' });
        }, 120);
      }
    }
  }, [isOpen, resolvedLeadId, resolvedOrderId, initialMode]);

  // Handle ESC key to close modal
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isOpen) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, onClose]);

  const fetchHistory = async (showSpinner = true) => {
    if (!resolvedLeadId && !resolvedOrderId) {
      setHistory([]);
      setIsLoading(false);
      return;
    }
    if (showSpinner) setIsLoading(true);
    try {
      let loadedNotes: NoteHistory[] | null = null;

      // 1. Primary path: authenticated server proxy (works for both Supabase JWT and ERP manager token sessions)
      try {
        const headers = await getErpAuthHeaders({ 'Content-Type': 'application/json' });
        const res = await fetchWithTimeout('/api/notes/list', {
          method: 'POST',
          credentials: 'include',
          headers,
          body: JSON.stringify({
            leadId: resolvedLeadId,
            orderId: resolvedOrderId
          })
        }, 15000);
        if (res.ok) {
          const json = await res.json();
          if (json?.success && Array.isArray(json.data)) {
            loadedNotes = json.data;
          }
        }
      } catch (proxyErr) {
        console.warn('[AddNoteModal] Server notes/list fallback to direct query:', proxyErr);
      }

      // 2. Fallback path: direct Supabase parameterized queries
      if (!loadedNotes && supabaseClient) {
        const queries: PromiseLike<{ data: any[] | null; error: any }>[] = [];
        if (resolvedLeadId) {
          queries.push(
            supabaseClient
              .from('lead_status_history')
              .select('*')
              .eq('new_status', 'NOTE')
              .eq('lead_id', resolvedLeadId)
              .order('created_at', { ascending: false })
          );
        }
        if (resolvedOrderId) {
          queries.push(
            supabaseClient
              .from('lead_status_history')
              .select('*')
              .eq('new_status', 'NOTE')
              .eq('order_id', resolvedOrderId)
              .order('created_at', { ascending: false })
          );
        }
        const results = await withTimeout(Promise.all(queries), 15000, 'Load note history');
        const map = new Map<string, NoteHistory>();
        let hadSuccess = false;
        for (const r of results) {
          if (!r.error && Array.isArray(r.data)) {
            hadSuccess = true;
            for (const row of r.data) {
              if (row?.id !== undefined && row?.id !== null) {
                map.set(String(row.id), row);
              }
            }
          }
        }
        if (hadSuccess) {
          loadedNotes = Array.from(map.values()).sort((a, b) => {
            const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
            const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
            return tb - ta;
          });
        }
      }

      if (loadedNotes) {
        setHistory(loadedNotes);
        if (loadedNotes.length > 0 && syncStatusHistoryEntries) {
          syncStatusHistoryEntries(loadedNotes);
        }
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsLoading(false);
    }
  };

  const handleSave = async () => {
    const trimmedNote = note.trim();
    if (!trimmedNote || savingLockRef.current) return;
    if (!resolvedLeadId && !resolvedOrderId) {
      setNoteError('Unable to determine order or lead for this note.');
      return;
    }

    savingLockRef.current = true;
    setIsSaving(true);
    setNoteError(null);
    
    try {
      let savedNote: NoteHistory | null = null;
      let serverErrMsg: string | null = null;

      // 1. Primary path: authenticated server proxy (15s timeout + 2 retries on transient/rate-limit errors)
      try {
        const res = await fetchWriteWithRetry('/api/notes/add', async () => ({
          method: 'POST',
          credentials: 'include',
          headers: await getErpAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            leadId: resolvedLeadId,
            orderId: resolvedOrderId || null,
            changedBy: authorName,
            changedByRole: currentRole || 'Business Owner',
            remarks: trimmedNote
          })
        }));
        const json = await res.json().catch(() => null);
        if (res.ok && json?.success && json.data) {
          savedNote = json.data;
        } else if (json?.error) {
          serverErrMsg = json.error;
        }
      } catch (proxyErr: any) {
        console.warn('[AddNoteModal] Server notes/add fallback to direct insert:', proxyErr);
      }

      // 2. Fallback path: direct Supabase insert if server proxy was unreachable
      if (!savedNote && !serverErrMsg && supabaseClient) {
        const { data, error } = await withTimeout(
          supabaseClient.from('lead_status_history').insert({
            lead_id: resolvedLeadId || '',
            order_id: resolvedOrderId || null,
            old_status: 'NOTE',
            new_status: 'NOTE',
            changed_by: authorName,
            changed_by_role: currentRole || 'Business Owner',
            remarks: trimmedNote
          }).select('*').single(),
          55000,
          'Save note'
        );

        if (error) {
          throw new Error(error.message || 'Failed to save note');
        }
        savedNote = data;
      }

      if (!savedNote) {
        throw new Error(serverErrMsg || 'Failed to save note. Please try again.');
      }

      setNote('');
      setHistory(prev => {
        const withoutDup = prev.filter(item => String(item.id) !== String(savedNote!.id));
        return [savedNote!, ...withoutDup];
      });
      if (syncStatusHistoryEntries) {
        syncStatusHistoryEntries([savedNote]);
      }
      setActiveTab('view');
    } catch (e: any) {
      console.error(e);
      setNoteError(e?.message || 'Failed to save note. Please try again.');
    } finally {
      savingLockRef.current = false;
      setIsSaving(false);
    }
  };

  if (!isOpen) return null;
  if (typeof document === 'undefined') return null;

  const modalContent = (
    <div 
      className="fixed inset-0 flex items-center justify-center p-3 sm:p-4 md:p-6 bg-black/80 backdrop-blur-sm overflow-y-auto overflow-x-hidden"
      style={{ zIndex: 99999999, isolation: 'isolate' }}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.95, y: 10 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95, y: 10 }}
        transition={{ duration: 0.15, ease: 'easeOut' }}
        className="bg-zinc-950 border border-zinc-800 rounded-2xl w-full max-w-[calc(100vw-24px)] sm:max-w-lg shadow-2xl overflow-hidden flex flex-col my-auto relative z-10"
        style={{ maxHeight: 'min(90vh, 90dvh)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-3.5 sm:p-4 border-b border-zinc-800 flex justify-between items-center bg-zinc-900/90 shrink-0 sticky top-0 z-10 gap-3">
          <div className="min-w-0 pr-2">
            <h3 className="text-sm font-bold text-white uppercase font-mono tracking-wider flex items-center gap-2 truncate">
              {activeTab === 'view' ? (
                <>
                  <FileText className="w-4 h-4 text-sky-400 shrink-0" />
                  <span>View Notes</span>
                </>
              ) : (
                <>
                  <FileText className="w-4 h-4 text-amber-500 shrink-0" />
                  <span>Add Note</span>
                </>
              )}
            </h3>
            <p className="text-[11px] text-zinc-400 mt-0.5 truncate">For {customerName} {orderId ? `(${orderId})` : `(${leadId})`}</p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <div className="flex items-center bg-zinc-950 border border-zinc-800 rounded-lg p-0.5 text-xs font-mono">
              <button
                type="button"
                onClick={() => setActiveTab('view')}
                className={`px-2.5 py-1 rounded-md transition-colors font-bold cursor-pointer flex items-center gap-1 ${
                  activeTab === 'view' ? 'bg-sky-500/20 text-sky-400 border border-sky-500/40' : 'text-zinc-400 hover:text-white'
                }`}
                title="View Note History"
              >
                <span>History ({history.length})</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveTab('add');
                  setTimeout(() => textareaRef.current?.focus(), 80);
                }}
                className={`px-2.5 py-1 rounded-md transition-colors font-bold cursor-pointer flex items-center gap-1 ${
                  activeTab === 'add' ? 'bg-amber-500/20 text-amber-400 border border-amber-500/40' : 'text-zinc-400 hover:text-white'
                }`}
                title="Add New Note"
              >
                <span>+ Add Note</span>
              </button>
            </div>
            <button 
              type="button"
              onClick={onClose} 
              className="p-1.5 hover:bg-zinc-800 rounded-lg transition-colors text-zinc-400 hover:text-white shrink-0 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-3.5 sm:p-4 flex flex-col gap-4 overflow-y-auto custom-scrollbar flex-1 min-h-0">
          {/* Add Note Section */}
          <div className={`space-y-2 shrink-0 ${activeTab === 'view' && history.length > 0 ? 'bg-zinc-900/40 border border-zinc-800/80 rounded-xl p-3' : ''}`}>
            <div className="flex items-center justify-between">
              <label className="text-[11px] font-mono text-zinc-400 uppercase tracking-wider block">New Note</label>
              {activeTab === 'view' && (
                <span className="text-[10px] text-amber-400/80 font-mono">Quick Add</span>
              )}
            </div>
            <textarea
              ref={textareaRef}
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
                if (noteError) setNoteError(null);
              }}
              placeholder="Enter note..."
              className="w-full bg-zinc-900 border border-zinc-800 rounded-xl p-3 text-sm text-white placeholder-zinc-600 focus:outline-none focus:border-amber-500/50 min-h-[85px] sm:min-h-[100px] resize-y"
            />
            {noteError && (
              <p className="text-xs text-rose-400 font-medium">{noteError}</p>
            )}
            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={handleSave}
                disabled={!note.trim() || isSaving}
                className="flex items-center gap-1.5 px-4 py-2 bg-amber-500 hover:bg-amber-600 text-black font-bold rounded-lg text-xs transition-colors disabled:opacity-50 disabled:cursor-not-allowed uppercase tracking-wider font-mono cursor-pointer shadow"
              >
                {isSaving ? (
                  <span className="flex items-center gap-2">
                    <div className="w-3 h-3 border-2 border-black/30 border-t-black rounded-full animate-spin" />
                    Saving...
                  </span>
                ) : (
                  <>
                    <Save className="w-3.5 h-3.5" />
                    Add Note
                  </>
                )}
              </button>
            </div>
          </div>

          {/* History Section */}
          <div className="mt-2 space-y-3">
            <h4 className="text-[11px] font-mono text-zinc-400 uppercase tracking-wider border-b border-zinc-800/50 pb-2">NOTE HISTORY</h4>
            
            {isLoading ? (
              <div className="text-center py-6 text-zinc-500 text-xs flex items-center justify-center gap-2">
                <div className="w-3 h-3 border-2 border-zinc-500/30 border-t-zinc-500 rounded-full animate-spin" />
                Loading history...
              </div>
            ) : history.length === 0 ? (
              <div className="text-center py-6 bg-zinc-900/30 border border-zinc-800/50 rounded-xl">
                <p className="text-zinc-500 text-xs">No notes found for this {orderId ? 'order' : 'lead'}.</p>
              </div>
            ) : (
              <div className="space-y-3">
                {history.map((h) => {
                  const dateObj = new Date(h.created_at);
                  const displayDate = formatDateDDMMYY(dateObj);
                  const displayTime = formatTime12Hour(dateObj);

                  return (
                    <div key={h.id} className="bg-zinc-900/50 border border-zinc-800/50 rounded-xl p-3 flex flex-col gap-1">
                      <div className="flex items-center gap-2 mb-1">
                        <User className="w-3.5 h-3.5 text-amber-500" />
                        <span className="text-xs font-bold text-zinc-200">
                          {h.changed_by || 'Unknown'} • {((h as any).changed_by_role) || 'System'}
                        </span>
                      </div>
                      <div className="text-xs text-zinc-300 whitespace-pre-wrap leading-relaxed mb-1">
                        {h.remarks}
                      </div>
                      <div className="flex items-center gap-3 mt-1">
                        <div className="text-[10px] text-zinc-500 font-mono">
                          {displayDate}
                        </div>
                        <div className="text-[10px] text-zinc-500 font-mono">
                          {displayTime}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </motion.div>
    </div>
  );

  return createPortal(modalContent, document.body);
};
