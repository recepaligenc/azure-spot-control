import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Alert, Button, Card, Collapse, Group, SegmentedControl, Stack, Text } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import type { BoxOperationV1 } from '@idlezero/contracts';
import { api } from '../../api';
import { ALERT_A11Y } from '../alert-a11y';
import { StatusBadge } from '../StatusBadge';
import { WhenAgo } from '../WhenAgo';
import { OpActions, PartsTable, SummaryText } from './BoxOperationView';
import { DEFAULT_OP_VIEW, isOpenOp, isRunningNow, LOCKED_LINE, OP_VIEWS, opPresentation, opsInView, retryLine, type OpView } from './rules';

/** The page's own heading (the shell's h1), made focusable for the moment it takes focus. */
export function focusPageHeading(): void {
  const h = document.querySelector<HTMLElement>('h1');
  if (!h) return;
  if (!h.hasAttribute('tabindex')) h.setAttribute('tabindex', '-1');
  h.focus();
}

/** The server shows at most this many finished results (open ones are never capped) — FINISHED_VIEW_LIMIT. */
export const FINISHED_SHOWN = 50;

/**
 * BOX OPERATIONS (LIFE-1 W6, design §2; REQ-BOXOPS-VIEW, design §9) — top of the Boxes page, org-admin only (the
 * routes are org-admin). Every unfinished delete, and finished results not yet dismissed, shown through a filter:
 * In progress (the default) · Deleted · Not deleted or uncertain · All. Every text of a row comes from `opPresentation`.
 * Polls every 5 s while an attempt is running and every 30 s while anything is unresolved — it follows EVERYTHING
 * loaded, not the visible view, so a delete that finishes while another view is shown moves groups on the next read
 * and a poll never moves focus. Rows do not depend on the box row: a deleted box's result still shows its name and parts.
 */
export function BoxOperationsCard({ onChanged }: { onChanged?: () => void }) {
  const [ops, setOps] = useState<BoxOperationV1[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [view, setView] = useState<OpView>(DEFAULT_OP_VIEW);
  const narrow = useMediaQuery('(max-width: 36em)');
  const captionId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const filterRef = useRef<HTMLDivElement>(null);
  const focusFilterNext = useRef(false); // set by a person's view change: focus lands on the selected view
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // ONE read at a time (review W6-R2-H2): a read asked for while one is out runs right after it, so two reads can
  // never finish out of order. Every person action bumps `gen`; a read that started before it is dropped, and only
  // the read that finished last (current generation) schedules the next poll.
  const gen = useRef(0);
  const inFlight = useRef(false);
  const rerun = useRef(false);
  const [reads, setReads] = useState(0); // bumped after every current read, success or failure: polling goes on (W6-H1)
  // the row a person acted on: focus follows ONLY the read made for that action, and is dropped if that read fails
  // — a later background poll never moves focus (W6-H4, W6-R2-H3)
  const pendingFocus = useRef<{ id: string; gen: number; to: 'row' | 'filter' } | null>(null);
  const focusAfter = useRef<{ id: string; to: 'row' | 'filter' } | null>(null);
  const load = useCallback(async (personAction = false): Promise<void> => {
    if (personAction) gen.current += 1;
    if (inFlight.current) { rerun.current = true; return; }
    inFlight.current = true;
    const g = gen.current;
    try {
      const list = await api.mt.boxOperations.list();
      if (alive.current && g === gen.current) {
        if (pendingFocus.current && pendingFocus.current.gen <= g) { focusAfter.current = { id: pendingFocus.current.id, to: pendingFocus.current.to }; pendingFocus.current = null; }
        setOps(list); setErr(null);
      }
    } catch (e) {
      if (alive.current && g === gen.current) {
        if (pendingFocus.current && pendingFocus.current.gen <= g) pendingFocus.current = null;
        setErr(e instanceof Error ? e.message : 'could not read box operations');
      }
    } finally {
      inFlight.current = false;
      if (rerun.current || g !== gen.current) { rerun.current = false; void load(); } // a newer request is waiting
      else if (alive.current) setReads((n) => n + 1);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const anyRunning = (ops ?? []).some(isRunningNow);
  const anyOpen = (ops ?? []).some(isOpenOp);
  useEffect(() => {
    if (!anyOpen) return undefined;
    const t = setTimeout(() => void load(), anyRunning ? 5_000 : 30_000);
    return () => clearTimeout(t);
  }, [reads, anyOpen, anyRunning, load]);

  // After a person's action the row that held focus may be gone: Dismiss sends focus to the filter (the row leaves
  // every view); another action keeps it on the row's own heading while that row is still shown, else on the filter;
  // when the whole card went with it, to the page heading (design §6) — never to nowhere. Polling never moves focus.
  const focusSelectedView = useCallback((): boolean => {
    const input = filterRef.current?.querySelector<HTMLInputElement>('input[type="radio"]:checked');
    if (!input) return false;
    input.focus();
    return true;
  }, []);
  useEffect(() => {
    const target = focusAfter.current;
    if (!target || !ops) return;
    focusAfter.current = null;
    if (target.to === 'row') {
      // the row survived (its button may be gone — e.g. Resume finished it): focus its own heading (review W6-H4)
      const own = document.querySelector<HTMLElement>(`[data-op-row="${target.id}"] [data-op-heading]`);
      if (own) { own.focus(); return; }
    }
    if (focusSelectedView()) return;
    if (headingRef.current) headingRef.current.focus();
    else focusPageHeading();
  }, [ops, focusSelectedView]);
  useEffect(() => {
    if (!focusFilterNext.current) return;
    focusFilterNext.current = false;
    focusSelectedView();
  }, [view, focusSelectedView]);
  const changed = (id: string, to: 'row' | 'filter' = 'row') => () => {
    pendingFocus.current = { id, gen: gen.current + 1, to };
    void load(true);
    onChanged?.();
  };
  const dismiss = async (op: BoxOperationV1) => {
    try {
      await api.mt.boxOperations.seen(op.id);
      changed(op.id, 'filter')();
    } catch (e) {
      notifications.show({ color: 'red', title: 'Could not dismiss', message: e instanceof Error ? e.message : 'the request failed' });
    }
  };

  if (err && !ops) {
    return (
      <Alert {...ALERT_A11Y} color="orange" variant="light" title="Could not read box operations">
        <Group gap="xs"><Text size="sm">{err}</Text><Button size="xs" variant="default" onClick={() => void load(true)}>Retry</Button></Group>
      </Alert>
    );
  }
  if (!ops || ops.length === 0) return null;
  const rows = opsInView(ops, view);
  const inProgress = ops.filter(isOpenOp).length;
  const finished = ops.length - inProgress;
  const views = OP_VIEWS.map((v) => ({ value: v.value, label: v.value === 'in-progress' ? `${v.label} (${inProgress})` : v.label }));
  const caption = view === 'deleted' || view === 'not-deleted'
    ? 'Recent: updated in the last 7 days, not dismissed — the newest 50 finished results, shared by both views.'
    : view === 'all' ? 'Everything in progress + up to 50 recent finished results.' : null;
  const emptyText = view === 'in-progress' ? 'No deletion in progress'
    : view === 'deleted' ? 'No recent deleted boxes.' : 'No recent results that were not deleted or are unclear.';

  return (
    <Card withBorder>
      <Text component="h2" fw={600} fz="sm" mb="xs" ref={headingRef} tabIndex={-1}>Operations in progress and finished</Text>
      <Stack gap={4} mb="xs">
        <SegmentedControl ref={filterRef} aria-label="Show box operations" aria-describedby={caption ? captionId : undefined}
          size="xs" value={view} data={views} orientation={narrow ? 'vertical' : 'horizontal'} fullWidth={!!narrow} w={narrow ? undefined : 'fit-content'}
          onChange={(v) => { focusFilterNext.current = true; setView(v as OpView); }} />
        {caption ? <Text id={captionId} size="xs" c="dimmed">{caption}</Text> : null}
      </Stack>
      {err ? <Text size="xs" c="red" mb="xs">Could not refresh: {err}</Text> : null}
      {rows.length === 0 ? <Text size="sm">{emptyText}</Text> : null}
      <Stack gap="sm">
        {rows.map((op) => {
          const p = opPresentation(op);
          const retry = retryLine(op);
          const unresolved = p.group === 'in-progress';
          return (
            <Stack key={op.id} gap={4} data-op-row={op.id} style={{ borderTop: '1px solid var(--mantine-color-gray-2)', paddingTop: 8 }}>
              <Group gap="xs" wrap="wrap">
                <Text component="h3" fw={600} size="sm" tabIndex={-1} data-op-heading style={{ overflowWrap: 'anywhere' }}>{p.heading}</Text>
                <StatusBadge color={p.badge.color}>{p.badge.label}</StatusBadge>
                <Text size="xs" c="dimmed"><WhenAgo iso={op.updatedAt} /></Text>
              </Group>
              <Text size="sm" style={{ overflowWrap: 'anywhere' }}><SummaryText text={p.summary} /></Text>
              {p.bookkeepingLine ? <Text size="sm">{p.bookkeepingLine}</Text> : null}
              {retry ? <Text size="xs">{retry}</Text> : null}
              {unresolved ? <Text size="xs" fw={600}>{LOCKED_LINE}</Text> : null}
              <Group gap="xs">
                <OpActions op={op} onChanged={changed(op.id)} />
                {!unresolved ? <Button size="xs" variant="subtle" onClick={() => void dismiss(op)}>Dismiss</Button> : null}
                <Button size="xs" variant="subtle" aria-expanded={!!open[op.id]} onClick={() => setOpen((o) => ({ ...o, [op.id]: !o[op.id] }))}>
                  {open[op.id] ? 'Hide details' : 'Details'}
                </Button>
              </Group>
              <Collapse in={!!open[op.id]}><PartsTable op={op} /></Collapse>
            </Stack>
          );
        })}
      </Stack>
      {view !== 'in-progress' && finished >= FINISHED_SHOWN ? <Text size="xs" c="dimmed" mt="xs">Showing the {FINISHED_SHOWN} newest results.</Text> : null}
    </Card>
  );
}
