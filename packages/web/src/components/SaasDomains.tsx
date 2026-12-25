import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Alert, Button, Card, Code, Group, Loader, Modal, Select, Stack, Table, Text, TextInput } from '@mantine/core';
import { DOMAIN_SCREEN_NAMES, NEW_DOMAIN_GENERATION } from '@idlezero/contracts';
import { StatusBadge } from './StatusBadge';
import { ALERT_A11Y } from './alert-a11y';
import { TypedNameConfirm } from './TypedNameConfirm';
import { ApiError, api, type DomainChallengeV1, type MtAccount, type MtDomain } from '../api';

/** The record names a domain registered now gets. */
const EXAMPLE_NAMES = DOMAIN_SCREEN_NAMES[NEW_DOMAIN_GENERATION];

/**
 * Domains — friendly URLs for boxes. A domain binds to one tenant + one cloud account. What is real (UI-F-015 Part A): the
 * list; adding a domain; its ownership proof by a DNS TXT record (a nonce bound to the org, the domain and a time limit),
 * with "Check now" asking the server to look it up; and removing it. Whether the lookup can succeed depends on the
 * installation: the server reports `liveDnsCheck` (a live DNS resolver bound, DOMAINS_LIVE_DNS); without it a domain stays
 * `verifying`, and the screen says so above the list. Still NOT wired, and said in the footer instead of implied:
 * certificate issuance (every TLS status stays `none`) and activator routing (a mapped address stays `pending`).
 */
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; rows: MtDomain[] };
// Every ownership state of the contract. `released` never reaches the list (the server drops the tombstone), but the map is
// keyed by the full union so a new state does not compile until someone gives it a colour.
const OWN: Record<MtDomain['ownership'], string> = { verified: 'green', verifying: 'violet', unverified: 'orange', failed: 'red', released: 'gray' };
// The TLS lifecycle (metadata only). `none` reads "not issued": no certificate exists, and nothing issues one yet.
const TLS: Record<MtDomain['tls']['status'], { color: string; label: string }> = {
  none: { color: 'gray', label: 'not issued' },
  pending: { color: 'violet', label: 'pending' },
  active: { color: 'green', label: 'active' },
  renewing: { color: 'blue', label: 'renewing' },
  failed: { color: 'red', label: 'failed' },
};
// Narrow widths squeeze the table columns: the badge grows in height and wraps its words instead of cutting them off.
const WRAP_BADGE = { root: { height: 'auto', maxWidth: '100%' }, label: { whiteSpace: 'normal', overflow: 'visible', textAlign: 'center' } } as const;
// A record name or value wraps at any character instead of widening the page at narrow widths.
const WRAP_CODE = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } as const;

const NOT_CONNECTED = "Domain checks are not connected in this installation — a domain stays 'verifying' and cannot be verified yet.";
const TOO_MANY = 'Too many checks — try again in a few minutes.';

/** The server's answer in plain words. `op` picks the meaning of a 422, which only the check gives. */
function errorText(e: unknown, op: 'add' | 'record' | 'check' | 'remove'): string {
  if (e instanceof ApiError) {
    if (e.status === 429) return TOO_MANY;
    if (e.status === 409 && e.code === 'domain_taken') return 'Another organisation already owns this domain';
    if (e.status === 422 && op === 'check') return 'No current DNS record — show a new one, add it, then check again'; // the server answers 422 both for an expired record and for none asked yet
    if (e.status === 400 && op === 'add') return 'That is not a domain name that can be used. Enter a name like example.com, without http:// or a path.';
    if (e.status === 403) return 'Only an org admin can change domains.';
    if (e.status === 404) return op === 'add' ? 'That cloud account is not in this organisation.' : 'This domain is no longer in this organisation — reload the page.';
  }
  return e instanceof Error && e.message ? e.message : 'the request failed';
}

/** What a row shows below its data: the DNS record once asked for, and the answer of the last action. */
type RowUi = { record?: DomainChallengeV1; busy?: 'record' | 'check'; note?: { tone: 'info' | 'error'; text: string } };

export function SaasDomains() {
  const [l, setL] = useState<L>({ s: 'loading' });
  // null while the capability read runs, so the "not connected" note never flashes on an installation that has the check.
  const [liveDnsCheck, setLiveDnsCheck] = useState<boolean | null>(null);
  const [adding, setAdding] = useState(false);
  const [rowUi, setRowUi] = useState<Record<string, RowUi>>({});
  const [removing, setRemoving] = useState<MtDomain | null>(null);

  useEffect(() => {
    let alive = true;
    api.mt.domains().then(
      (rows) => { if (alive) setL({ s: 'ok', rows }); },
      (e: unknown) => { if (alive) setL({ s: 'error', m: e instanceof Error ? e.message : 'failed to load domains' }); },
    );
    // A missing field or a failed call reads as "not connected" (DomainCapabilitiesV1): the note is the handling.
    Promise.resolve().then(() => api.mt.domains.capabilities()).then(
      (c) => { if (alive) setLiveDnsCheck(c?.liveDnsCheck === true); },
      () => { if (alive) setLiveDnsCheck(false); },
    );
    return () => { alive = false; };
  }, []);

  const patchRow = (id: string, p: RowUi | ((r: RowUi) => RowUi)) =>
    setRowUi((all) => ({ ...all, [id]: typeof p === 'function' ? p(all[id] ?? {}) : { ...(all[id] ?? {}), ...p } }));
  const putDomain = (d: MtDomain) =>
    setL((cur) => (cur.s !== 'ok' ? cur : { s: 'ok', rows: cur.rows.some((r) => r.id === d.id) ? cur.rows.map((r) => (r.id === d.id ? d : r)) : [...cur.rows, d] }));

  const showRecord = (id: string) => {
    patchRow(id, { busy: 'record', note: undefined });
    api.mt.domains.challenge(id).then(
      (record) => patchRow(id, { record, busy: undefined }),
      (e: unknown) => patchRow(id, { busy: undefined, note: { tone: 'error', text: errorText(e, 'record') } }),
    );
  };
  const checkNow = (id: string) => {
    patchRow(id, { busy: 'check', note: undefined });
    api.mt.domains.verify(id).then(
      (d) => {
        putDomain(d);
        // verified → the badge says it and the record is no longer needed; still verifying → not found yet (HTTP 200)
        patchRow(id, d.ownership === 'verifying'
          ? { busy: undefined, note: { tone: 'info', text: 'Not found yet — DNS changes can take a while to appear' } }
          : { busy: undefined, record: undefined, note: undefined });
      },
      (e: unknown) => patchRow(id, { busy: undefined, note: { tone: 'error', text: errorText(e, 'check') } }),
    );
  };

  if (l.s === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading domains" /></Group>;
  if (l.s === 'error') return <Alert color="red" title="Couldn’t load domains">{l.m}</Alert>;

  return (
    <Stack>
      {liveDnsCheck === false ? <Alert {...ALERT_A11Y} color="yellow" variant="light">{NOT_CONNECTED}</Alert> : null}
      {adding ? (
        <AddDomainForm
          onCancel={() => setAdding(false)}
          onAdded={(d) => { putDomain(d); setAdding(false); if (d.ownership === 'verifying') showRecord(d.id); }}
        />
      ) : (
        <Group justify="flex-end"><Button size="xs" onClick={() => setAdding(true)}>＋ Add domain</Button></Group>
      )}
      {l.rows.length === 0 ? (
        <Text c="dimmed" ta="center" p="xl">No domains yet.</Text>
      ) : (
        <Card withBorder p={0}>
          <Table>
            <Table.Thead>
              <Table.Tr><Table.Th>Domain</Table.Th><Table.Th>Ownership</Table.Th><Table.Th>TLS</Table.Th><Table.Th>Binding</Table.Th></Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {l.rows.map((d) => {
                const ui = rowUi[d.id] ?? {};
                return [
                  <Table.Tr key={d.id} style={{ borderBottom: 'none' }}>
                    <Table.Td style={{ overflowWrap: 'anywhere' }}>{d.domain}</Table.Td>
                    <Table.Td><StatusBadge color={OWN[d.ownership]} styles={WRAP_BADGE}>{d.ownership}</StatusBadge></Table.Td>
                    <Table.Td><StatusBadge color={TLS[d.tls.status].color} styles={WRAP_BADGE}>{TLS[d.tls.status].label}</StatusBadge></Table.Td>
                    <Table.Td style={{ overflowWrap: 'anywhere' }}>{d.binding ?? <Text size="xs" c="dimmed">—</Text>}</Table.Td>
                  </Table.Tr>,
                  // The row's actions and answers sit on their own full-width line, so they wrap at narrow widths instead of
                  // squeezing the four data columns.
                  <Table.Tr key={`${d.id}-actions`}>
                    <Table.Td colSpan={4} pt={0}>
                      <Stack gap="xs">
                        <Group gap="xs" wrap="wrap">
                          {d.ownership === 'verifying' ? (
                            <>
                              <Button size="xs" variant="light" loading={ui.busy === 'record'} disabled={!!ui.busy} onClick={() => showRecord(d.id)}
                                aria-label={`Show DNS record for ${d.domain}`}>Show DNS record</Button>
                              <Button size="xs" variant="light" loading={ui.busy === 'check'} disabled={!!ui.busy} onClick={() => checkNow(d.id)}
                                aria-label={`Check now for ${d.domain}`}>Check now</Button>
                            </>
                          ) : null}
                          <Button size="xs" variant="subtle" color="red" disabled={!!ui.busy} onClick={() => setRemoving(d)}
                            aria-label={`Remove ${d.domain}`}>Remove</Button>
                        </Group>
                        {ui.note ? (
                          <Text size="xs" c={ui.note.tone === 'error' ? 'red' : 'dimmed'} role={ui.note.tone === 'error' ? 'alert' : 'status'}>{ui.note.text}</Text>
                        ) : null}
                        {ui.record ? <DnsRecord domain={d.domain} record={ui.record} /> : null}
                      </Stack>
                    </Table.Td>
                  </Table.Tr>,
                ];
              })}
            </Table.Tbody>
          </Table>
        </Card>
      )}
      {/* An illustration of the record's shape, shown only while there is no domain of this org's own to show a real one. It
          wraps at narrow widths instead of scrolling. */}
      {l.rows.length === 0 ? (
        <Stack gap={4}>
          <Text size="xs" fw={600}>Example</Text>
          <Code block style={WRAP_CODE}>{`TXT  ${EXAMPLE_NAMES.verify}.<domain>  "${EXAMPLE_NAMES.value}… (expires 24h)"`}</Code>
        </Stack>
      ) : null}
      <Text size="xs" c="dimmed">
        Ownership is proven by a DNS TXT record · certificate issuance and routing are not wired yet, so a mapped address stays
        “pending” · one tenant + one cloud account per domain.
      </Text>
      <Modal opened={!!removing} onClose={() => setRemoving(null)} title="Remove domain" centered>
        {removing ? (
          <RemoveDomain
            domain={removing}
            onClose={() => setRemoving(null)}
            onRemoved={(id) => {
              setRemoving(null);
              setL((cur) => (cur.s !== 'ok' ? cur : { s: 'ok', rows: cur.rows.filter((r) => r.id !== id) }));
              setRowUi((all) => { const rest = { ...all }; delete rest[id]; return rest; });
            }}
          />
        ) : null}
      </Modal>
    </Stack>
  );
}

/** The add form: the domain (normalized: trimmed, lower-cased — the server validates it) and the account it binds to. */
function AddDomainForm({ onAdded, onCancel }: { onAdded: (d: MtDomain) => void; onCancel: () => void }) {
  const [accounts, setAccounts] = useState<MtAccount[] | null>(null);
  const [accountsErr, setAccountsErr] = useState<string | null>(null);
  const [domain, setDomain] = useState('');
  const [accountId, setAccountId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const domainRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    domainRef.current?.focus(); // the form opened from the button: keyboard focus moves into it
    let alive = true;
    Promise.resolve().then(() => api.mt.accounts()).then(
      (rows) => {
        if (!alive) return;
        setAccounts(rows);
        if (rows.length === 1) setAccountId(rows[0].id); // the one account is the only right answer
      },
      (e: unknown) => { if (alive) setAccountsErr(e instanceof Error ? e.message : 'failed to load cloud accounts'); },
    );
    return () => { alive = false; };
  }, []);

  const normalized = domain.trim().toLowerCase();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!normalized || !accountId || busy) return;
    setBusy(true); setErr(null);
    api.mt.domains.register({ domain: normalized, accountId }).then(
      (d) => onAdded(d),
      (ex: unknown) => { setErr(errorText(ex, 'add')); setBusy(false); },
    );
  };

  return (
    <Card withBorder component="form" onSubmit={submit} aria-label="Add domain">
      <Stack gap="sm">
        <TextInput
          ref={domainRef}
          label="Domain"
          maw={420}
          description="A name you own, like example.com — without http:// or a path."
          placeholder="example.com"
          type="text"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={domain}
          onChange={(e) => setDomain(e.currentTarget.value)}
          onBlur={() => setDomain(normalized)}
          required
        />
        <Select
          label="Cloud account"
          description="The domain serves the machines of this account."
          placeholder={accounts === null && !accountsErr ? 'Loading accounts…' : 'Choose an account'}
          data={(accounts ?? []).map((a) => ({ value: a.id, label: a.name }))}
          value={accountId}
          onChange={setAccountId}
          allowDeselect={false}
          disabled={!accounts || accounts.length === 0}
          required
        />
        {accountsErr ? <Text size="xs" c="red" role="alert">Couldn’t load your cloud accounts: {accountsErr}</Text> : null}
        {accounts && accounts.length === 0 ? <Text size="xs" c="dimmed">Connect a cloud account first — a domain is bound to one.</Text> : null}
        {err ? <Alert {...ALERT_A11Y} color="red" variant="light" title="Couldn’t add the domain">{err}</Alert> : null}
        <Group justify="flex-end" gap="xs">
          <Button size="xs" variant="subtle" onClick={onCancel} disabled={busy}>Cancel</Button>
          <Button size="xs" type="submit" loading={busy} disabled={!normalized || !accountId}>Add domain</Button>
        </Group>
      </Stack>
    </Card>
  );
}

/** This org's own TXT record for one domain, as the server sent it (the value comes once per request). */
function DnsRecord({ domain, record }: { domain: string; record: DomainChallengeV1 }) {
  const [copyNote, setCopyNote] = useState<string | null>(null);
  const copy = (what: string, text: string) => {
    // The clipboard can refuse (no permission, an insecure origin); the text stays on screen to copy by hand.
    Promise.resolve().then(() => navigator.clipboard.writeText(text)).then(
      () => setCopyNote(`${what} copied.`),
      () => setCopyNote(`Couldn’t copy the ${what.toLowerCase()} — select it and copy it by hand.`),
    );
  };
  return (
    <Card withBorder p="sm" aria-label={`Your DNS record for ${domain}`}>
      <Stack gap={6}>
        <Text size="sm" fw={600}>Your DNS record for {domain}</Text>
        <Text size="xs" c="dimmed">Add this TXT record at your DNS provider, then press Check now.</Text>
        <Text size="xs" fw={600}>Name</Text>
        <Group gap="xs" wrap="nowrap" align="flex-start">
          <Code block style={{ ...WRAP_CODE, flex: 1, minWidth: 0 }}>{record.recordName}</Code>
          <Button size="xs" variant="default" onClick={() => copy('Name', record.recordName)} aria-label="Copy record name">Copy</Button>
        </Group>
        <Text size="xs" fw={600}>Value</Text>
        <Group gap="xs" wrap="nowrap" align="flex-start">
          <Code block style={{ ...WRAP_CODE, flex: 1, minWidth: 0 }}>{record.recordValue}</Code>
          <Button size="xs" variant="default" onClick={() => copy('Value', record.recordValue)} aria-label="Copy record value">Copy</Button>
        </Group>
        <Text size="xs" c="dimmed">Valid until {new Date(record.expiresAt).toLocaleString()}; asking again replaces it.</Text>
        {copyNote ? <Text size="xs" role="status">{copyNote}</Text> : null}
      </Stack>
    </Card>
  );
}

function RemoveDomain({ domain, onClose, onRemoved }: { domain: MtDomain; onClose: () => void; onRemoved: (id: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Stack gap="xs">
      <TypedNameConfirm
        name={domain.domain} title="Remove this domain — this cannot be undone" actionLabel="Remove domain" busy={busy}
        consequences={[
          'This organisation gives up the domain. Adding it again later needs a new ownership proof.',
          'The wake addresses of your machines under this domain are released too.',
          'Nothing changes at your DNS provider — delete the TXT record there yourself if you no longer need it.',
        ]}
        onConfirm={() => {
          setBusy(true); setErr(null);
          api.mt.domains.remove(domain.id).then(
            () => onRemoved(domain.id),
            (e: unknown) => { setErr(errorText(e, 'remove')); setBusy(false); },
          );
        }}
      />
      {err ? <Alert {...ALERT_A11Y} color="red" variant="light" title="Couldn’t remove the domain">{err}</Alert> : null}
      <Group><Button size="xs" variant="subtle" onClick={onClose}>Cancel</Button></Group>
    </Stack>
  );
}
