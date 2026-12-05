import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import type { Challan, ChallanItem } from '@/types/challan';
import { logBusinessEvent } from '@/lib/activityCenter';
import { logActivity } from '@/lib/activityLog';
import { fetchAllRows } from '@/lib/fetchAllRows';

// -------------------------------------------------------------------
// Store integration: dispatching a challan must reduce store stock
// for the matching Finished Goods / External Dyed Yarn item via a
// `challan_dispatch` stock transaction. Lookup is by item_code:
//   FG-<lot_no>  (finished goods receipts)
//   EDY-<lot_no> (external dyed yarn receipts)
// If no matching store item exists the line is silently skipped —
// raw materials are never deducted from a challan.
// Edits use net-delta reversal; deletes reverse the full quantity.
// -------------------------------------------------------------------

const sb = supabase as any;

// Insert challan items with a graceful fallback: if the DB doesn't yet
// have the `ref_no` column (migration not applied), retry without it
// so challan creation doesn't fail and leave an empty header behind.
async function insertChallanItems(
  challanId: string,
  items: Omit<ChallanItem, 'id' | 'challan_id'>[],
): Promise<any | null> {
  const base = items.map(item => ({
    challan_id: challanId,
    lot_no: item.lot_no,
    shade_number: item.shade_number,
    color_name: item.color_name,
    packaging_type: item.packaging_type,
    gross_weight: item.gross_weight,
    num_of_units: item.num_of_units,
    net_weight: item.net_weight,
    rate: item.rate,
    amount: item.amount,
  }));
  const full = base.map((row, i) => ({
    ...row,
    ref_no: items[i].ref_no || null,
    lot_type: items[i].lot_type || 'Production',
    denier: (items[i] as any).denier || null,
    // Tiered-rate snapshot + paper-tube surcharge (2026-09-28). Optional
    // columns added by 20260928_client_rates_v2*.sql -- may not exist yet
    // on whichever schema this insert targets, so they drop out below like
    // ref_no/lot_type/denier above if the migration hasn't been run there.
    yarn_cost: (items[i] as any).yarn_cost ?? null,
    overhead_rate: (items[i] as any).overhead_rate ?? null,
    rate_tier_label: (items[i] as any).rate_tier_label ?? null,
    paper_tube_surcharge: (items[i] as any).paper_tube_surcharge || 0,
    // Extra-cones snapshot (2026-10-01): the challan maker's manually
    // entered extra-cone count that produced paper_tube_surcharge above.
    // Added by 20261001_challan_extra_cones*.sql -- same graceful-fallback
    // handling as the other optional columns if that migration hasn't
    // been run yet on whichever schema this insert targets.
    extra_cones: (items[i] as any).extra_cones || 0,
  }));

  // "Other item" lines (2026-10-30): is_custom / description are sent only
  // when at least one line needs them, and then on EVERY row (a bulk insert
  // with differing keys would null the missing ones). They are deliberately
  // NOT part of the missing-column fallback below: silently dropping them
  // would save an other-item line as an empty ghost row, so a DB without the
  // 20261030 migration returns a clear error instead. Ordinary challans keep
  // working on an un-migrated DB.
  if (items.some(it => it.is_custom)) {
    full.forEach((row: any, i) => {
      row.is_custom = !!items[i].is_custom;
      row.description = items[i].is_custom ? (items[i].description || '').trim() : null;
    });
  }

  // Try full insert; on missing column, drop the offending column and retry.
  let attempt: any = full;
  let hasRef = true;
  let hasLotType = true;
  let hasDenier = true;
  let hasYarnCost = true;
  let hasOverheadRate = true;
  let hasRateTierLabel = true;
  let hasSurcharge = true;
  let hasExtraCones = true;
  for (let i = 0; i < 8; i++) {
    const { error } = await supabase.from('challan_items').insert(attempt);
    if (!error) return null;
    const msg = (error.message || '').toLowerCase();
    const code = (error as any).code;
    const missing = code === '42703' || code === 'PGRST204' || msg.includes('column');
    if (!missing) return error;
    if (msg.includes('denier') && hasDenier) {
      hasDenier = false;
    } else if (msg.includes('lot_type') && hasLotType) {
      hasLotType = false;
    } else if (msg.includes('ref_no') && hasRef) {
      hasRef = false;
    } else if (msg.includes('yarn_cost') && hasYarnCost) {
      hasYarnCost = false;
    } else if (msg.includes('overhead_rate') && hasOverheadRate) {
      hasOverheadRate = false;
    } else if (msg.includes('rate_tier_label') && hasRateTierLabel) {
      hasRateTierLabel = false;
    } else if (msg.includes('paper_tube_surcharge') && hasSurcharge) {
      hasSurcharge = false;
    } else if (msg.includes('extra_cones') && hasExtraCones) {
      hasExtraCones = false;
    } else {
      return error;
    }
    attempt = full.map(r => {
      const copy: any = { ...r };
      if (!hasRef) delete copy.ref_no;
      if (!hasLotType) delete copy.lot_type;
      if (!hasDenier) delete copy.denier;
      if (!hasYarnCost) delete copy.yarn_cost;
      if (!hasOverheadRate) delete copy.overhead_rate;
      if (!hasRateTierLabel) delete copy.rate_tier_label;
      if (!hasSurcharge) delete copy.paper_tube_surcharge;
      if (!hasExtraCones) delete copy.extra_cones;
      return copy;
    });
  }
  return null;
}

type AggLine = { lot_no: string; net_weight: number };

/**
 * A challan that has Return Challans against it must not be rewritten: editing
 * deletes and re-inserts every line, but returns point at those exact lines
 * (original_challan_item_id), so the delete is refused by the database and the
 * edit would otherwise leave duplicated lines behind. Checked up front, before
 * anything is changed.
 */
export class ChallanHasReturnsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChallanHasReturnsError';
  }
}

async function assertNoReturnsAgainstChallan(challanId: string, action: 'edited' | 'deleted') {
  const { data, error } = await sb
    .from('challan_return_items')
    .select('challan_returns(return_number)')
    .eq('original_challan_id', challanId);
  if (error) throw error;
  if (data && data.length > 0) {
    const numbers = [...new Set(data.map((r: any) => r.challan_returns?.return_number).filter(Boolean))].join(', ');
    throw new ChallanHasReturnsError(
      `This challan can't be ${action} because it has returns against it (${numbers || 'see Dispatch → Returns'}).`,
    );
  }
}

async function applyChallanStockDelta(
  challan_number: string,
  challan_date: string,
  prev: AggLine[],
  next: AggLine[],
) {
  const agg = new Map<string, number>();
  for (const it of prev) {
    if (!it.lot_no) continue;
    agg.set(it.lot_no, (agg.get(it.lot_no) ?? 0) - Number(it.net_weight || 0));
  }
  for (const it of next) {
    if (!it.lot_no) continue;
    agg.set(it.lot_no, (agg.get(it.lot_no) ?? 0) + Number(it.net_weight || 0));
  }

  const lotsWithDelta = [...agg.entries()].filter(([, d]) => Math.abs(d) > 0.00001);
  if (lotsWithDelta.length === 0) return;

  const candidateCodes = lotsWithDelta.flatMap(([l]) => [`FG-${l}`, `EDY-${l}`]);
  const { data: items, error } = await sb
    .from('store_items')
    .select('id, item_code, unit')
    .in('item_code', candidateCodes);
  if (error) return; // store module may not yet have a matching item; do not block challan
  const byCode = new Map((items ?? []).map((i: any) => [i.item_code, i]));

  for (const [lot, delta] of lotsWithDelta) {
    const item: any = byCode.get(`FG-${lot}`) ?? byCode.get(`EDY-${lot}`);
    if (!item) continue; // not yet received into store — skip
    const { data: txnNum, error: nErr } = await sb.rpc('next_store_txn_number');
    if (nErr) continue;
    await sb.from('store_stock_transactions').insert({
      transaction_number: txnNum,
      transaction_date: challan_date,
      transaction_type: 'challan_dispatch',
      item_id: item.id,
      quantity: -delta, // positive delta dispatched ⇒ negative stock change
      unit: item.unit,
      reference_type: 'challan',
      reference_number: challan_number,
      remarks: `Challan ${challan_number}`,
    });
  }
}


const mapChallan = (r: any): Challan => ({
  id: r.id,
  challan_number: r.challan_number,
  challan_kind: (r.challan_kind === 'edy' ? 'edy' : 'production'),
  date: r.date,
  client_id: r.client_id,
  client_name: r.clients?.client_name || '',
  notes: r.notes || '',
  prepared_by_name: r.prepared_by_name || '',
  receiver_name: r.receiver_name || '',
  receiver_contact_number: r.receiver_contact_number || '',
  created_at: r.created_at,
  created_by: r.created_by || null,
  amount_received: Number(r.amount_received) || 0,
  paid_at: r.paid_at || null,
});

const mapItem = (r: any): ChallanItem => ({
  id: r.id,
  challan_id: r.challan_id,
  lot_no: r.lot_no,
  shade_number: r.shade_number || '',
  color_name: r.color_name || '',
  denier: r.denier || '',
  packaging_type: r.packaging_type || 'paper_tube',
  gross_weight: Number(r.gross_weight) || 0,
  num_of_units: Number(r.num_of_units) ?? Number(r.num_of_paper_tubes) ?? 0,
  net_weight: Number(r.net_weight) || 0,
  rate: Number(r.rate) || 0,
  amount: Number(r.amount) || 0,
  ref_no: r.ref_no || null,
  lot_type: (r.lot_type === 'Sampling' ? 'Sampling' : 'Production'),
  created_by: r.created_by || null,
  yarn_cost: r.yarn_cost != null ? Number(r.yarn_cost) : null,
  overhead_rate: r.overhead_rate != null ? Number(r.overhead_rate) : null,
  rate_tier_label: r.rate_tier_label || null,
  paper_tube_surcharge: Number(r.paper_tube_surcharge) || 0,
  extra_cones: Number(r.extra_cones) || 0,
  is_custom: !!r.is_custom,
  description: r.description || null,
});

export function useChallans() {
  return useQuery({
    queryKey: ['challans'],
    queryFn: async () => {
      const data = await fetchAllRows(() =>
        supabase
          .from('challans')
          .select('*, clients(client_name)')
          .order('created_at', { ascending: false })
          .order('id'),
      );
      return data.map(mapChallan);
    },
  });
}

/** Every challan line. Shared by the challan list and the admin dashboard. */
export function useAllChallanItems() {
  return useQuery({
    queryKey: ['all_challan_items'],
    queryFn: async () =>
      fetchAllRows(() => supabase.from('challan_items').select('*').order('id')),
  });
}

export function useChallan(id: string) {
  return useQuery({
    queryKey: ['challans', id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('challans')
        .select('*, clients(client_name)')
        .eq('id', id)
        .single();
      if (error) throw error;
      return mapChallan(data);
    },
    enabled: !!id,
  });
}

export function useChallanItems(challanId: string) {
  return useQuery({
    queryKey: ['challan_items', challanId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('challan_items')
        .select('*')
        .eq('challan_id', challanId)
        .order('created_at', { ascending: true });
      if (error) throw error;
      return (data || []).map(mapItem);
    },
    enabled: !!challanId,
  });
}

export function useCreateChallan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (payload: {
      challan_number: string;
      date: string;
      client_id: string;
      notes: string;
      prepared_by_name: string;
      receiver_name: string;
      receiver_contact_number: string;
      items: Omit<ChallanItem, 'id' | 'challan_id'>[];
    }) => {
      const { data: challan, error: cErr } = await supabase
        .from('challans')
        .insert({
          challan_number: payload.challan_number,
          challan_kind: 'production',
          date: payload.date,
          client_id: payload.client_id,
          notes: payload.notes,
          prepared_by_name: payload.prepared_by_name,
          receiver_name: payload.receiver_name,
          receiver_contact_number: payload.receiver_contact_number,
        } as any)
        .select()
        .single();
      if (cErr) throw cErr;

      if (payload.items.length > 0) {
        const iErr = await insertChallanItems(challan.id, payload.items);
        if (iErr) {
          // Rollback header so we don't leave an empty challan behind.
          await supabase.from('challans').delete().eq('id', challan.id);
          throw iErr;
        }
      }

      // Store integration: deduct FG / EDY stock for dispatched lots.
      await applyChallanStockDelta(
        payload.challan_number,
        payload.date,
        [],
        payload.items.map(i => ({ lot_no: i.lot_no, net_weight: i.net_weight })),
      );

      return challan;
    },
    onSuccess: (challan, vars) => {
      qc.invalidateQueries({ queryKey: ['challans'] });
      qc.invalidateQueries({ queryKey: ['store_current_stock'] });
      qc.invalidateQueries({ queryKey: ['store_current_stock_by_item'] });
      qc.invalidateQueries({ queryKey: ['store_transactions'] });
      const totalKg = vars.items.reduce((s, i) => s + (Number(i.net_weight) || 0), 0);
      const otherItems = vars.items.filter(i => i.is_custom).length;
      logBusinessEvent({
        module: 'dispatch', eventType: 'challan.created', severity: 'success',
        entityType: 'challan', entityId: challan.id, referenceNumber: vars.challan_number,
        summary: `Created Challan ${vars.challan_number} — ${vars.items.length - otherItems} lot(s)${otherItems ? ` + ${otherItems} other item(s)` : ''}, ${totalKg.toFixed(2)} kg`,
        details: { items: vars.items.length, other_items: otherItems, total_kg: totalKg, date: vars.date },
      });
    },
  });
}

export function useUpdateChallan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (payload: {
      id: string;
      challan_number: string;
      date: string;
      client_id: string;
      notes: string;
      prepared_by_name: string;
      receiver_name: string;
      receiver_contact_number: string;
      items: Omit<ChallanItem, 'id' | 'challan_id'>[];
    }) => {
      await assertNoReturnsAgainstChallan(payload.id, 'edited');

      // Snapshot previous items + previous challan_number/date so we can
      // post the correct reversal even if the user just edited the header.
      const { data: prevChallan } = await sb
        .from('challans')
        .select('challan_number, date')
        .eq('id', payload.id)
        .single();
      const { data: prevItemsRaw } = await sb
        .from('challan_items')
        .select('lot_no, net_weight')
        .eq('challan_id', payload.id);
      const prevItems: AggLine[] = (prevItemsRaw ?? []).map((r: any) => ({
        lot_no: r.lot_no, net_weight: Number(r.net_weight) || 0,
      }));

      const { error: cErr } = await supabase
        .from('challans')
        .update({
          challan_number: payload.challan_number,
          date: payload.date,
          client_id: payload.client_id,
          notes: payload.notes,
          prepared_by_name: payload.prepared_by_name,
          receiver_name: payload.receiver_name,
          receiver_contact_number: payload.receiver_contact_number,
        })
        .eq('id', payload.id);
      if (cErr) throw cErr;

      const { error: delErr } = await supabase.from('challan_items').delete().eq('challan_id', payload.id);
      if (delErr) throw delErr; // never insert the new lines on top of old ones
      if (payload.items.length > 0) {
        const iErr = await insertChallanItems(payload.id, payload.items);
        if (iErr) throw iErr;
      }

      // Reverse old stock impact (under previous challan number) and apply new.
      if (prevChallan && (prevChallan.challan_number !== payload.challan_number)) {
        await applyChallanStockDelta(prevChallan.challan_number, prevChallan.date, prevItems, []);
        await applyChallanStockDelta(
          payload.challan_number, payload.date, [],
          payload.items.map(i => ({ lot_no: i.lot_no, net_weight: i.net_weight })),
        );
      } else {
        await applyChallanStockDelta(
          payload.challan_number, payload.date, prevItems,
          payload.items.map(i => ({ lot_no: i.lot_no, net_weight: i.net_weight })),
        );
      }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['challans'] });
      qc.invalidateQueries({ queryKey: ['store_current_stock'] });
      qc.invalidateQueries({ queryKey: ['store_current_stock_by_item'] });
      qc.invalidateQueries({ queryKey: ['store_transactions'] });
    },
  });
}

export function useDeleteChallan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      await assertNoReturnsAgainstChallan(id, 'deleted');

      // Snapshot challan + items, post reversal transactions, then delete.
      const { data: prevChallan } = await sb
        .from('challans').select('challan_number, date').eq('id', id).single();
      const { data: prevItemsRaw } = await sb
        .from('challan_items').select('lot_no, net_weight').eq('challan_id', id);
      const prevItems: AggLine[] = (prevItemsRaw ?? []).map((r: any) => ({
        lot_no: r.lot_no, net_weight: Number(r.net_weight) || 0,
      }));

      await supabase.from('challan_items').delete().eq('challan_id', id);
      const { data: deleted, error } = await supabase.from('challans').delete().eq('id', id).select('id');
      if (error) throw error;
      if (!deleted || deleted.length === 0) {
        throw new Error('Delete blocked by row-level security. Apply the latest SQL migration (permissive_write_policies).');
      }

      if (prevChallan) {
        await applyChallanStockDelta(prevChallan.challan_number, prevChallan.date, prevItems, []);
      }
    },
    onSuccess: (_d, id) => {
      qc.invalidateQueries({ queryKey: ['challans'] });
      qc.invalidateQueries({ queryKey: ['store_current_stock'] });
      qc.invalidateQueries({ queryKey: ['store_current_stock_by_item'] });
      qc.invalidateQueries({ queryKey: ['store_transactions'] });
      logBusinessEvent({
        module: 'dispatch', eventType: 'challan.deleted', severity: 'warning',
        entityType: 'challan', entityId: id, summary: 'Challan deleted',
      });
    },
  });
}

// ------------------------------------------------------------------
// EDY Challan creation. Reuses the same challans/challan_items tables
// but marks the header with challan_kind='edy' and stores
//   lot_no        = EDY receipt number
//   color_name    = Dyer (supplier) name
//   shade_number  = Shade
//   gross_weight  = dispatched gross weight
//   num_of_units  = # of cones
//   packaging_type / net_weight / rate / amount default to chesse / 0
// Stock deduction still hits store (EDY-<lot_no>) but by gross weight.
// ------------------------------------------------------------------
export interface EDYChallanItemInput {
  lot_no: string;         // EDY receipt number
  dyer: string;
  shade_number: string;
  gross_weight: number;
  num_of_units: number;   // cones
}

async function applyEDYStockDelta(
  challan_number: string,
  challan_date: string,
  prev: { lot_no: string; gross_weight: number }[],
  next: { lot_no: string; gross_weight: number }[],
) {
  const agg = new Map<string, number>();
  for (const it of prev) {
    if (!it.lot_no) continue;
    agg.set(it.lot_no, (agg.get(it.lot_no) ?? 0) - Number(it.gross_weight || 0));
  }
  for (const it of next) {
    if (!it.lot_no) continue;
    agg.set(it.lot_no, (agg.get(it.lot_no) ?? 0) + Number(it.gross_weight || 0));
  }
  const withDelta = [...agg.entries()].filter(([, d]) => Math.abs(d) > 0.00001);
  if (withDelta.length === 0) return;

  const codes = withDelta.map(([l]) => `EDY-${l}`);
  const { data: items, error } = await sb
    .from('store_items').select('id, item_code, unit').in('item_code', codes);
  if (error) return;
  const byCode = new Map((items ?? []).map((i: any) => [i.item_code, i]));

  for (const [lot, delta] of withDelta) {
    const item: any = byCode.get(`EDY-${lot}`);
    if (!item) continue;
    const { data: txnNum, error: nErr } = await sb.rpc('next_store_txn_number');
    if (nErr) continue;
    await sb.from('store_stock_transactions').insert({
      transaction_number: txnNum,
      transaction_date: challan_date,
      transaction_type: 'challan_dispatch',
      item_id: item.id,
      quantity: -delta,
      unit: item.unit,
      reference_type: 'challan',
      reference_number: challan_number,
      remarks: `EDY Challan ${challan_number}`,
    });
  }
}

export function useCreateEDYChallan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (payload: {
      challan_number: string;
      date: string;
      client_id: string;
      notes: string;
      prepared_by_name: string;
      receiver_name: string;
      receiver_contact_number: string;
      items: EDYChallanItemInput[];
    }) => {
      const { data: challan, error: cErr } = await supabase
        .from('challans')
        .insert({
          challan_number: payload.challan_number,
          challan_kind: 'edy',
          date: payload.date,
          client_id: payload.client_id,
          notes: payload.notes,
          prepared_by_name: payload.prepared_by_name,
          receiver_name: payload.receiver_name,
          receiver_contact_number: payload.receiver_contact_number,
        } as any)
        .select()
        .single();
      if (cErr) throw cErr;

      if (payload.items.length > 0) {
        const { error: iErr } = await supabase.from('challan_items').insert(
          payload.items.map(item => ({
            challan_id: challan.id,
            lot_no: item.lot_no,
            shade_number: item.shade_number,
            color_name: item.dyer,        // dyer stored in color_name for reuse
            packaging_type: 'chesse',
            gross_weight: item.gross_weight,
            num_of_units: item.num_of_units,
            net_weight: 0,
            rate: 0,
            amount: 0,
          }))
        );
        if (iErr) throw iErr;
      }

      await applyEDYStockDelta(
        payload.challan_number, payload.date, [],
        payload.items.map(i => ({ lot_no: i.lot_no, gross_weight: i.gross_weight })),
      );

      return challan;
    },
    onSuccess: (challan, vars) => {
      qc.invalidateQueries({ queryKey: ['challans'] });
      qc.invalidateQueries({ queryKey: ['store_current_stock'] });
      qc.invalidateQueries({ queryKey: ['store_current_stock_by_item'] });
      qc.invalidateQueries({ queryKey: ['store_transactions'] });
      const totalKg = vars.items.reduce((s, i) => s + (Number(i.gross_weight) || 0), 0);
      logBusinessEvent({
        module: 'dispatch', eventType: 'challan.created', severity: 'success',
        entityType: 'challan', entityId: challan.id, referenceNumber: vars.challan_number,
        summary: `Created EDY Challan ${vars.challan_number} — ${vars.items.length} lot(s), ${totalKg.toFixed(2)} kg`,
        details: { items: vars.items.length, total_kg: totalKg, date: vars.date, kind: 'edy' },
      });
    },
  });
}

// ------------------------------------------------------------------
// Payment tracking (admin only, enforced in the UI).
// `amount_received` on public.challans drives Paid / Partially Paid /
// Unpaid. `paid_at` is stamped when a challan becomes fully paid.
// Tolerates a DB where the migration hasn't been applied yet.
// ------------------------------------------------------------------
type PaymentUpdate = {
  id: string;
  challan_number: string;
  amount_received: number;
  total: number;
  prev_received?: number;
};

async function writePayment(u: PaymentUpdate) {
  const fullyPaid = u.total > 0 && u.amount_received >= u.total - 0.005;
  const payload: any = {
    amount_received: Number(u.amount_received.toFixed(2)),
    paid_at: fullyPaid ? new Date().toISOString() : null,
  };
  let { error } = await sb.from('challans').update(payload).eq('id', u.id);
  if (error) {
    const msg = (error.message || '').toLowerCase();
    if (msg.includes('paid_at')) {
      delete payload.paid_at;
      const retry = await sb.from('challans').update(payload).eq('id', u.id);
      error = retry.error;
    }
  }
  if (error) throw error;
  await logActivity({
    action: 'Payment Update',
    referenceType: 'challan',
    referenceId: u.id,
    section: 'Payment',
    itemLabel: `Challan ${u.challan_number}`,
    prev: u.prev_received != null ? u.prev_received.toFixed(2) : null,
    next: payload.amount_received.toFixed(2),
    unit: 'Rs.',
  });
}

export function useUpdateChallanPayment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (u: PaymentUpdate) => { await writePayment(u); },
    onSuccess: (_d, u) => {
      qc.invalidateQueries({ queryKey: ['challans'] });
      logBusinessEvent({
        module: 'dispatch', eventType: 'challan.payment_updated', severity: 'info',
        entityType: 'challan', entityId: u.id, referenceNumber: u.challan_number,
        summary: `Challan ${u.challan_number} payment set to Rs. ${u.amount_received.toFixed(2)} of Rs. ${u.total.toFixed(2)}`,
        details: { amount_received: u.amount_received, total: u.total },
      });
    },
  });
}

export function useBulkMarkChallansPaid() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (rows: PaymentUpdate[]) => {
      for (const r of rows) await writePayment(r);
      return rows.length;
    },
    onSuccess: (count, rows) => {
      qc.invalidateQueries({ queryKey: ['challans'] });
      logBusinessEvent({
        module: 'dispatch', eventType: 'challan.payment_updated', severity: 'success',
        entityType: 'challan', summary: `Marked ${count} challan(s) as Paid`,
        details: { challans: rows.map(r => r.challan_number) },
      });
    },
  });
}
