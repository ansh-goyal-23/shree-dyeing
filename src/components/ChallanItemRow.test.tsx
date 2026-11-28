import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import ChallanItemRow, { type ItemData } from './ChallanItemRow';
import type { ClientRate, ClientYarnCost, ClientRateTier } from '@/hooks/useClientRates';

const base: ItemData = {
  lot_no: '1610', shade_number: '1610', color_name: 'RED', denier: '150/tex', packaging_type: 'paper_tube',
  gross_weight: 10.6, num_of_units: 10, net_weight: 10, rate: 270, amount: 2700, lot_type: 'Production', ref_no: '',
  yarn_cost: 160, overhead_rate: 110, rate_tier_label: '6-49 kg', paper_tube_surcharge: 0, extra_cones: 0,
};

type RowProps = React.ComponentProps<typeof ChallanItemRow>;
type RateProps = Pick<RowProps, 'clientId' | 'rateMode' | 'clientRates' | 'yarnCosts' | 'rateTiers'>;

const yarnCosts: ClientYarnCost[] = [{ id: 'y1', client_id: 'c1', yarn_type: '150/tex', rate_per_kg: 160, created_at: '' }];
const rateTiers: ClientRateTier[] = [
  { id: 't1', client_id: 'c1', min_qty: 6, max_qty: 49, overhead_rate: 110, label: '6-49 kg', sort_order: 1, created_at: '' },
];
const tiered: RateProps = { clientId: 'c1', rateMode: 'tiered', yarnCosts, rateTiers, clientRates: [] };

const flatRates: ClientRate[] = [
  { id: 'r1', client_id: 'c2', yarn_type: '150/tex', production_rate: 250, sampling_rate: 300, same_rate: false, created_at: '' },
];
const flat: RateProps = { clientId: 'c2', rateMode: 'flat', clientRates: flatRates };

const mount = (item: ItemData, rateProps: RateProps) => {
  const onChange = vi.fn();
  render(
    <table><tbody>
      <ChallanItemRow index={0} item={item} lots={[]} onChange={onChange} onRemove={() => {}} {...rateProps} />
    </tbody></table>,
  );
  return onChange;
};

describe('ChallanItemRow: the rate can always be typed over', () => {
  it('tiered client: the rate is an input, and typing records it as manual with the overhead actually charged', () => {
    const onChange = mount(base, tiered);
    const rate = screen.getByPlaceholderText('0.00') as HTMLInputElement;
    expect(rate.value).toBe('270');
    fireEvent.change(rate, { target: { value: '255' } });
    const next = onChange.mock.calls[0][1];
    expect(next.rate).toBe(255);
    expect(next.amount).toBe(2550);
    expect(next.rate_manual).toBe(true);
    expect(next.overhead_rate).toBe(95); // 255 - yarn cost 160
  });

  it('shows "Edited · list ₹…" with a reset that goes back to the tier rate', () => {
    const onChange = mount({ ...base, rate: 255, amount: 2550, rate_manual: true, overhead_rate: 95 }, tiered);
    expect(screen.getByText(/Edited · list ₹270\.00/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('reset'));
    const next = onChange.mock.calls[0][1];
    expect(next.rate).toBe(270);
    expect(next.amount).toBe(2700);
    expect(next.rate_manual).toBe(false);
    expect(next.overhead_rate).toBe(110);
  });

  it('shows no "Edited" hint while the rate matches the list rate', () => {
    mount(base, tiered);
    expect(screen.queryByText(/Edited/)).toBeNull();
  });

  it('flat client: a typed rate survives a lot-type change, an untouched one is refreshed from the rate table', () => {
    const typed = mount({ ...base, yarn_cost: null, overhead_rate: null, rate_tier_label: null, rate: 240, amount: 2400, rate_manual: true }, flat);
    fireEvent.change(screen.getByDisplayValue('Production'), { target: { value: 'Sampling' } });
    expect(typed.mock.calls[0][1].rate).toBe(240);
    expect(typed.mock.calls[0][1].amount).toBe(2400);
  });

  it('flat client: without a typed rate the lot-type change still looks the rate up', () => {
    document.body.innerHTML = '';
    const untouched = mount({ ...base, yarn_cost: null, overhead_rate: null, rate_tier_label: null, rate: 250, amount: 2500 }, flat);
    fireEvent.change(screen.getByDisplayValue('Production'), { target: { value: 'Sampling' } });
    expect(untouched.mock.calls[0][1].rate).toBe(300);
    expect(untouched.mock.calls[0][1].amount).toBe(3000);
  });
});
