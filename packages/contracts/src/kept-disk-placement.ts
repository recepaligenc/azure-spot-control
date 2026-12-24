/**
 * Can this disk be attached to a VM placed like that? (LIFE-1 Part D4/D5.) PURE — the same rule for "attach a kept
 * disk to a box" and "create a box with a kept disk", and the rule the UI uses to offer only compatible disks.
 * Lives in contracts (LIFE-1 W6) so the server and the web run the SAME code — a second copy would drift.
 *  - same region (case- and space-insensitive, as ARM normalises it);
 *  - a zone-redundant disk (`*_ZRS`) attaches to any VM in its region, zonal or not;
 *  - any other (locally redundant) disk keeps its placement: a regional disk only to a regional VM, a zonal disk only
 *    to a VM in that same zone.
 */
export type PlacementVerdict = { ok: true } | { ok: false; reason: string };

const norm = (r: string | null | undefined) => (r ?? '').toLowerCase().replace(/\s+/g, '');

export function placementFits(
  disk: { location: string | null; zones: string[]; sku: string | null },
  vm: { location: string | null; zones: string[] },
): PlacementVerdict {
  if (!norm(disk.location) || norm(disk.location) !== norm(vm.location)) {
    return { ok: false, reason: `the disk is in ${disk.location ?? 'an unknown region'}, the box in ${vm.location ?? 'an unknown region'}` };
  }
  if ((disk.sku ?? '').toUpperCase().endsWith('_ZRS')) return { ok: true };
  const dz = [...disk.zones].sort().join(',');
  const vz = [...vm.zones].sort().join(',');
  if (dz === vz) return { ok: true };
  if (!dz) return { ok: false, reason: 'the disk is regional and the box is in an availability zone' };
  if (!vz) return { ok: false, reason: `the disk is in zone ${dz} and the box is regional` };
  return { ok: false, reason: `the disk is in zone ${dz} and the box in zone ${vz}` };
}
