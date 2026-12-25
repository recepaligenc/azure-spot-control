import type { BoxEnvironmentV1 } from '@idlezero/contracts';

/**
 * SIZING ADVICE for the create wizard (UI-P1-003 wave 6, step 3 "Our recommendation") — PURE and RULE-BASED.
 *
 * It turns the wizard's answers (purpose, what runs, how many people, where the data lives, interruption tolerance) into
 * THREE size options — one smaller, the recommendation, one larger — plus the reasons and a data-disk suggestion. It knows
 * nothing about prices, regions or what a subscription may deploy: the screen prices each option from the size-price API
 * ("—" when unknown) and checks it against the region's live catalog. The advice can be wrong (BUILD-PLAN risk), so it
 * always says WHY, always shows the alternatives, and "choose a size directly" stays one click away.
 *
 * Every size named here is a spot-capable general-purpose Azure size (Dasv5 = 4 GiB per vCPU; Fsv2 = 2 GiB per vCPU).
 * GPU sizes are never recommended automatically: for GPU / ML work the advice says to pick one in "All sizes".
 */

export type WorkloadKey = 'web' | 'db' | 'compose' | 'k8s' | 'jobs' | 'ide';
export type TechKey = 'node' | 'dotnet' | 'java' | 'python' | 'postgres' | 'mysql' | 'redis' | 'mongodb' | 'unsure';
export type UsersKey = 'me' | 'few' | 'many' | 'crowd' | 'unsure';
export type DataKey = 'here' | 'external' | 'unsure';
export type ToleranceKey = 'yes' | 'no' | 'unsure';

export const WORKLOAD_LABEL: Record<WorkloadKey, string> = {
  web: 'Website / API', db: 'Database', compose: 'Docker Compose', k8s: 'Kubernetes', jobs: 'Background jobs', ide: 'Remote development (IDE)',
};
export const TECH_LABEL: Record<TechKey, string> = {
  node: 'Node.js', dotnet: '.NET', java: 'Java', python: 'Python', postgres: 'PostgreSQL', mysql: 'MySQL', redis: 'Redis', mongodb: 'MongoDB',
  unsure: 'Not sure',
};
export const USERS_LABEL: Record<UsersKey, string> = { me: 'Just me', few: '2–10 people', many: '10–100 people', crowd: '100+ people', unsure: 'Not sure' };
export const DATA_LABEL: Record<DataKey, string> = { here: 'Yes, the database is here', external: 'No, an external service', unsure: 'Not sure' };
export const TOLERANCE_LABEL: Record<ToleranceKey, string> = { yes: 'Yes, it restarts on its own', no: 'No', unsure: 'Not sure' };

/** The wizard's answers. An unanswered single choice (`null`) is treated as "Not sure" — the safe side. */
export interface SizingAnswers {
  purpose: BoxEnvironmentV1;
  workloads: readonly WorkloadKey[];
  techs: readonly TechKey[];
  users: UsersKey | null;
  data: DataKey | null;
  tolerance: ToleranceKey | null;
}

export interface SizingOption {
  key: 'small' | 'recommended' | 'large';
  /** "Small", "Recommended: Medium", "Large" … */
  label: string;
  size: string;
  vCpus: number;
  ramGiB: number;
  /** One line under the option: why it is (not) the fit. */
  note: string;
}

export interface SizingAdvice {
  options: [SizingOption, SizingOption, SizingOption];
  recommended: SizingOption;
  /** The "Why <option>?" list, most important first. */
  reasons: string[];
  /** The data-disk suggestion (0 = none) and why. Applies whichever option is picked: data is not about compute size. */
  dataDisk: { sizeGb: number; reason: string };
  /** At least one answer was "Not sure" or left open — the advice stayed on the safe side. */
  notSure: boolean;
  /** Set for GPU / ML work: GPU sizes are never recommended automatically. */
  gpuNote: string | null;
}

/** The size ladder, smallest first. The recommendation sits on rungs 1..3 so a smaller and a larger rung always exist. */
const LADDER: readonly { size: string; vCpus: number; ramGiB: number; tier: string }[] = [
  { size: 'Standard_F2s_v2', vCpus: 2, ramGiB: 4, tier: 'Extra small' },
  { size: 'Standard_D2as_v5', vCpus: 2, ramGiB: 8, tier: 'Small' },
  { size: 'Standard_D4as_v5', vCpus: 4, ramGiB: 16, tier: 'Medium' },
  { size: 'Standard_D8as_v5', vCpus: 8, ramGiB: 32, tier: 'Large' },
  { size: 'Standard_D16as_v5', vCpus: 16, ramGiB: 64, tier: 'Extra large' },
];

const DB_TECHS: readonly TechKey[] = ['postgres', 'mysql', 'mongodb'];

const spec = (r: { vCpus: number; ramGiB: number }) => `${r.vCpus} vCPU · ${r.ramGiB} GiB`;
const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

export function adviseSizing(a: SizingAnswers): SizingAdvice {
  const users: UsersKey = a.users ?? 'unsure';
  const data: DataKey = a.data ?? 'unsure';
  const tolerance: ToleranceKey = a.tolerance ?? 'unsure';
  const techs = a.techs.filter((t) => t !== 'unsure');
  const notSure = users === 'unsure' || data === 'unsure' || tolerance === 'unsure' || a.techs.includes('unsure') || a.workloads.length === 0;
  const hasDb = a.workloads.includes('db') || techs.some((t) => DB_TECHS.includes(t));
  const appWorkloads = a.workloads.filter((w) => w === 'web' || w === 'jobs' || w === 'compose' || w === 'ide');

  // ── the score: each rule is one rung up, and each one that fires is said ──
  let score = 0;
  const why: string[] = [];
  if (hasDb) {
    score += 1;
    why.push('A database on this machine wants memory for its cache.');
  }
  if (a.workloads.includes('k8s')) {
    score += 1;
    why.push('Kubernetes needs room for its own system pods besides your workloads.');
  }
  if (appWorkloads.length >= 3) {
    score += 1;
    why.push(`${appWorkloads.length} kinds of work run side by side.`);
  }
  if (users === 'many') { score += 1; why.push('10–100 people use it at the same time.'); }
  else if (users === 'crowd') { score += 2; why.push('100+ people use it at the same time.'); }
  else if (users === 'unsure') { score += 1; why.push('You were not sure how many people use it, so we sized one step up.'); }
  if (a.purpose === 'ci') { score += 1; why.push('Builds and tests use every core while they run.'); }
  if (a.purpose === 'ml') { score += 2; why.push('Model training is compute- and memory-heavy.'); }

  const rung = 1 + Math.min(Math.max(score, 0), 2); // 1..3
  const mk = (key: SizingOption['key'], i: number, note: string): SizingOption => ({
    key, label: key === 'recommended' ? `Recommended: ${LADDER[i].tier}` : LADDER[i].tier, size: LADDER[i].size, vCpus: LADDER[i].vCpus, ramGiB: LADDER[i].ramGiB, note,
  });
  const small = mk('small', rung - 1, hasDb ? 'Tight for a database — may slow down as people use it.' : 'Tight for this use — may slow down under load.');
  const recommended = mk('recommended', rung, 'The fit for your answers.');
  const large = mk('large', rung + 1, 'More than your answers need — you would pay for capacity that sits idle.');

  // ── the data disk: data that lives here goes on its own persistent disk at /data ──
  let dataDisk: SizingAdvice['dataDisk'];
  if (data === 'here' || hasDb) dataDisk = { sizeGb: 128, reason: 'Data stays on this machine, so we added a separate 128 GiB data disk at /data — it survives sleep, eviction and restarts.' };
  else if (data === 'unsure') dataDisk = { sizeGb: 64, reason: 'You were not sure where the data lives, so we added a 64 GiB data disk at /data to keep it safe — remove it on the "Your data" step if you do not need it.' };
  else dataDisk = { sizeGb: 0, reason: 'Your data lives in an external service, so no data disk is added.' };

  const runs = [...a.workloads.map((w) => WORKLOAD_LABEL[w]), ...techs.map((t) => TECH_LABEL[t])];
  const head = runs.length
    ? `${list(runs)}${users !== 'unsure' ? `, for ${USERS_LABEL[users].toLowerCase()}` : ''}: ${spec(recommended)} is enough.`
    : `No workload was named, so we start from a general-purpose ${spec(recommended)}.`;
  const reasons = [head, ...why, dataDisk.reason];
  if (tolerance === 'yes') reasons.push('Your app restarts on its own, so spot fits: an interruption only pauses it.');
  else if (tolerance === 'no') reasons.push('Your app does not cope with interruptions: spot can stop the machine with a 30-second notice. If that is not acceptable, choose on-demand knowingly on the Purpose step.');
  else reasons.push('Not sure about interruptions: spot can stop the machine with a 30-second notice — the data disk keeps your data through it.');
  if (notSure) reasons.push('Some answers were "Not sure", so the advice stays on the safe side.');

  return {
    options: [small, recommended, large],
    recommended,
    reasons,
    dataDisk,
    notSure,
    gpuNote: a.purpose === 'ml' ? 'GPU sizes are not part of this recommendation — open "All sizes (advanced)" and filter for GPU.' : null,
  };
}
