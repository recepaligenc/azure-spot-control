// Regenerate the embedded copy after editing provision/cloud-init.template.yaml:
//   node -e "const fs=require('fs');const s=fs.readFileSync('provision/cloud-init.template.yaml','utf8');const p='packages/api/src/azure/cloud-init-template.ts';const t=fs.readFileSync(p,'utf8');fs.writeFileSync(p,t.replace(/export const CLOUD_INIT_TEMPLATE = [\\s\\S]*$/,'export const CLOUD_INIT_TEMPLATE = '+JSON.stringify(s)+';\\n'))"
import { readFileSync } from 'fs';
import { join } from 'path';
import { CLOUD_INIT_TEMPLATE } from './cloud-init-template';
import { renderCloudInit, projectLabel, CloudInitRenderError } from './cloud-init-render';

const CANONICAL = join(__dirname, '..', '..', '..', '..', 'provision', 'cloud-init.template.yaml');

describe('cloud-init render (WATCHER=WIRE, 2026-10-27)', () => {
  it('the embedded template is byte-identical to provision/cloud-init.template.yaml (one source, two consumers)', () => {
    expect(CLOUD_INIT_TEMPLATE).toBe(readFileSync(CANONICAL, 'utf8'));
  });

  it('substitutes ONLY ${PROJECT} and ${ADMIN_USER} (envsubst parity) and leaves the embedded bash untouched', () => {
    const yaml = Buffer.from(renderCloudInit({ project: 'orion', adminUser: 'azureuser' }), 'base64').toString('utf8');
    expect(yaml).toContain('# VM self-configuration for project: orion');
    expect(yaml).toContain('usermod -aG docker azureuser');
    expect(yaml).not.toContain('${PROJECT}');
    expect(yaml).not.toContain('${ADMIN_USER}');
    expect(yaml).toContain('for dir in /data/*/; do'); // bash `$dir` survives
    expect(yaml).toContain('$(date -u +%FT%TZ)'); // bash command substitution survives
    expect(yaml.startsWith('#cloud-config')).toBe(true);
  });

  it('the eviction watcher tolerates whitespace in the IMDS JSON (the old full-text match did not)', () => {
    expect(CLOUD_INIT_TEMPLATE).toContain(`grep -Eq '"EventType"[[:space:]]*:[[:space:]]*"Preempt"'`);
    expect(CLOUD_INIT_TEMPLATE).not.toContain(`grep -q '"EventType":"Preempt"'`);
  });

  it.each([
    ['empty project', ''],
    ['newline in project (YAML injection)', 'a\nruncmd:'],
    ['leading dash', '-x'],
    ['65 chars', 'a'.repeat(65)],
    ['a space', 'My Project'],
    ['a slash', 'a/b'],
    ['a hash', 'a#b'],
    ['a colon', 'a:b'],
    ['a pipe', 'a|b'],
    ['a dollar / replace pattern', 'a$&b'],
    ['a backtick', 'a`id`b'],
    ['a quote', 'a"b'],
    ['a placeholder inside the value', 'x${ADMIN_USER}y'],
  ])('an unusable project (%s) is replaced by the safe label, never written and never refused (P-1/P-9)', (_label, project) => {
    const yaml = Buffer.from(renderCloudInit({ project, adminUser: 'azureuser' }), 'base64').toString('utf8');
    expect(yaml).toContain('# VM self-configuration for project: box');
    expect(yaml).not.toContain(project === '' ? '\u0000' : project);
    expect(yaml).not.toContain('${ADMIN_USER}');
  });

  it('projectLabel takes the first safe candidate (project, then name) and falls back to box', () => {
    expect(projectLabel('My Project', 'web-eu')).toBe('web-eu');
    expect(projectLabel(undefined, '-bad')).toBe('box');
    expect(projectLabel('orion', 'web-eu')).toBe('orion');
  });

  it('refuses a bad admin user (it reaches usermod) — a product constant, so this can only be a programming error', () => {
    expect(() => renderCloudInit({ project: 'orion', adminUser: 'Root;rm' })).toThrow(CloudInitRenderError);
    expect(() => renderCloudInit({ project: 'orion', adminUser: 'az$ureuser' })).toThrow(CloudInitRenderError);
  });

  it('mounts /data from a unit that waits for a LATE-attached disk (the app attaches it after the VM exists), and arms the watcher before the docker install (P-8)', () => {
    expect(CLOUD_INIT_TEMPLATE).not.toMatch(/^fs_setup:/m);
    expect(CLOUD_INIT_TEMPLATE).not.toMatch(/^mounts:/m);
    expect(CLOUD_INIT_TEMPLATE).toContain('/opt/devbox/data-disk.sh');
    expect(CLOUD_INIT_TEMPLATE).toContain('blkid -p -o value -s TYPE');
    expect(CLOUD_INIT_TEMPLATE).toContain('blkid -p -o value -s PTTYPE');
    expect(CLOUD_INIT_TEMPLATE).toContain('nofail');
    const run = CLOUD_INIT_TEMPLATE.slice(CLOUD_INIT_TEMPLATE.indexOf('runcmd:'));
    expect(run.indexOf('devbox-evict-watch.service')).toBeLessThan(run.indexOf('get.docker.com'));
    expect(run.indexOf('devbox-data-disk.service')).toBeLessThan(run.indexOf('get.docker.com'));
  });

  it('stays under Azure\'s 64 KiB customData limit', () => {
    expect(renderCloudInit({ project: 'p', adminUser: 'azureuser' }).length).toBeLessThan(64 * 1024);
  });
});
