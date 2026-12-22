'use client';

import { useEffect, useState } from 'react';
import { createBrowserClient } from '@supabase/ssr';
import type { Database } from '@/lib/supabase/database.types';
import { ClientsCsvImportDialog, type ClientsImportRow } from './ClientsCsvImportDialog';
import { removeBusiness, saveBusiness } from '@/lib/directory/client';
import { useCurrentUser } from '@/components/layout/current-user';

type ClientsRow = Database['public']['Tables']['clients']['Row'];
type ClientsInsert = Database['public']['Tables']['clients']['Insert'];

type SenderPattern = {
  type: 'domain' | 'email' | 'display_name'
  value: string
  active: boolean
}

type ClientEmailConfig = {
  id: string
  tenant_id: string
  client_id: string
  sender_patterns: SenderPattern[]
  insurer_hint: string | null
  custom_parsing_notes: string | null
  default_work_order_type: string | null
  active: boolean
  created_at: string
  updated_at: string
}

const CLIENT_TYPE_OPTIONS = ['insurer', 'adjuster_firm', 'other'] as const;
const STATUS_OPTIONS = ['active', 'inactive'] as const;

// Modal tab button component
function ModalTabButton({ id, label, active, onClick, small = false }: { id: string; label: string; active: boolean; onClick: (id: string) => void; small?: boolean }) {
  return (
    <button
      onClick={() => onClick(id)}
      className={`w-full text-left px-3 py-2 rounded text-sm transition-colors ${
        active
          ? 'bg-white text-ink font-medium shadow-sm'
          : 'text-body hover:bg-line-3'
      } ${small ? 'pl-6 text-xs' : ''}`}
    >
      {label}
    </button>
  );
}

export default function ClientsPage() {
  const [items, setItems] = useState<ClientsRow[]>([]);
  const [filteredItems, setFilteredItems] = useState<ClientsRow[]>([]);
  const [loading, setLoading] = useState(true);
  const { tenantId, userId } = useCurrentUser();

  // Filter state
  const [clientTypeFilter, setClientTypeFilter] = useState<string>('All');
  const [statusFilter, setStatusFilter] = useState<string>('All');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Modal state
  const [showModal, setShowModal] = useState(false);
  const [editingItem, setEditingItem] = useState<ClientsRow | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [itemToDelete, setItemToDelete] = useState<ClientsRow | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [showCsvImport, setShowCsvImport] = useState(false);
  const [activeModalTab, setActiveModalTab] = useState<string>('basic');

  // Email intake state
  const [emailConfig, setEmailConfig] = useState<ClientEmailConfig | null>(null);
  const [emailConfigLoading, setEmailConfigLoading] = useState(false);
  const [emailConfigSaving, setEmailConfigSaving] = useState(false);
  const [newPatternType, setNewPatternType] = useState<'domain' | 'email' | 'display_name'>('domain');
  const [newPatternValue, setNewPatternValue] = useState('');

  // Form state
  const [formData, setFormData] = useState<Partial<ClientsInsert>>({
    client_type: 'insurer',
    parent_id: null,
    name: '',
    trading_name: null,
    abn: null,
    submission_email: null,
    adjuster_submission_email: null,
    contact_phone: null,
    address: null,
    kpi_contact_hours: 2,
    kpi_booking_hours: 24,
    kpi_visit_days: 2,
    kpi_report_days: 4,
    send_booking_confirmation: false,
    notes: null,
    status: 'active',
    bar_amount: null,
    single_storey_roof_report_amount: null,
    double_storey_roof_report_amount: null,
    leak_detection_report_amount: null,
    make_safe_amount: null,
    travel_allowance_outside_service_area: null,
    builders_margin_pct: null,
  } as any);

  // Sort state
  const [sortColumn, setSortColumn] = useState<string>('name');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');

  // Column width state - load from localStorage or use defaults
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('clients-column-widths');
      if (saved) {
        try {
          return JSON.parse(saved);
        } catch (e) {
          console.error('Failed to parse saved column widths:', e);
        }
      }
    }
    return {
      client_type: 120,
      name: 200,
      trading_name: 180,
      abn: 120,
      submission_email: 200,
      contact_phone: 130,
      kpi_contact_hours: 100,
      kpi_booking_hours: 100,
      kpi_visit_days: 80,
      kpi_report_days: 80,
      status: 80,
      actions: 80,
    };
  });
  const [resizingColumn, setResizingColumn] = useState<string | null>(null);

  // Save column widths to localStorage whenever they change
  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem('clients-column-widths', JSON.stringify(columnWidths));
    }
  }, [columnWidths]);

  const supabase = createBrowserClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
  );

  // Auth bootstrap

  // Load column widths from database
  useEffect(() => {
    if (!tenantId || !userId) return;
    async function loadColumnWidths() {
      const { data } = await supabase
        .from('user_preferences')
        .select('preference_value')
        .eq('tenant_id', tenantId!)
        .eq('user_id', userId!)
        .eq('preference_key', 'clients_column_widths')
        .single();
      if (data?.preference_value) {
        setColumnWidths(data.preference_value as Record<string, number>);
      }
    }
    loadColumnWidths();
  }, [tenantId, userId, supabase]);

  // Save column widths to database
  const saveColumnWidths = async (widths: Record<string, number>) => {
    if (!tenantId || !userId) return;
    await supabase
      .from('user_preferences')
      .upsert({
        tenant_id: tenantId!,
        user_id: userId!,
        preference_key: 'clients_column_widths',
        preference_value: widths,
      });
  };

  // Column resize handler
  const handleResizeStart = (column: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    const startX = e.clientX;
    const startWidth = columnWidths[column];

    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    setResizingColumn(column);

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const diff = moveEvent.clientX - startX;
      const newWidth = Math.max(50, startWidth + diff);
      setColumnWidths(prev => ({ ...prev, [column]: newWidth }));
    };

    const handleMouseUp = () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      setResizingColumn(null);
      setColumnWidths(prev => {
        saveColumnWidths(prev);
        return prev;
      });
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
  };

  useEffect(() => {
    if (!tenantId) return;
    async function fetchItems() {
      const { data } = await supabase
        .from('clients')
        .select('*')
        .eq('tenant_id', tenantId!)
        .order('name', { ascending: true });
      setItems((data as ClientsRow[]) ?? []);
      setLoading(false);
    }
    fetchItems();
  }, [tenantId, supabase]);

  // Filter items
  useEffect(() => {
    let filtered = items;

    // Client type filter
    if (clientTypeFilter !== 'All') {
      filtered = filtered.filter(item => item.client_type === clientTypeFilter);
    }

    // Status filter
    if (statusFilter !== 'All') {
      filtered = filtered.filter(item => item.status === statusFilter);
    }

    // Search filter
    if (searchQuery) {
      const query = searchQuery.toLowerCase();
      filtered = filtered.filter(item =>
        (item.name && item.name.toLowerCase().includes(query)) ||
        (item.trading_name && item.trading_name.toLowerCase().includes(query)) ||
        (item.submission_email && item.submission_email.toLowerCase().includes(query)) ||
        (item.contact_phone && item.contact_phone.toLowerCase().includes(query))
      );
    }

    setFilteredItems(filtered);
  }, [items, clientTypeFilter, statusFilter, searchQuery]);

  // Sort items separately - only triggered by header clicks
  useEffect(() => {
    if (sortColumn) {
      const sorted = [...filteredItems].sort((a, b) => {
        let aVal: string | number, bVal: string | number;

        switch (sortColumn) {
          case 'name':
            aVal = a.name || '';
            bVal = b.name || '';
            break;
          case 'trading_name':
            aVal = a.trading_name || '';
            bVal = b.trading_name || '';
            break;
          case 'kpi_contact_hours':
            aVal = a.kpi_contact_hours || 0;
            bVal = b.kpi_contact_hours || 0;
            break;
          default:
            return 0;
        }

        if (sortDirection === 'asc') {
          return aVal > bVal ? 1 : aVal < bVal ? -1 : 0;
        } else {
          return aVal < bVal ? 1 : aVal > bVal ? -1 : 0;
        }
      });
      setFilteredItems(sorted);
    }
  }, [sortColumn, sortDirection]);

  const handleSort = (column: string) => {
    if (sortColumn === column) {
      setSortDirection(sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      setSortColumn(column);
      setSortDirection('asc');
    }
  };

  const loadEmailConfig = async (clientId: string) => {
    setEmailConfigLoading(true);
    const res = await fetch(`/api/clients/${clientId}/email-config`);
    if (res.ok) {
      const json = await res.json();
      setEmailConfig(json.config);
    }
    setEmailConfigLoading(false);
  };

  const handleAdd = () => {
    setEditingItem(null);
    setSaveError(null);
    setFormData({
      client_type: 'insurer',
      parent_id: null,
      name: '',
      trading_name: null,
      abn: null,
      submission_email: null,
      contact_phone: null,
      address: null,
      kpi_contact_hours: 2,
      kpi_booking_hours: 24,
      kpi_visit_days: 2,
      kpi_report_days: 4,
      decision_lapse_days: 180,
      send_booking_confirmation: false,
      notes: null,
      status: 'active',
      bar_amount: null,
      single_storey_roof_report_amount: null,
      double_storey_roof_report_amount: null,
      leak_detection_report_amount: null,
      make_safe_amount: null,
      travel_allowance_outside_service_area: null,
      builders_margin_pct: null,
    } as any);
    setActiveModalTab('basic');
    setShowModal(true);
  };

  const handleEdit = (item: ClientsRow) => {
    setEditingItem(item);
    setSaveError(null);
    setFormData({
      client_type: item.client_type,
      parent_id: item.parent_id,
      name: item.name,
      trading_name: item.trading_name,
      abn: item.abn,
      submission_email: item.submission_email,
      contact_phone: item.contact_phone,
      address: item.address,
      kpi_contact_hours: item.kpi_contact_hours,
      kpi_booking_hours: item.kpi_booking_hours,
      kpi_visit_days: item.kpi_visit_days,
      kpi_report_days: item.kpi_report_days,
      decision_lapse_days: (item as any).decision_lapse_days ?? 180,
      send_booking_confirmation: item.send_booking_confirmation,
      notes: item.notes,
      status: item.status,
      bar_amount: (item as any).bar_amount || null,
      single_storey_roof_report_amount: (item as any).single_storey_roof_report_amount || null,
      double_storey_roof_report_amount: (item as any).double_storey_roof_report_amount || null,
      leak_detection_report_amount: (item as any).leak_detection_report_amount || null,
      make_safe_amount: (item as any).make_safe_amount || null,
      travel_allowance_outside_service_area: (item as any).travel_allowance_outside_service_area || null,
      builders_margin_pct: (item as any).builders_margin_pct || null,
    } as any);
    setActiveModalTab('basic');
    loadEmailConfig(item.id);
    setNewPatternType('domain');
    setNewPatternValue('');
    setShowModal(true);
  };

  const handleDelete = (item: ClientsRow) => {
    setDeleteError(null);
    setItemToDelete(item);
    setShowDeleteConfirm(true);
  };

  const confirmDelete = async () => {
    if (!itemToDelete || !tenantId) return;

    const error = await removeBusiness('client', itemToDelete.id);
    if (error) {
      setDeleteError(error);
      return;
    }

    // Refresh
    const { data } = await supabase
      .from('clients')
      .select('*')
      .eq('tenant_id', tenantId);
    setItems((data as ClientsRow[]) ?? []);

    setShowDeleteConfirm(false);
    setItemToDelete(null);
  };

  const handleSave = async () => {
    if (!tenantId) return;

    setSaveError(null);
    const error = await saveBusiness('client', editingItem?.id ?? null, formData as Record<string, unknown>);
    if (error) {
      setSaveError(error);
      return;
    }

    // Refresh
    const { data } = await supabase
      .from('clients')
      .select('*')
      .eq('tenant_id', tenantId);
    setItems((data as ClientsRow[]) ?? []);

    setShowModal(false);
  };

  // CSV import handler
  const handleCsvImport = async (importedItems: ClientsImportRow[]) => {
    if (!tenantId) return;

    const records = importedItems.map(item => ({
      ...item,
      tenant_id: tenantId,
    } as ClientsInsert));

    await supabase.from('clients').insert(records);

    // Refresh
    const { data } = await supabase
      .from('clients')
      .select('*')
      .eq('tenant_id', tenantId)
      .order('name', { ascending: true });
    setItems((data as ClientsRow[]) ?? []);
  };

  // Inline edit handlers
  const handleInlineEdit = async (itemId: string, field: string, value: any) => {
    if (!tenantId) return;

    // Leaving a box without changing it saves nothing
    const current = items.find(i => i.id === itemId) as Record<string, unknown> | undefined;
    if (current && (current[field] ?? null) === value) return;

    const error = await saveBusiness('client', itemId, { [field]: value });
    if (error) alert(error);

    // Refresh
    const { data } = await supabase
      .from('clients')
      .select('*')
      .eq('tenant_id', tenantId);
    setItems((data as ClientsRow[]) ?? []);
  };

  return (
    <div className="p-6 lg:p-8">
      <div className="mx-auto max-w-7xl">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-semibold text-ink">Clients</h1>
            <p className="mt-1 text-sm text-ink/60">
              Manage insurers, adjuster firms, and other clients
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setShowCsvImport(true)}
              className="inline-flex items-center justify-center rounded-lg border border-line bg-white px-4 py-2 text-sm font-medium text-body hover:bg-cream transition-colors"
            >
              Import CSV
            </button>
            <button
              onClick={handleAdd}
              className="inline-flex items-center justify-center rounded-lg bg-ink px-4 py-2 text-sm font-medium text-cream hover:bg-ink/90 transition-colors"
            >
              Add Client
            </button>
          </div>
        </div>

        {/* Filter Bar */}
        <div className="mt-6 flex flex-wrap items-center gap-4">
          <div>
            <label className="block text-xs font-medium text-ink/70 mb-1">Client Type</label>
            <select
              value={clientTypeFilter}
              onChange={(e) => setClientTypeFilter(e.target.value)}
              className="rounded-md border border-line bg-white px-3 py-1.5 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-gold/50"
            >
              <option value="All">All Types</option>
              {CLIENT_TYPE_OPTIONS.map(type => (
                <option key={type} value={type}>{type.charAt(0).toUpperCase() + type.slice(1).replace('_', ' ')}</option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-ink/70 mb-1">Status</label>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="rounded-md border border-line bg-white px-3 py-1.5 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-gold/50"
            >
              <option value="All">All Status</option>
              {STATUS_OPTIONS.map(status => (
                <option key={status} value={status}>{status.charAt(0).toUpperCase() + status.slice(1)}</option>
              ))}
            </select>
          </div>

          <div className="flex-1 min-w-[200px]">
            <label className="block text-xs font-medium text-ink/70 mb-1">Search</label>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Name, trading name, email..."
              className="w-full rounded-md border border-line bg-white px-3 py-1.5 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-gold/50"
            />
          </div>

          <div className="text-sm text-ink/60 self-end">
            {filteredItems.length} client{filteredItems.length !== 1 ? 's' : ''}
          </div>
        </div>

        {/* Table */}
        <div className="mt-4 rounded-lg border border-line-2 bg-white shadow-sm overflow-hidden">
          {loading ? (
            <div className="flex items-center justify-center py-16">
              <div className="text-sm text-faint">Loading...</div>
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 px-4">
              <div className="flex h-16 w-16 items-center justify-center rounded-full bg-cream">
                <svg
                  className="h-8 w-8 text-ink/40"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={1.5}
                    d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4"
                  />
                </svg>
              </div>
              <h3 className="mt-4 text-lg font-medium text-ink">No clients found</h3>
              <p className="mt-2 max-w-sm text-center text-sm text-ink/60">
                {items.length === 0
                  ? 'Get started by adding your first client.'
                  : 'Try adjusting your filters to find what you\'re looking for.'}
              </p>
              {items.length === 0 && (
                <button
                  onClick={handleAdd}
                  className="mt-6 inline-flex items-center justify-center rounded-lg bg-ink px-4 py-2 text-sm font-medium text-cream hover:bg-ink/90 transition-colors"
                >
                  Add First Client
                </button>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full divide-y divide-line-faint" style={{ tableLayout: 'fixed' }}>
                <thead className="bg-surface-6">
                  <tr>
                    <th
                      scope="col"
                      className="px-1.5 py-2.5 text-left text-[10px] font-semibold uppercase tracking-wider text-faint border-r border-line-2"
                      style={{ position: 'relative', width: columnWidths.client_type, borderRightWidth: '0.2px' }}
                    >
                      Type
                      <div
                        style={{ position: 'absolute', right: 0, top: 0, width: 2, height: '100%', cursor: 'col-resize', backgroundColor: 'var(--cream)' }}
                        onMouseDown={(e) => handleResizeStart('client_type', e)}
                      />
                    </th>
                    <th
                      scope="col"
                      className="px-1.5 py-2.5 text-left text-[10px] font-semibold uppercase tracking-wider text-faint cursor-pointer hover:text-ink border-r border-line-2"
                      style={{ position: 'relative', width: columnWidths.name, borderRightWidth: '0.5px' }}
                      onClick={() => handleSort('name')}
                    >
                      Name {sortColumn === 'name' && (sortDirection === 'asc' ? '↑' : '↓')}
                      <div
                        style={{ position: 'absolute', right: 0, top: 0, width: 2, height: '100%', cursor: 'col-resize', backgroundColor: 'var(--cream)' }}
                        onMouseDown={(e) => handleResizeStart('name', e)}
                      />
                    </th>
                    <th
                      scope="col"
                      className="px-1.5 py-2.5 text-left text-[10px] font-semibold uppercase tracking-wider text-faint cursor-pointer hover:text-ink border-r border-line-2"
                      style={{ position: 'relative', width: columnWidths.trading_name, borderRightWidth: '0.5px' }}
                      onClick={() => handleSort('trading_name')}
                    >
                      Trading Name {sortColumn === 'trading_name' && (sortDirection === 'asc' ? '↑' : '↓')}
                      <div
                        style={{ position: 'absolute', right: 0, top: 0, width: 2, height: '100%', cursor: 'col-resize', backgroundColor: 'var(--cream)' }}
                        onMouseDown={(e) => handleResizeStart('trading_name', e)}
                      />
                    </th>
                    <th
                      scope="col"
                      className="px-1.5 py-2.5 text-left text-[10px] font-semibold uppercase tracking-wider text-faint border-r border-line-2"
                      style={{ position: 'relative', width: columnWidths.abn, borderRightWidth: '0.5px' }}
                    >
                      ABN
                      <div
                        style={{ position: 'absolute', right: 0, top: 0, width: 2, height: '100%', cursor: 'col-resize', backgroundColor: 'var(--cream)' }}
                        onMouseDown={(e) => handleResizeStart('abn', e)}
                      />
                    </th>
                    <th
                      scope="col"
                      className="px-1.5 py-2.5 text-left text-[10px] font-semibold uppercase tracking-wider text-faint border-r border-line-2"
                      style={{ position: 'relative', width: columnWidths.submission_email, borderRightWidth: '0.5px' }}
                    >
                      Submission Email
                      <div
                        style={{ position: 'absolute', right: 0, top: 0, width: 2, height: '100%', cursor: 'col-resize', backgroundColor: 'var(--cream)' }}
                        onMouseDown={(e) => handleResizeStart('submission_email', e)}
                      />
                    </th>
                    <th
                      scope="col"
                      className="px-1.5 py-2.5 text-left text-[10px] font-semibold uppercase tracking-wider text-faint border-r border-line-2"
                      style={{ position: 'relative', width: columnWidths.contact_phone, borderRightWidth: '0.5px' }}
                    >
                      Phone
                      <div
                        style={{ position: 'absolute', right: 0, top: 0, width: 2, height: '100%', cursor: 'col-resize', backgroundColor: 'var(--cream)' }}
                        onMouseDown={(e) => handleResizeStart('contact_phone', e)}
                      />
                    </th>
                    <th
                      scope="col"
                      className="px-1.5 py-2.5 text-center text-[10px] font-semibold uppercase tracking-wider text-faint cursor-pointer hover:text-ink border-r border-line-2"
                      style={{ position: 'relative', width: columnWidths.kpi_contact_hours, borderRightWidth: '0.5px' }}
                      onClick={() => handleSort('kpi_contact_hours')}
                    >
                      Contact Hrs {sortColumn === 'kpi_contact_hours' && (sortDirection === 'asc' ? '↑' : '↓')}
                      <div
                        style={{ position: 'absolute', right: 0, top: 0, width: 2, height: '100%', cursor: 'col-resize', backgroundColor: 'var(--cream)' }}
                        onMouseDown={(e) => handleResizeStart('kpi_contact_hours', e)}
                      />
                    </th>
                    <th
                      scope="col"
                      className="px-1.5 py-2.5 text-center text-[10px] font-semibold uppercase tracking-wider text-faint border-r border-line-2"
                      style={{ position: 'relative', width: columnWidths.kpi_booking_hours, borderRightWidth: '0.5px' }}
                    >
                      Booking Hrs
                      <div
                        style={{ position: 'absolute', right: 0, top: 0, width: 2, height: '100%', cursor: 'col-resize', backgroundColor: 'var(--cream)' }}
                        onMouseDown={(e) => handleResizeStart('kpi_booking_hours', e)}
                      />
                    </th>
                    <th
                      scope="col"
                      className="px-1.5 py-2.5 text-center text-[10px] font-semibold uppercase tracking-wider text-faint border-r border-line-2"
                      style={{ position: 'relative', width: columnWidths.kpi_visit_days, borderRightWidth: '0.5px' }}
                    >
                      Visit Days
                      <div
                        style={{ position: 'absolute', right: 0, top: 0, width: 2, height: '100%', cursor: 'col-resize', backgroundColor: 'var(--cream)' }}
                        onMouseDown={(e) => handleResizeStart('kpi_visit_days', e)}
                      />
                    </th>
                    <th
                      scope="col"
                      className="px-1.5 py-2.5 text-center text-[10px] font-semibold uppercase tracking-wider text-faint border-r border-line-2"
                      style={{ position: 'relative', width: columnWidths.kpi_report_days, borderRightWidth: '0.5px' }}
                    >
                      Report Days
                      <div
                        style={{ position: 'absolute', right: 0, top: 0, width: 2, height: '100%', cursor: 'col-resize', backgroundColor: 'var(--cream)' }}
                        onMouseDown={(e) => handleResizeStart('kpi_report_days', e)}
                      />
                    </th>
                    <th
                      scope="col"
                      className="px-1.5 py-2.5 text-left text-[10px] font-semibold uppercase tracking-wider text-faint border-r border-line-2"
                      style={{ position: 'relative', width: columnWidths.status, borderRightWidth: '0.5px' }}
                    >
                      Status
                      <div
                        style={{ position: 'absolute', right: 0, top: 0, width: 2, height: '100%', cursor: 'col-resize', backgroundColor: 'var(--cream)' }}
                        onMouseDown={(e) => handleResizeStart('status', e)}
                      />
                    </th>
                    <th
                      scope="col"
                      className="px-1.5 py-2.5 text-right text-[10px] font-semibold uppercase tracking-wider text-faint"
                      style={{ width: columnWidths.actions }}
                    >
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-faint bg-white">
                  {filteredItems.map((item) => (
                    <tr key={item.id} className="hover:bg-surface-3 transition-colors">
                      <td className="whitespace-nowrap px-1.5 py-3" style={{ width: columnWidths.client_type }}>
                        <select
                          defaultValue={item.client_type || 'insurer'}
                          onChange={(e) => handleInlineEdit(item.id, 'client_type', e.target.value)}
                          className="w-full rounded border border-line bg-white px-1.5 py-1 text-xs text-ink focus:outline-none focus:ring-2 focus:ring-gold/50"
                        >
                          {CLIENT_TYPE_OPTIONS.map(type => (
                            <option key={type} value={type}>{type.charAt(0).toUpperCase() + type.slice(1).replace('_', ' ')}</option>
                          ))}
                        </select>
                      </td>
                      <td className="whitespace-nowrap px-1.5 py-3" style={{ width: columnWidths.name }}>
                        <input
                          type="text"
                          defaultValue={item.name || ''}
                          onBlur={(e) => handleInlineEdit(item.id, 'name', e.target.value || null)}
                          className="w-full rounded border border-line bg-white px-1.5 py-1 text-xs text-ink focus:outline-none focus:ring-2 focus:ring-gold/50"
                        />
                      </td>
                      <td className="whitespace-nowrap px-1.5 py-3" style={{ width: columnWidths.trading_name }}>
                        <input
                          type="text"
                          defaultValue={item.trading_name || ''}
                          onBlur={(e) => handleInlineEdit(item.id, 'trading_name', e.target.value || null)}
                          className="w-full rounded border border-line bg-white px-1.5 py-1 text-xs text-ink focus:outline-none focus:ring-2 focus:ring-gold/50"
                        />
                      </td>
                      <td className="whitespace-nowrap px-1.5 py-3" style={{ width: columnWidths.abn }}>
                        <input
                          type="text"
                          defaultValue={item.abn || ''}
                          onBlur={(e) => handleInlineEdit(item.id, 'abn', e.target.value || null)}
                          className="w-full rounded border border-line bg-white px-1.5 py-1 text-xs text-ink focus:outline-none focus:ring-2 focus:ring-gold/50"
                        />
                      </td>
                      <td className="whitespace-nowrap px-1.5 py-3" style={{ width: columnWidths.submission_email }}>
                        <input
                          type="email"
                          defaultValue={item.submission_email || ''}
                          onBlur={(e) => handleInlineEdit(item.id, 'submission_email', e.target.value || null)}
                          className="w-full rounded border border-line bg-white px-1.5 py-1 text-xs text-ink focus:outline-none focus:ring-2 focus:ring-gold/50"
                        />
                      </td>
                      <td className="whitespace-nowrap px-1.5 py-3" style={{ width: columnWidths.contact_phone }}>
                        <input
                          type="text"
                          defaultValue={item.contact_phone || ''}
                          onBlur={(e) => handleInlineEdit(item.id, 'contact_phone', e.target.value || null)}
                          className="w-full rounded border border-line bg-white px-1.5 py-1 text-xs text-ink focus:outline-none focus:ring-2 focus:ring-gold/50"
                        />
                      </td>
                      <td className="whitespace-nowrap px-1.5 py-3 text-center" style={{ width: columnWidths.kpi_contact_hours }}>
                        <input
                          type="number"
                          step="0.5"
                          defaultValue={item.kpi_contact_hours || 2}
                          onBlur={(e) => handleInlineEdit(item.id, 'kpi_contact_hours', e.target.value ? parseFloat(e.target.value) : 2)}
                          className="w-16 rounded border border-line bg-white px-1.5 py-1 text-xs text-ink text-center focus:outline-none focus:ring-2 focus:ring-gold/50"
                        />
                      </td>
                      <td className="whitespace-nowrap px-1.5 py-3 text-center" style={{ width: columnWidths.kpi_booking_hours }}>
                        <input
                          type="number"
                          step="0.5"
                          defaultValue={item.kpi_booking_hours || 24}
                          onBlur={(e) => handleInlineEdit(item.id, 'kpi_booking_hours', e.target.value ? parseFloat(e.target.value) : 24)}
                          className="w-16 rounded border border-line bg-white px-1.5 py-1 text-xs text-ink text-center focus:outline-none focus:ring-2 focus:ring-gold/50"
                        />
                      </td>
                      <td className="whitespace-nowrap px-1.5 py-3 text-center" style={{ width: columnWidths.kpi_visit_days }}>
                        <input
                          type="number"
                          step="0.5"
                          defaultValue={item.kpi_visit_days || 2}
                          onBlur={(e) => handleInlineEdit(item.id, 'kpi_visit_days', e.target.value ? parseFloat(e.target.value) : 2)}
                          className="w-16 rounded border border-line bg-white px-1.5 py-1 text-xs text-ink text-center focus:outline-none focus:ring-2 focus:ring-gold/50"
                        />
                      </td>
                      <td className="whitespace-nowrap px-1.5 py-3 text-center" style={{ width: columnWidths.kpi_report_days }}>
                        <input
                          type="number"
                          step="0.5"
                          defaultValue={item.kpi_report_days || 4}
                          onBlur={(e) => handleInlineEdit(item.id, 'kpi_report_days', e.target.value ? parseFloat(e.target.value) : 4)}
                          className="w-16 rounded border border-line bg-white px-1.5 py-1 text-xs text-ink text-center focus:outline-none focus:ring-2 focus:ring-gold/50"
                        />
                      </td>
                      <td className="whitespace-nowrap px-1.5 py-3" style={{ width: columnWidths.status }}>
                        <select
                          defaultValue={item.status || 'active'}
                          onChange={(e) => handleInlineEdit(item.id, 'status', e.target.value)}
                          className="w-full rounded border border-line bg-white px-1.5 py-1 text-xs text-ink focus:outline-none focus:ring-2 focus:ring-gold/50"
                        >
                          {STATUS_OPTIONS.map(status => (
                            <option key={status} value={status}>{status.charAt(0).toUpperCase() + status.slice(1)}</option>
                          ))}
                        </select>
                      </td>
                      <td className="whitespace-nowrap px-1.5 py-3 text-right" style={{ width: columnWidths.actions }}>
                        <button
                          onClick={() => handleEdit(item)}
                          className="text-ink/60 hover:text-ink mr-2"
                        >
                          <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                          </svg>
                        </button>
                        <button
                          onClick={() => handleDelete(item)}
                          className="text-ink/60 hover:text-red-600"
                        >
                          <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                          </svg>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Edit/Add Modal */}
        {showModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
            <div className="bg-white rounded-lg w-full max-w-5xl max-h-[90vh] overflow-hidden flex flex-col">
              {/* Modal Header */}
              <div className="border-b border-line-3 px-6 py-4">
                <h2 className="text-lg font-semibold text-ink">
                  {editingItem ? 'Edit Client' : 'Add Client'}
                </h2>
              </div>

              <div className="flex flex-1 overflow-hidden">
                {/* Left Sidebar Navigation */}
                <div className="w-48 border-r border-line-3 bg-surface">
                  <nav className="p-3 space-y-1">
                    <ModalTabButton
                      id="basic"
                      label="Basic Info"
                      active={activeModalTab === 'basic'}
                      onClick={setActiveModalTab}
                    />
                    <ModalTabButton
                      id="contact"
                      label="Contact Info"
                      active={activeModalTab === 'contact'}
                      onClick={setActiveModalTab}
                    />
                    <ModalTabButton
                      id="kpi"
                      label="KPI Settings"
                      active={activeModalTab === 'kpi'}
                      onClick={setActiveModalTab}
                    />
                    <ModalTabButton
                      id="financial"
                      label="Financial Config"
                      active={activeModalTab === 'financial'}
                      onClick={setActiveModalTab}
                    />
                    <ModalTabButton
                      id="notes"
                      label="Notes"
                      active={activeModalTab === 'notes'}
                      onClick={setActiveModalTab}
                    />
                    {editingItem && (
                      <ModalTabButton
                        id="email-intake"
                        label="Email Intake"
                        active={activeModalTab === 'email-intake'}
                        onClick={setActiveModalTab}
                      />
                    )}
                  </nav>
                </div>

                {/* Main Content Area */}
                <div className="flex-1 overflow-y-auto p-6">
                  {/* Basic Info Section */}
                  {activeModalTab === 'basic' && (
                    <div className="space-y-6">
                      <div>
                        <p className="text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                          Client Details
                        </p>
                        <h3 className="text-lg font-semibold text-ink">Basic Information</h3>
                      </div>

                      <div className="grid grid-cols-2 gap-5">
                        <div className="col-span-2 sm:col-span-1">
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Client Type <span className="text-red-500">*</span>
                          </label>
                          <select
                            value={formData.client_type || 'insurer'}
                            onChange={(e) => setFormData({ ...formData, client_type: e.target.value as any })}
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          >
                            {CLIENT_TYPE_OPTIONS.map(type => (
                              <option key={type} value={type}>{type.charAt(0).toUpperCase() + type.slice(1).replace('_', ' ')}</option>
                            ))}
                          </select>
                        </div>

                        <div className="col-span-2 sm:col-span-1">
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Status
                          </label>
                          <select
                            value={formData.status || 'active'}
                            onChange={(e) => setFormData({ ...formData, status: e.target.value as any })}
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          >
                            {STATUS_OPTIONS.map(status => (
                              <option key={status} value={status}>{status.charAt(0).toUpperCase() + status.slice(1)}</option>
                            ))}
                          </select>
                        </div>

                        <div className="col-span-2">
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Name <span className="text-red-500">*</span>
                          </label>
                          <input
                            type="text"
                            value={formData.name || ''}
                            onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                        </div>

                        <div className="col-span-2">
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Trading Name
                          </label>
                          <input
                            type="text"
                            value={formData.trading_name || ''}
                            onChange={(e) => setFormData({ ...formData, trading_name: e.target.value || null })}
                            placeholder="Optional"
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                        </div>

                        <div className="col-span-2">
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            ABN
                          </label>
                          <input
                            type="text"
                            value={formData.abn || ''}
                            onChange={(e) => setFormData({ ...formData, abn: e.target.value || null })}
                            placeholder="11 digits"
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Contact Info Section */}
                  {activeModalTab === 'contact' && (
                    <div className="space-y-6">
                      <div>
                        <p className="text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                          Contact Details
                        </p>
                        <h3 className="text-lg font-semibold text-ink">Contact Information</h3>
                      </div>

                      <div className="grid grid-cols-2 gap-5">
                        <div className="col-span-2">
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Insurer Submission Email
                          </label>
                          <input
                            type="email"
                            value={formData.submission_email || ''}
                            onChange={(e) => setFormData({ ...formData, submission_email: e.target.value || null })}
                            placeholder="Primary reports submission email"
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                        </div>

                        {formData.client_type === 'adjuster_firm' && (
                          <div className="col-span-2">
                            <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                              Adjuster Firm Submission Email
                            </label>
                            <input
                              type="email"
                              value={formData.adjuster_submission_email || ''}
                              onChange={(e) => setFormData({ ...formData, adjuster_submission_email: e.target.value || null as any })}
                              placeholder="Adjuster firm's generic inbox"
                              className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                            />
                          </div>
                        )}

                        <div className="col-span-2 sm:col-span-1">
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Contact Phone
                          </label>
                          <input
                            type="tel"
                            value={formData.contact_phone || ''}
                            onChange={(e) => setFormData({ ...formData, contact_phone: e.target.value || null })}
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                        </div>

                        <div className="col-span-2 sm:col-span-1">
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Address
                          </label>
                          <input
                            type="text"
                            value={formData.address || ''}
                            onChange={(e) => setFormData({ ...formData, address: e.target.value || null })}
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {/* KPI Settings Section */}
                  {activeModalTab === 'kpi' && (
                    <div className="space-y-6">
                      <div>
                        <p className="text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                          Performance Metrics
                        </p>
                        <h3 className="text-lg font-semibold text-ink">KPI Configuration</h3>
                        <p className="text-sm text-subtle mt-1">
                          Configure service level agreement targets for this client
                        </p>
                      </div>

                      <div className="grid grid-cols-2 gap-5">
                        <div>
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Contact Hours
                          </label>
                          <input
                            type="number"
                            step="0.5"
                            value={formData.kpi_contact_hours || 2}
                            onChange={(e) => setFormData({ ...formData, kpi_contact_hours: e.target.value ? parseFloat(e.target.value) : 2 })}
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                          <p className="text-xs text-subtle mt-1">Hours to acknowledge new order</p>
                        </div>

                        <div>
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Booking Hours
                          </label>
                          <input
                            type="number"
                            step="0.5"
                            value={formData.kpi_booking_hours || 24}
                            onChange={(e) => setFormData({ ...formData, kpi_booking_hours: e.target.value ? parseFloat(e.target.value) : 24 })}
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                          <p className="text-xs text-subtle mt-1">Hours to book inspection</p>
                        </div>

                        <div>
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Visit Days
                          </label>
                          <input
                            type="number"
                            step="0.5"
                            value={formData.kpi_visit_days || 2}
                            onChange={(e) => setFormData({ ...formData, kpi_visit_days: e.target.value ? parseFloat(e.target.value) : 2 })}
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                          <p className="text-xs text-subtle mt-1">Business days to complete inspection</p>
                        </div>

                        <div>
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Report Days
                          </label>
                          <input
                            type="number"
                            step="0.5"
                            value={formData.kpi_report_days || 4}
                            onChange={(e) => setFormData({ ...formData, kpi_report_days: e.target.value ? parseFloat(e.target.value) : 4 })}
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                          <p className="text-xs text-subtle mt-1">Business days to submit report</p>
                        </div>

                        <div>
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Decision Lapse (days)
                          </label>
                          <input
                            type="number"
                            step="1"
                            min="0"
                            value={(formData as any).decision_lapse_days ?? 180}
                            onChange={(e) => setFormData({ ...formData, decision_lapse_days: e.target.value ? parseInt(e.target.value, 10) : 180 } as any)}
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                          <p className="text-xs text-subtle mt-1">With no approval or decline after this long (and everything paid), the job closes as &ldquo;no decision&rdquo;. 0 = never.</p>
                        </div>

                        <div className="col-span-2">
                          <label className="flex items-center gap-2 mt-2">
                            <input
                              type="checkbox"
                              checked={formData.send_booking_confirmation || false}
                              onChange={(e) => setFormData({ ...formData, send_booking_confirmation: e.target.checked })}
                              className="rounded border-line-3 text-gold focus:ring-gold"
                            />
                            <span className="text-sm text-ink">Send booking confirmation to insured</span>
                          </label>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Financial Configuration Section */}
                  {activeModalTab === 'financial' && (
                    <div className="space-y-6">
                      <div>
                        <p className="text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                          Pricing & Margins
                        </p>
                        <h3 className="text-lg font-semibold text-ink">Financial Configuration</h3>
                        <p className="text-sm text-subtle mt-1">
                          Configure report fees, travel allowances, and margin settings for this client
                        </p>
                      </div>

                      <div className="grid grid-cols-2 gap-5">
                        <div>
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            BAR Amount ($)
                          </label>
                          <input
                            type="number"
                            step="0.01"
                            value={formData.bar_amount || ''}
                            onChange={(e) => setFormData({ ...formData, bar_amount: e.target.value ? parseFloat(e.target.value) : null })}
                            placeholder="0.00"
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                          <p className="text-xs text-subtle mt-1">Building Assessment Report fee</p>
                        </div>

                        <div>
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Single Storey Roof Report ($)
                          </label>
                          <input
                            type="number"
                            step="0.01"
                            value={formData.single_storey_roof_report_amount || ''}
                            onChange={(e) => setFormData({ ...formData, single_storey_roof_report_amount: e.target.value ? parseFloat(e.target.value) : null })}
                            placeholder="0.00"
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                          <p className="text-xs text-subtle mt-1">Roof report fee for single-storey</p>
                        </div>

                        <div>
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Double Storey Roof Report ($)
                          </label>
                          <input
                            type="number"
                            step="0.01"
                            value={formData.double_storey_roof_report_amount || ''}
                            onChange={(e) => setFormData({ ...formData, double_storey_roof_report_amount: e.target.value ? parseFloat(e.target.value) : null })}
                            placeholder="0.00"
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                          <p className="text-xs text-subtle mt-1">Roof report fee for double-storey</p>
                        </div>

                        <div>
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Leak Detection Report ($)
                          </label>
                          <input
                            type="number"
                            step="0.01"
                            value={(formData as any).leak_detection_report_amount || ''}
                            onChange={(e) => setFormData({ ...formData, leak_detection_report_amount: e.target.value ? parseFloat(e.target.value) : null } as any)}
                            placeholder="0.00"
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                          <p className="text-xs text-subtle mt-1">Leak detection report fee</p>
                        </div>

                        <div>
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Make Safe ($)
                          </label>
                          <input
                            type="number"
                            step="0.01"
                            value={(formData as any).make_safe_amount || ''}
                            onChange={(e) => setFormData({ ...formData, make_safe_amount: e.target.value ? parseFloat(e.target.value) : null } as any)}
                            placeholder="0.00"
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                          <p className="text-xs text-subtle mt-1">Make safe report fee</p>
                        </div>

                        <div>
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Travel Allowance ($/km)
                          </label>
                          <input
                            type="number"
                            step="0.01"
                            value={formData.travel_allowance_outside_service_area || ''}
                            onChange={(e) => setFormData({ ...formData, travel_allowance_outside_service_area: e.target.value ? parseFloat(e.target.value) : null })}
                            placeholder="0.00"
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                          <p className="text-xs text-subtle mt-1">Per km for work outside service area</p>
                        </div>

                        <div className="col-span-2">
                          <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                            Builder's Margin (%)
                          </label>
                          <input
                            type="number"
                            step="0.1"
                            value={formData.builders_margin_pct || ''}
                            onChange={(e) => setFormData({ ...formData, builders_margin_pct: e.target.value ? parseFloat(e.target.value) : null })}
                            placeholder="e.g. 20 for 20%"
                            className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                          />
                          <p className="text-xs text-subtle mt-1">Margin percentage applied to quotes</p>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Notes Section */}
                  {activeModalTab === 'notes' && (
                    <div className="space-y-6">
                      <div>
                        <p className="text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                          Additional Information
                        </p>
                        <h3 className="text-lg font-semibold text-ink">Notes</h3>
                      </div>

                      <div>
                        <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                          Client Notes
                        </label>
                        <textarea
                          value={formData.notes || ''}
                          onChange={(e) => setFormData({ ...formData, notes: e.target.value || null })}
                          rows={8}
                          placeholder="Add any additional notes about this client..."
                          className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold resize-none"
                        />
                      </div>
                    </div>
                  )}

                  {/* Email Intake Section */}
                  {activeModalTab === 'email-intake' && editingItem && (
                    <div className="space-y-6">
                      {/* Header */}
                      <div>
                        <p className="text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                          Auto Job Lodger
                        </p>
                        <h3 className="text-lg font-semibold text-ink">Email Intake</h3>
                      </div>

                      {emailConfigLoading ? (
                        <div className="text-sm text-subtle">Loading...</div>
                      ) : emailConfig ? (
                        <>
                          {/* Status indicator */}
                          <div className="flex items-center gap-2 text-sm">
                            {!emailConfig.active ? (
                              <><span>⚫</span><span className="text-subtle">Inactive — auto-detection disabled</span></>
                            ) : emailConfig.sender_patterns.filter(p => p.active).length === 0 ? (
                              <><span>🟡</span><span className="text-subtle">Active — no sender patterns yet</span></>
                            ) : (
                              <><span>🟢</span><span className="text-subtle">Active — {emailConfig.sender_patterns.filter(p => p.active).length} sender pattern(s) configured</span></>
                            )}
                          </div>

                          {/* Master toggle */}
                          <div className="flex items-center justify-between py-3 border-b border-line-3">
                            <div>
                              <label className="text-sm font-medium text-ink">Auto-detect orders from this client</label>
                              <p className="text-xs text-subtle mt-0.5">When off, Auto Job Lodger will not process emails from this client</p>
                            </div>
                            <input
                              type="checkbox"
                              checked={emailConfig.active}
                              onChange={async (e) => {
                                const newActive = e.target.checked;
                                const updated = { ...emailConfig, active: newActive };
                                setEmailConfig(updated);
                                await fetch(`/api/clients/${editingItem.id}/email-config`, {
                                  method: 'PATCH',
                                  headers: { 'Content-Type': 'application/json' },
                                  body: JSON.stringify({ active: newActive }),
                                });
                              }}
                              className="rounded border-line-3 text-gold focus:ring-gold h-4 w-4"
                            />
                          </div>

                          {/* Sender Patterns section */}
                          <div className="space-y-3">
                            <div>
                              <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold mb-1">
                                Sender Patterns
                              </label>
                              <p className="text-xs text-subtle">
                                Add the email domains and addresses this client sends orders from. IRC Master will match incoming emails against these patterns.
                              </p>
                            </div>

                            {/* Pattern list */}
                            <div className="space-y-2">
                              {emailConfig.sender_patterns.map((pattern, idx) => (
                                <div key={idx} className="flex items-center gap-2">
                                  <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                                    pattern.type === 'domain' ? 'bg-blue-100 text-blue-800' :
                                    pattern.type === 'email' ? 'bg-purple-100 text-purple-800' :
                                    'bg-orange-100 text-orange-800'
                                  }`}>
                                    {pattern.type.replace('_', ' ')}
                                  </span>
                                  <span className="flex-1 text-sm text-ink">{pattern.value}</span>
                                  <input
                                    type="checkbox"
                                    checked={pattern.active}
                                    onChange={async (e) => {
                                      const updated = emailConfig.sender_patterns.map((p, i) =>
                                        i === idx ? { ...p, active: e.target.checked } : p
                                      );
                                      const newConfig = { ...emailConfig, sender_patterns: updated };
                                      setEmailConfig(newConfig);
                                      await fetch(`/api/clients/${editingItem.id}/email-config`, {
                                        method: 'PATCH',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ sender_patterns: updated }),
                                      });
                                    }}
                                    className="rounded border-line-3 text-gold focus:ring-gold h-4 w-4"
                                  />
                                  <button
                                    onClick={async () => {
                                      const updated = emailConfig.sender_patterns.filter((_, i) => i !== idx);
                                      const newConfig = { ...emailConfig, sender_patterns: updated };
                                      setEmailConfig(newConfig);
                                      await fetch(`/api/clients/${editingItem.id}/email-config`, {
                                        method: 'PATCH',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ sender_patterns: updated }),
                                      });
                                    }}
                                    className="text-subtle hover:text-red-600 transition-colors"
                                  >
                                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                    </svg>
                                  </button>
                                </div>
                              ))}
                            </div>

                            {/* Add pattern */}
                            <div className="flex items-center gap-2">
                              <select
                                value={newPatternType}
                                onChange={(e) => setNewPatternType(e.target.value as 'domain' | 'email' | 'display_name')}
                                className="border border-line-3 rounded px-2 py-1.5 text-xs bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                              >
                                <option value="domain">Domain</option>
                                <option value="email">Email</option>
                                <option value="display_name">Display Name</option>
                              </select>
                              <input
                                type="text"
                                value={newPatternValue}
                                onChange={(e) => setNewPatternValue(e.target.value)}
                                placeholder={newPatternType === 'domain' ? 'e.g. castleinsurance.com.au' : newPatternType === 'email' ? 'e.g. claims@insurer.com' : 'e.g. Castle Insurance'}
                                className="flex-1 border border-line-3 rounded px-2 py-1.5 text-xs bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                              />
                              <button
                                onClick={async () => {
                                  const val = newPatternValue.trim();
                                  if (!val) return;
                                  const newPattern: SenderPattern = { type: newPatternType, value: val, active: true };
                                  const updated = [...emailConfig.sender_patterns, newPattern];
                                  const newConfig = { ...emailConfig, sender_patterns: updated };
                                  setEmailConfig(newConfig);
                                  setNewPatternValue('');
                                  await fetch(`/api/clients/${editingItem.id}/email-config`, {
                                    method: 'PATCH',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ sender_patterns: updated }),
                                  });
                                }}
                                className="px-3 py-1.5 text-xs font-medium text-cream bg-ink rounded hover:bg-ink/90 transition-colors"
                              >
                                Add
                              </button>
                            </div>
                          </div>

                          {/* Parsing Configuration section */}
                          <div className="space-y-4 pt-2">
                            <label className="block text-[10px] uppercase tracking-wider text-subtle font-semibold">
                              Parsing Configuration
                            </label>

                            <div>
                              <label className="block text-xs font-medium text-ink mb-1">Insurer hint for AI</label>
                              <textarea
                                value={emailConfig.insurer_hint ?? ''}
                                onChange={(e) => setEmailConfig({ ...emailConfig, insurer_hint: e.target.value || null })}
                                rows={3}
                                placeholder="Describe how this client's orders are typically formatted e.g. 'Castle Insurance sends a structured list in the email body with a formal PDF attachment. The claim number is labelled Claim Reference.'"
                                className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold resize-none"
                              />
                            </div>

                            <div>
                              <label className="block text-xs font-medium text-ink mb-1">Custom parsing notes</label>
                              <textarea
                                value={emailConfig.custom_parsing_notes ?? ''}
                                onChange={(e) => setEmailConfig({ ...emailConfig, custom_parsing_notes: e.target.value || null })}
                                rows={3}
                                placeholder="Any specific field quirks e.g. 'Excess amount is only in the PDF, never the body'"
                                className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold resize-none"
                              />
                            </div>

                            <div>
                              <label className="block text-xs font-medium text-ink mb-1">Default work order type</label>
                              <select
                                value={emailConfig.default_work_order_type ?? ''}
                                onChange={(e) => setEmailConfig({ ...emailConfig, default_work_order_type: e.target.value || null })}
                                className="w-full border border-line-3 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-gold"
                              >
                                <option value="">None</option>
                                <option value="BAR">BAR</option>
                                <option value="make_safe">Make Safe</option>
                                <option value="roof_report">Roof Report</option>
                                <option value="specialist">Specialist Report</option>
                                <option value="variation">Combination</option>
                              </select>
                            </div>

                            <button
                              onClick={async () => {
                                setEmailConfigSaving(true);
                                await fetch(`/api/clients/${editingItem.id}/email-config`, {
                                  method: 'PATCH',
                                  headers: { 'Content-Type': 'application/json' },
                                  body: JSON.stringify({
                                    insurer_hint: emailConfig.insurer_hint,
                                    custom_parsing_notes: emailConfig.custom_parsing_notes,
                                    default_work_order_type: emailConfig.default_work_order_type,
                                  }),
                                });
                                setEmailConfigSaving(false);
                              }}
                              disabled={emailConfigSaving}
                              className="px-4 py-2 text-sm font-medium text-cream bg-ink rounded hover:bg-ink/90 transition-colors disabled:opacity-50"
                            >
                              {emailConfigSaving ? 'Saving...' : 'Save parsing config'}
                            </button>
                          </div>
                        </>
                      ) : (
                        <div className="text-sm text-subtle">Failed to load email intake config.</div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Modal Footer */}
              <div className="border-t border-line-3 px-6 py-4 bg-surface flex items-center justify-end gap-2">
                {saveError && <p className="mr-auto text-sm text-red-700">{saveError}</p>}
                <button
                  onClick={() => setShowModal(false)}
                  className="px-4 py-2 text-sm font-medium text-body bg-white border border-line-3 rounded hover:bg-line-3 transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={handleSave}
                  className="px-4 py-2 text-sm font-medium text-cream bg-ink rounded hover:bg-ink/90 transition-colors"
                >
                  Save Client
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Delete Confirmation Modal */}
        {showDeleteConfirm && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
            <div className="bg-white rounded-lg p-6 w-full max-w-md">
              <h2 className="text-lg font-semibold text-ink mb-2">Delete Client</h2>
              <p className="text-sm text-ink/70 mb-6">
                Are you sure you want to delete "{itemToDelete?.name}"? This action cannot be undone.
              </p>
              {deleteError && (
                <div className="mb-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                  {deleteError}
                </div>
              )}
              <div className="flex justify-end gap-2">
                <button
                  onClick={() => setShowDeleteConfirm(false)}
                  className="px-4 py-2 text-sm font-medium text-body bg-white border border-line rounded-lg hover:bg-cream transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={confirmDelete}
                  className="px-4 py-2 text-sm font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 transition-colors"
                >
                  Delete
                </button>
              </div>
            </div>
          </div>
        )}

        {/* CSV Import Dialog */}
        <ClientsCsvImportDialog
          isOpen={showCsvImport}
          onClose={() => setShowCsvImport(false)}
          onImport={handleCsvImport}
        />
      </div>
    </div>
  );
}
