/** Operator decisions are local to this cancellation; these never rewrite Stripe metadata. */
export interface RefundLocalDecisionV1 { refundId: string; treatAs: 'service' | 'goodwill' }
export interface RefundSourceV1 {
  refundId: string; paymentIntentId: string; invoiceIds: string[];
  amount: number; currency: string; createdAt: string;
  status: 'pending' | 'requires_action' | 'succeeded' | 'failed' | 'canceled';
  observedKind: 'service' | 'goodwill' | 'unlabelled';
  mode: 'live' | 'test' | 'unknown';
}
export interface RefundReviewRequestV1 {
  subscriptionId: string; revision: number; snapshotDigest: string;
  decisions: RefundLocalDecisionV1[];
}
export interface RefundDecisionPreviewV1 {
  subscriptionId: string; revision: number; snapshotDigest: string; previewDigest: string;
  amount: number; currency: string | null;
}
export interface RefundDecisionConfirmV1 extends RefundReviewRequestV1 { previewDigest: string }
/** An operator's statement, not verified Stripe money and not added to automatic refund totals. */
export interface RefundOutsideAttestationV1 { amountMinor: number; currency: string }
export interface RefundHoldReviewV1 {
  revision: number; snapshotDigest: string | null; heldSince: string | null;
  snapshotAt: string | null; sources: RefundSourceV1[]; detailsComplete: boolean;
}
