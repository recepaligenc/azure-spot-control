import {
  GateDError,
  installAgentIntoLiveVm,
  issueLiveAttestedCredential,
  issueLiveMtlsCert,
} from './gated-live';

describe('GATE-D stubs (§6 — live VM mutation / live attested credential is owner-run, never in this workspace)', () => {
  it('installAgentIntoLiveVm THROWS (never silently no-ops a live install)', () => {
    expect(() => installAgentIntoLiveVm()).toThrow(GateDError);
  });
  it('issueLiveAttestedCredential THROWS', () => {
    expect(() => issueLiveAttestedCredential()).toThrow(GateDError);
  });
  it('issueLiveMtlsCert THROWS', () => {
    expect(() => issueLiveMtlsCert()).toThrow(GateDError);
  });
  it('the error names the action + says owner-run (diagnosable, no silent failure)', () => {
    try {
      installAgentIntoLiveVm();
    } catch (e) {
      expect((e as Error).message).toMatch(/GATE-D/);
      expect((e as Error).message).toMatch(/owner-run/);
    }
  });
});
