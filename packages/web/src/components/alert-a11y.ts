/**
 * ONE accessible-Alert contract, applied wherever a warm accent carries an Alert TITLE.
 *
 * The defect it closes: Mantine renders an Alert's title in the alert's own accent colour, and this project's warm
 * accents (yellow · orange · lime · teal) are AA for LARGE text only — recorded in CLAUDE.md as an owner
 * brand-palette call. So every warm Alert with a title carries a latent WCAG contrast failure, and only the ones
 * the visual harness happens to RENDER get caught. On 2026-09-09 a single new mock fixture pushed the box count
 * to its plan cap, rendered `SaasCreate`'s yellow "Box limit reached" alert for the first time, and failed the
 * gating contrast check at all three viewports — a defect that had been shippable for as long as the alert existed.
 *
 * The accent keeps the job it is good at (icon and border identify the tone at a glance); the TITLE renders in body
 * text colour, which is what a reader actually has to read. No brand colour changes, and nothing is taken away:
 * the title's words already carry the state, so colour was never the only cue (§4.5).
 *
 * It lives here rather than beside one component because the previous copy did, and a second hand-rolled copy next
 * to the same contract is how the next correction reaches one site and not the others (§1.6 author rule 2).
 */
export const ALERT_A11Y = {
  closeButtonLabel: 'Dismiss this message',
  styles: { title: { color: 'var(--mantine-color-text)' } },
} as const;
