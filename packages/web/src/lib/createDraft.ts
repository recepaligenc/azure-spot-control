/**
 * Create-box DRAFT persistence (codex 2026-07-19 R1-F5): a filled create form must survive navigating
 * away to Billing for an upgrade (the view switch unmounts SaasCreate). sessionStorage scope on purpose —
 * per-tab, gone when the tab closes: a draft is working state, not durable data, and it must never leak
 * into another user's session on a shared machine the way localStorage would.
 * Shared by SaasCreate (save/restore/clear) and SaasBilling (the "continue creating" return affordance).
 */
export interface CreateDraftV1 {
  v: 1;
  accountId: string | null;
  name: string;
  region: string;
  size: string;
  osDiskGb: number;
  dataDiskGb: number;
  access: string;
  sshSourceCidr: string;
  sshPublicKey: string;
  maxPrice: number;
  priority: string;
  workload: string;
  idle: boolean;
  /**
   * REQ-BOX-TEMPLATE (additive, optional): the template this form was started from. A detour to Billing unmounts the form;
   * on return the draft's values win, but the form still knows its template (project, active hours, the
   * `fromTemplate` it sends) — a restored draft must not silently become a plain create.
   */
  templateId?: string | null;
  savedAt: string;
}

const KEY = 'idlezero.create.draft.v1';

export function saveCreateDraft(draft: Omit<CreateDraftV1, 'v' | 'savedAt'>): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ ...draft, v: 1, savedAt: new Date().toISOString() }));
  } catch {
    // storage full/denied — a lost draft degrades UX, never the create flow itself
  }
}

/** Returns the stored draft, or null when absent/corrupt/wrong-version (corrupt data is dropped, never thrown). */
export function loadCreateDraft(): CreateDraftV1 | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as CreateDraftV1;
    // EVERY field is validated (codex: a partial v1 object must be discarded whole, never installed into
    // React state where a missing string crashes .trim() or a bad enum reaches the submit payload)
    const str = (x: unknown) => typeof x === 'string';
    const num = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
    if (
      d?.v !== 1
      || !(d.accountId === null || str(d.accountId))
      || !str(d.name) || !str(d.region) || !str(d.size) || !str(d.access)
      || !str(d.sshSourceCidr) || !str(d.sshPublicKey)
      || !num(d.osDiskGb) || !num(d.dataDiskGb) || !num(d.maxPrice)
      || !(d.priority === 'spot' || d.priority === 'on-demand')
      || !(d.access === 'public' || d.access === 'private')
      || !(d.workload === 'dev' || d.workload === 'serving' || d.workload === 'k8s')
      || typeof d.idle !== 'boolean' || !str(d.savedAt)
    ) return null;
    // an absent or malformed template id is just "no template" — it must never discard an otherwise valid draft
    return { ...d, templateId: str(d.templateId) && d.templateId !== '' ? d.templateId : null };
  } catch {
    return null;
  }
}

export function clearCreateDraft(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

/** True when a valid draft exists. Existence IS user intent: the save-effect only writes when the user
 *  typed content or made a deliberate non-default choice — autofill alone (egress CIDR, auto-selected
 *  account) never saves, so a stored draft is always worth the return CTA (codex R2). */
export function hasCreateDraft(): boolean {
  return loadCreateDraft() !== null;
}
