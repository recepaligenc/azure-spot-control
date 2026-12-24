import { AzureComputeService } from './azure-compute.service';

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;

function svcWith(retrieve: unknown | Error) {
  const svc = new AzureComputeService();
  const client = {
    virtualMachines: {
      retrieveBootDiagnosticsData: jest.fn(async () => {
        if (retrieve instanceof Error) throw retrieve;
        return retrieve;
      }),
    },
  };
  jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
  return { svc, client };
}

describe('AzureComputeService.getBootDiagnostics', () => {
  it('returns the SAS URLs when present (reason ok)', async () => {
    const { svc } = svcWith({ consoleScreenshotBlobUri: 'https://x.blob.core.windows.net/c.png?sas', serialConsoleLogBlobUri: 'https://x.blob.core.windows.net/s.log?sas' });
    const out = await svc.getBootDiagnostics(account, 'rg', 'vm');
    expect(out).toMatchObject({ reason: 'ok', consoleScreenshotUrl: expect.stringContaining('c.png') });
  });

  it('no URIs → not_enabled (boot diagnostics off)', async () => {
    const { svc } = svcWith({});
    expect((await svc.getBootDiagnostics(account, 'rg', 'vm')).reason).toBe('not_enabled');
  });

  it('a 403 → forbidden; a "boot diagnostics" error → not_enabled; other → unavailable', async () => {
    expect((await svcWith(Object.assign(new Error('x'), { statusCode: 403 })).svc.getBootDiagnostics(account, 'rg', 'vm')).reason).toBe('forbidden');
    expect((await svcWith(new Error('Boot diagnostics is not enabled')).svc.getBootDiagnostics(account, 'rg', 'vm')).reason).toBe('not_enabled');
    expect((await svcWith(new Error('boom')).svc.getBootDiagnostics(account, 'rg', 'vm')).reason).toBe('unavailable');
  });
});

describe('AzureComputeService.fetchSerialLogTail (SSRF-guarded, Range-bounded)', () => {
  const saved = global.fetch;
  afterAll(() => { global.fetch = saved; });

  it('REFUSES a non-Azure-blob host without fetching (SSRF defense-in-depth, codex)', async () => {
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as never;
    const svc = new AzureComputeService();
    expect(await svc.fetchSerialLogTail('https://evil.example.com/x')).toBeNull();
    expect(await svc.fetchSerialLogTail('http://x.blob.core.windows.net/s.log')).toBeNull(); // not https
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('requests only the trailing bytes (Range header) and caps the tail', async () => {
    const fetchSpy = jest.fn(async () => ({ ok: true, status: 206, text: async () => 'last 16k of the log' }));
    global.fetch = fetchSpy as never;
    const svc = new AzureComputeService();
    const out = await svc.fetchSerialLogTail('https://x.blob.core.windows.net/s.log?sas', 16_384);
    expect(out).toBe('last 16k of the log');
    expect(fetchSpy).toHaveBeenCalledWith('https://x.blob.core.windows.net/s.log?sas', expect.objectContaining({ headers: { Range: 'bytes=-16384' } }));
  });

  it('a fetch error degrades to null (best-effort, never fails the read)', async () => {
    global.fetch = jest.fn(() => Promise.reject(new Error('net'))) as never;
    const svc = new AzureComputeService();
    expect(await svc.fetchSerialLogTail('https://x.blob.core.windows.net/s.log?sas')).toBeNull();
  });
});
