/**
 * Local re-export of the M9 idle contract shapes — the module's single import seam for its DTOs.
 *
 * The durable contract lives in `packages/contracts/src/m9-idle-autostop.ts` (owned by neither api nor web/mock).
 * It is consumed here via the relative source path because the `@idlezero/contracts` barrel
 * (`packages/contracts/src/index.ts`) is wired by the SERIAL INTEGRATION STAGE — this module does NOT edit that
 * index (avoids a cross-module collision). Once the integration stage adds
 * `export * from './m9-idle-autostop';` to the contracts index, the line below can be flipped to
 * `export * from '@idlezero/contracts';`-style imports with no other change in this module.
 */
export * from '../../../../contracts/src/m9-idle-autostop';
