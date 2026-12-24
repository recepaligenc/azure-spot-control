import { describe, expect, it } from 'vitest';
import { adviseSizing, type SizingAnswers } from './sizing-advice';

const base: SizingAnswers = { purpose: 'dev', workloads: ['web'], techs: ['node'], users: 'me', data: 'external', tolerance: 'yes' };

describe('adviseSizing — rule-based, three options with reasons and a data-disk suggestion', () => {
  it('a small personal web app: Small is recommended, with a smaller and a larger neighbour and no data disk', () => {
    const a = adviseSizing(base);
    expect(a.options.map((o) => o.key)).toEqual(['small', 'recommended', 'large']);
    expect(a.options.map((o) => o.size)).toEqual(['Standard_F2s_v2', 'Standard_D2as_v5', 'Standard_D4as_v5']);
    expect(a.recommended).toMatchObject({ label: 'Recommended: Small', vCpus: 2, ramGiB: 8 });
    expect(a.dataDisk.sizeGb).toBe(0);
    expect(a.notSure).toBe(false);
    expect(a.gpuNote).toBeNull();
    expect(a.reasons[0]).toBe('Website / API and Node.js, for just me: 2 vCPU · 8 GiB is enough.');
    expect(a.reasons.some((r) => /spot fits/.test(r))).toBe(true);
  });

  it('a web API with PostgreSQL for a small team: one rung up (Medium) and a 128 GiB data disk at /data, each said', () => {
    const a = adviseSizing({ purpose: 'staging', workloads: ['web', 'db'], techs: ['node', 'postgres'], users: 'few', data: 'here', tolerance: 'yes' });
    expect(a.recommended).toMatchObject({ label: 'Recommended: Medium', size: 'Standard_D4as_v5', vCpus: 4, ramGiB: 16 });
    expect(a.options[0].label).toBe('Small');
    expect(a.options[2].label).toBe('Large');
    expect(a.dataDisk.sizeGb).toBe(128);
    expect(a.reasons).toContain('A database on this machine wants memory for its cache.');
    expect(a.reasons.some((r) => r.includes('/data'))).toBe(true);
    expect(a.options[0].note).toMatch(/Tight for a database/);
  });

  it('heavy answers stop at the top recommendation rung and still offer a larger option', () => {
    const a = adviseSizing({ purpose: 'prod', workloads: ['web', 'db', 'k8s'], techs: ['java'], users: 'crowd', data: 'here', tolerance: 'no' });
    expect(a.recommended.size).toBe('Standard_D8as_v5');
    expect(a.options[2].size).toBe('Standard_D16as_v5');
    expect(a.reasons.some((r) => /30-second notice/.test(r) && /on-demand knowingly/.test(r))).toBe(true);
  });

  it('"Not sure" everywhere stays on the safe side: one rung up, a 64 GiB data disk, and it says so', () => {
    const a = adviseSizing({ purpose: 'dev', workloads: [], techs: ['unsure'], users: 'unsure', data: 'unsure', tolerance: 'unsure' });
    expect(a.notSure).toBe(true);
    expect(a.recommended.size).toBe('Standard_D4as_v5');
    expect(a.dataDisk.sizeGb).toBe(64);
    expect(a.reasons[0]).toMatch(/No workload was named/);
    expect(a.reasons[a.reasons.length - 1]).toMatch(/safe side/);
  });

  it('unanswered single choices count as "Not sure"', () => {
    expect(adviseSizing({ ...base, users: null, data: null, tolerance: null })).toMatchObject({ notSure: true, dataDisk: { sizeGb: 64 } });
  });

  it('GPU / ML work never gets a GPU size by rule — it is pointed at All sizes', () => {
    const a = adviseSizing({ ...base, purpose: 'ml' });
    expect(a.gpuNote).toMatch(/All sizes \(advanced\)/);
    expect(a.options.every((o) => !/N[CDV]/.test(o.size))).toBe(true);
  });

  it('is pure: the same answers give the same advice, and the answers are not changed', () => {
    const answers: SizingAnswers = { ...base, workloads: ['web', 'jobs'], techs: ['python'] };
    const frozen = JSON.stringify(answers);
    expect(adviseSizing(answers)).toEqual(adviseSizing(answers));
    expect(JSON.stringify(answers)).toBe(frozen);
  });
});
