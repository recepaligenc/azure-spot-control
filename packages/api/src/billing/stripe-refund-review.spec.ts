import { StripeService, RefundPlanDriftError } from './stripe.service';
const start = Date.parse('2026-07-01T00:00:00Z') / 1000;
const end = start + 28 * 86400;
const now = new Date((start + 14 * 86400) * 1000);
const invoice = { id: 'in_fixture', created: start, livemode: false, status: 'paid', currency: 'usd', amount_paid: 10000,
  total: 10000, total_excluding_tax: 10000, starting_balance: 0, ending_balance: 0, pre_payment_credit_notes_amount: 0, post_payment_credit_notes_amount: 0,
  lines: { data: [{ amount: 10000, period: { start, end }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } } }], has_more: false },
  payments: { data: [{ status: 'paid', amount_paid: 10000, payment: { payment_intent: 'pi_fixture' } }], has_more: false } };
const prior = (id = 're_prior', amount = 2000, label?: string) => ({ id, amount, currency: 'usd', created: start + 86400, status: 'succeeded', payment_intent: 'pi_fixture', metadata: label ? { spotctlRefundType: label } : {} });
function fixture(refunds = [prior()]) {
  const paging = (rows: unknown[]) => ({ autoPagingToArray: jest.fn(async () => structuredClone(rows)) });
  const invoices = [structuredClone(invoice)];
  const create = jest.fn(async (args: { amount: number }) => ({ id: 're_new', amount: args.amount, status: 'pending' }));
  const client = { invoices: { list: jest.fn(() => paging(invoices)), listLineItems: jest.fn(() => paging(invoice.lines.data)) }, invoicePayments: { list: jest.fn(() => paging(invoice.payments.data)) },
    refunds: { list: jest.fn(() => paging(refunds)), create }, creditNotes: { list: jest.fn(() => paging([])) } };
  const service = Object.create(StripeService.prototype) as StripeService;
  (service as unknown as { stripe: unknown }).stripe = client;
  return { service, client, refunds, create, invoices, paging };
}
it('records IDs, creation, amount, parent payment and invoice mode without unrelated metadata', async () => {
  const h = fixture(); Object.assign(h.refunds[0].metadata, { secret: 'not-for-browser' });
  const plan = await h.service.computeRefundPlan('sub_fixture', now);
  expect(plan.refundSources?.[0]).toEqual({ refundId: 're_prior', paymentIntentId: 'pi_fixture', invoiceIds: ['in_fixture'], amount: 2000, currency: 'usd', createdAt: new Date((start + 86400) * 1000).toISOString(), status: 'succeeded', observedKind: 'unlabelled', mode: 'test' });
  expect(JSON.stringify(plan)).not.toContain('not-for-browser');
});
it('mixed local decisions use existing arithmetic and leave Stripe metadata untouched', async () => {
  const h = fixture([prior('re_a', 1000), prior('re_b', 2000)]);
  const { current, decided } = await h.service.previewRefundDecision('sub_fixture', now, [{ refundId: 're_a', treatAs: 'service' }, { refundId: 're_b', treatAs: 'goodwill' }]);
  expect(current.hold?.reason).toBe('unlabelled-prior-refund'); expect(decided.total).toBe(4000);
  expect(h.refunds.every(r => Object.keys(r.metadata).length === 0)).toBe(true); expect(h.create).not.toHaveBeenCalled();
  expect(h.client.refunds.list).toHaveBeenCalledTimes(1);
});
it('a metadata-only change blocks the old 5000 plan when the current plan owes 3000', async () => {
  const h = fixture([prior('re_prior', 2000, 'goodwill')]);
  const frozen = await h.service.computeRefundPlan('sub_fixture', now); expect(frozen.total).toBe(5000);
  h.refunds[0].metadata.spotctlRefundType = 'service';
  expect((await h.service.computeRefundPlan('sub_fixture', now)).total).toBe(3000);
  await expect(h.service.executeRefundPlan('sub_fixture', frozen)).rejects.toMatchObject({ moneyMoved: false, changes: { refundSourcesChanged: true } });
  expect(h.create).not.toHaveBeenCalled();
});
it.each(['id', 'status', 'created'] as const)('same-total %s change invalidates the source snapshot', async field => {
  const h = fixture([prior('re_prior', 2000, 'goodwill')]); const frozen = await h.service.computeRefundPlan('sub_fixture', now);
  if (field === 'id') h.refunds[0].id = 're_other'; else if (field === 'created') h.refunds[0].created++; else h.refunds[0].status = 'pending';
  await expect(h.service.executeRefundPlan('sub_fixture', frozen)).rejects.toBeInstanceOf(RefundPlanDriftError); expect(h.create).not.toHaveBeenCalled();
});
it('existing Stripe labels cannot be overridden by a local decision', async () => {
  const h = fixture([prior('re_prior', 2000, 'service')]);
  await expect(h.service.previewRefundDecision('sub_fixture', now, [{ refundId: 're_prior', treatAs: 'goodwill' }])).rejects.toThrow(/choices/);
});
it.each(['pending', 'succeeded', 'requires_action'])('an uncheckpointed own %s refund blocks legacy held refresh', async status => {
  const h = fixture(); h.refunds[0].status = status; Object.assign(h.refunds[0].metadata, { kind: 'immediate-cancel-unused', spotctlSubscription: 'sub_fixture' });
  await expect(h.service.refreshHeldRefundPlan('sub_fixture', now)).rejects.toThrow(/already has a live refund/);
});
it.each(['failed', 'canceled'])('an own %s refund does not block safe held refresh', async status => {
  const h = fixture(); h.refunds[0].status = status; Object.assign(h.refunds[0].metadata, { kind: 'immediate-cancel-unused', spotctlSubscription: 'sub_fixture' });
  expect((await h.service.refreshHeldRefundPlan('sub_fixture', now)).total).toBe(5000);
});
it('a full first 1000 does not establish completeness: requests 1001 and refuses overflow', async () => {
  const h = fixture([]); const page = h.paging(Array.from({ length: 1001 }, (_, i) => prior(`re_${i}`)));
  h.client.refunds.list.mockReturnValue(page);
  await expect(h.service.computeRefundPlan('sub_fixture', now)).rejects.toThrow(/complete-review limit/);
  expect(page.autoPagingToArray).toHaveBeenCalledWith({ limit: 1001 }); expect(h.create).not.toHaveBeenCalled();
});
it('exactly 1000 complete source refunds can be reviewed without truncation', async () => {
  const h = fixture(Array.from({ length: 1000 }, (_, i) => prior(`re_${i}`, 1)));
  const plan = await h.service.computeRefundPlan('sub_fixture', now);
  expect(plan.refundSources).toHaveLength(1000); expect(plan.hold).toMatchObject({ unlabelledCount: 1000 });
});
it('contradictory duplicate IDs across sources and malformed facts fail closed', async () => {
  const h = fixture([prior(), prior()]); await expect(h.service.computeRefundPlan('sub_fixture', now)).rejects.toThrow(/source facts/);
  const bad = fixture(); bad.refunds[0].created = Number.NaN; await expect(bad.service.computeRefundPlan('sub_fixture', now)).rejects.toThrow(/source facts/);
});
it('an unchanged v2 plan remains executable', async () => {
  const h = fixture([prior('re_prior', 2000, 'service')]); const plan = await h.service.computeRefundPlan('sub_fixture', now);
  await h.service.executeRefundPlan('sub_fixture', plan); expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 3000 }), expect.anything());
});

it('duplicate paid invoice rows cannot amplify the refund', async () => {
  const h = fixture([]); h.invoices.push(structuredClone(invoice));
  await expect(h.service.computeRefundPlan('sub_fixture', now)).rejects.toThrow(/duplicate paid invoice/);
  expect(h.create).not.toHaveBeenCalled();
});
