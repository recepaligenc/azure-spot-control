/**
 * The data-disk script is EXECUTED here (review P-15: string-presence tests let two real defects through) with the
 * disk tools stubbed on PATH, over the disk states that matter: raw, ext4 with a label, ext4 WITHOUT a label (what
 * create-vm.sh's old fs_setup produced), a partitioned disk, a foreign filesystem, and no disk at all.
 */
import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CLOUD_INIT_TEMPLATE } from './cloud-init-template';

/** The data-disk script, cut out of the template by its write_files block (no YAML parser: the block is a literal `|`
 *  scalar indented six spaces, and this stays a plain-text extraction so the test needs no extra dependency). */
function scriptFromTemplate(): string {
  const start = CLOUD_INIT_TEMPLATE.indexOf('  - path: /opt/devbox/data-disk.sh');
  const contentAt = CLOUD_INIT_TEMPLATE.indexOf('content: |\n', start) + 'content: |\n'.length;
  const end = CLOUD_INIT_TEMPLATE.indexOf('\n  - path:', contentAt);
  return CLOUD_INIT_TEMPLATE.slice(contentAt, end).split('\n').map((l) => l.replace(/^ {6}/, '')).join('\n') + '\n';
}
const script = scriptFromTemplate();

type Disk = { present: boolean; fstype?: string; pttype?: string; probeExit?: number };

function run(disk: Disk) {
  const dir = mkdtempSync(join(tmpdir(), 'devbox-dd-'));
  const bin = join(dir, 'bin'); mkdirSync(bin);
  const dev = join(dir, 'lun0'); if (disk.present) writeFileSync(dev, '');
  const log = join(dir, 'calls.log'); const fstab = join(dir, 'fstab'); writeFileSync(fstab, '');
  const stub = (name: string, body: string) => { const f = join(bin, name); writeFileSync(f, `#!/usr/bin/env bash\necho "${name} $*" >> "$CALLS"\n${body}\n`); chmodSync(f, 0o755); };
  stub('logger', 'exit 0');
  stub('sleep', 'exit 0');
  stub('mkfs.ext4', 'exit 0');
  stub('udevadm', 'exit 0');
  stub('mount', 'exit 0');
  stub('mountpoint', 'exit 1');
  stub('blkid', `
    if [[ " $* " == *" -s TYPE "* ]]; then printf '%s' "${disk.fstype ?? ''}"; exit 0; fi
    if [[ " $* " == *" -s PTTYPE "* ]]; then printf '%s' "${disk.pttype ?? ''}"; exit 0; fi
    exit ${disk.probeExit ?? (disk.fstype || disk.pttype ? 0 : 2)}`);
  // the script is rewritten to point at the sandbox: device path, fstab, mkdir target, and a 1-iteration wait
  const patched = script
    .replace('DEV=/dev/disk/azure/scsi1/lun0', `DEV=${dev}`)
    .replace(/\/etc\/fstab/g, fstab)
    .replace('mkdir -p /data', `mkdir -p ${join(dir, 'data')}`)
    .replace('for _ in $(seq 1 180)', 'for _ in $(seq 1 1)');
  const file = join(dir, 'data-disk.sh'); writeFileSync(file, patched); chmodSync(file, 0o755);
  let status = 0;
  try { execFileSync('bash', [file], { env: { PATH: `${bin}:/usr/bin:/bin`, CALLS: log }, stdio: 'pipe' }); } catch (e) { status = (e as { status: number }).status; }
  const calls = existsSync(log) ? readFileSync(log, 'utf8') : '';
  return { status, calls, fstab: readFileSync(fstab, 'utf8') };
}

describe('devbox data-disk script (executed with stubbed disk tools)', () => {
  it('formats a RAW disk once (no filesystem, no partition table) and mounts it by the LUN path', () => {
    const r = run({ present: true });
    expect(r.status).toBe(0);
    expect(r.calls).toMatch(/mkfs\.ext4 -q -L devbox-data/);
    expect(r.fstab).toMatch(/lun0 \/data ext4 defaults,nofail,x-systemd\.device-timeout=10 0 2/);
    expect(r.calls).toMatch(/^mount \/data$/m);
  });

  it('NEVER formats an ext4 disk WITHOUT a label (create-vm.sh\'s old fs_setup) and still mounts it (P-11)', () => {
    const r = run({ present: true, fstype: 'ext4' });
    expect(r.status).toBe(0);
    expect(r.calls).not.toMatch(/mkfs/);
    expect(r.calls).toMatch(/^mount \/data$/m);
    expect(r.fstab).not.toMatch(/LABEL=/);
  });

  it('never formats a labelled ext4 disk (a disk this script formatted earlier)', () => {
    const r = run({ present: true, fstype: 'ext4' });
    expect(r.calls).not.toMatch(/mkfs/);
  });

  it('REFUSES a partitioned disk (partition table, no whole-disk filesystem) — the old blkid TYPE check would have formatted it (P-12a)', () => {
    const r = run({ present: true, pttype: 'gpt' });
    expect(r.status).toBe(1);
    expect(r.calls).not.toMatch(/mkfs/);
    expect(r.calls).not.toMatch(/^mount/m);
  });

  it('REFUSES when blkid errors (anything but "nothing found") — a probe failure is not an empty disk (P-12b)', () => {
    const r = run({ present: true, probeExit: 1 });
    expect(r.status).toBe(1);
    expect(r.calls).not.toMatch(/mkfs/);
  });

  it('refuses a foreign filesystem (xfs) rather than mounting it as ext4', () => {
    const r = run({ present: true, fstype: 'xfs' });
    expect(r.status).toBe(1);
    expect(r.calls).not.toMatch(/mkfs|^mount/m);
  });

  it('exits 0 without touching anything when no data disk is attached (a box without a data disk still boots)', () => {
    const r = run({ present: false });
    expect(r.status).toBe(0);
    expect(r.calls).not.toMatch(/mkfs|^mount|blkid/m);
  });
});
