// The ONE placement rule lives in @idlezero/contracts so the server and the web share it (LIFE-1 W6). Runtime import by
// path, as billing.controller.ts does for resolveBillingInterval: contracts ships TypeScript source.
export { placementFits, type PlacementVerdict } from '../../../../contracts/src/kept-disk-placement';
