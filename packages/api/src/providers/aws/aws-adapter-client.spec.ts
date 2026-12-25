import { BadRequestException, ForbiddenException, HttpException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { AWS_ADAPTER_CREDENTIAL_HEADER } from '../../../../contracts/src/aws-adapter';
import { AwsAdapterClient, adapterCapabilities, toNestException } from './aws-adapter-client';

const CREDENTIAL = 'sekret-credential-'.padEnd(40, 'x');
const answer = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;
const clientWith = (fetchImpl: jest.Mock, env: NodeJS.ProcessEnv = {}) => {
  const client = new AwsAdapterClient();
  client.env = { AWS_ADAPTER_SERVICE_CREDENTIAL: CREDENTIAL, AWS_ADAPTER_URL: 'http://aws-adapter:8080', ...env };
  client.fetchImpl = fetchImpl as unknown as typeof fetch;
  return client;
};
const failure = async (run: () => Promise<unknown>): Promise<HttpException> => {
  const e = await run().then(() => undefined, (err: unknown) => err);
  expect(e).toBeInstanceOf(HttpException);
  // The credential must never leave through any exception the caller can see.
  expect(JSON.stringify((e as HttpException).getResponse())).not.toContain(CREDENTIAL);
  expect((e as HttpException).message).not.toContain(CREDENTIAL);
  return e as HttpException;
};

describe('adapterCapabilities', () => {
  it.each([
    [undefined, []], ['', []], [' ', []], ['read', ['read']], ['read,cost', ['read', 'cost']], [' read , cost ', ['read', 'cost']],
    ['bogus', []], ['read,bogus', []], ['READ', []],
  ])('parses %j as %j (an unknown word empties the whole set)', (raw, expected) => {
    expect([...adapterCapabilities(raw)].sort()).toEqual([...expected].sort());
  });
  it('answers uses() from the environment on each call', () => {
    const client = new AwsAdapterClient();
    client.env = { AWS_ADAPTER_CAPABILITIES: 'read' };
    expect(client.uses('read')).toBe(true);
    expect(client.uses('cost')).toBe(false);
    client.env = {};
    expect(client.uses('read')).toBe(false);
  });
});

describe('AwsAdapterClient.post', () => {
  it('sends the credential header and the JSON body to the configured URL plus path, and refuses redirects', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(answer(200, { ok: true }));
    const result = await clientWith(fetchImpl).post('/v1/read/inventory', { binding: { a: 1 }, checkTrust: false });
    expect(result).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://aws-adapter:8080/v1/read/inventory');
    expect(init.method).toBe('POST');
    expect(init.headers[AWS_ADAPTER_CREDENTIAL_HEADER]).toBe(CREDENTIAL);
    expect(init.headers['content-type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({ binding: { a: 1 }, checkTrust: false });
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('uses the compose default address when AWS_ADAPTER_URL is unset', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(answer(200, {}));
    await clientWith(fetchImpl, { AWS_ADAPTER_URL: undefined }).post('/v1/read/vm', {});
    expect(fetchImpl.mock.calls[0][0]).toBe('http://aws-adapter:8080/v1/read/vm');
  });

  it.each([undefined, '', 'short-credential'])('answers 503 aws-adapter-unavailable without any request for credential %j', async credential => {
    const fetchImpl = jest.fn();
    const e = await failure(() => clientWith(fetchImpl, { AWS_ADAPTER_SERVICE_CREDENTIAL: credential }).post('/v1/read/vm', {}));
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect(e.getResponse()).toMatchObject({ code: 'aws-adapter-unavailable' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['http://u:p@x', 'http://aws-adapter:8080/extra', 'ftp://aws-adapter', 'aws-adapter:8080', 'http://aws-adapter:8080?x=1', 'http://[::1]:8080'])(
    'answers 503 aws-adapter-unavailable without any request for the address %j', async url => {
      const fetchImpl = jest.fn();
      const e = await failure(() => clientWith(fetchImpl, { AWS_ADAPTER_URL: url }).post('/v1/read/vm', {}));
      expect(e).toBeInstanceOf(ServiceUnavailableException);
      expect(e.getResponse()).toMatchObject({ code: 'aws-adapter-unavailable' });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

  it('answers 503 aws-adapter-unavailable when the request itself fails, without echoing the transport error', async () => {
    const fetchImpl = jest.fn().mockRejectedValue(new Error(`connect ECONNREFUSED ${CREDENTIAL}`));
    const e = await failure(() => clientWith(fetchImpl).post('/v1/read/vm', {}));
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect(e.getResponse()).toMatchObject({ code: 'aws-adapter-unavailable' });
  });

  it.each([['non-JSON', undefined], ['null', null], ['a string', 'text'], ['a number', 7]])('answers 503 aws-adapter-unavailable for a 200 whose body is %s', async (_label, body) => {
    const res = { ok: true, status: 200, json: async () => { if (body === undefined) throw new SyntaxError('Unexpected token'); return body; } } as unknown as Response;
    const e = await failure(() => clientWith(jest.fn().mockResolvedValue(res)).post('/v1/read/vm', {}));
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect(e.getResponse()).toMatchObject({ code: 'aws-adapter-unavailable' });
  });

  it('re-raises an adapter refusal through toNestException', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(answer(403, { code: 'identity-binding-invalid', message: 'AWS connection identity does not match its configured trust' }));
    const e = await failure(() => clientWith(fetchImpl).post('/v1/read/inventory', {}));
    expect(e).toBeInstanceOf(ForbiddenException);
    expect(e.getResponse()).toMatchObject({ code: 'identity-binding-invalid' });
  });

  it('answers 503 aws-adapter-unavailable for a refusal with an unreadable body', async () => {
    const res = { ok: false, status: 502, json: async () => { throw new SyntaxError('bad'); } } as unknown as Response;
    const e = await failure(() => clientWith(jest.fn().mockResolvedValue(res)).post('/v1/read/vm', {}));
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect(e.getResponse()).toMatchObject({ code: 'aws-adapter-unavailable' });
  });
});

describe('toNestException', () => {
  it.each([
    ['identity-binding-invalid', 403], ['vendor-identity-mismatch', 403], ['external-id-not-enforced', 403], ['customer-identity-mismatch', 403], ['permission-denied', 403],
  ])('maps %s with HTTP %i to ForbiddenException carrying that code', (code, status) => {
    const e = toNestException(status, { code, message: 'adapter text' });
    expect(e).toBeInstanceOf(ForbiddenException);
    expect(e.getResponse()).toEqual({ code, message: 'adapter text' });
  });

  it('maps provider-unavailable to 503 with that code', () => {
    const e = toNestException(503, { code: 'provider-unavailable', message: 'AWS could not return fresh VM details' });
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect(e.getResponse()).toEqual({ code: 'provider-unavailable', message: 'AWS could not return fresh VM details' });
  });

  it('maps vm-not-found to NotFoundException', () => {
    expect(toNestException(404, { code: 'vm-not-found', message: 'x' })).toBeInstanceOf(NotFoundException);
  });

  it('never trusts the status alone: HTTP 404 without a known code is 503 aws-adapter-unavailable', () => {
    for (const body of [{ message: 'x' }, { code: 'bogus', message: 'x' }]) {
      const e = toNestException(404, body);
      expect(e).toBeInstanceOf(ServiceUnavailableException);
      expect(e.getResponse()).toMatchObject({ code: 'aws-adapter-unavailable' });
    }
  });

  it('maps a known code with HTTP 404 to NotFoundException', () => {
    expect(toNestException(404, { code: 'provider-unavailable', message: 'x' })).toBeInstanceOf(NotFoundException);
  });

  it('maps vm-out-of-scope to BadRequestException', () => {
    expect(toNestException(400, { code: 'vm-out-of-scope', message: 'x' })).toBeInstanceOf(BadRequestException);
  });

  it('maps vendor-unconfigured to 503 vendor-unconfigured', () => {
    const e = toNestException(503, { code: 'vendor-unconfigured', message: 'x' });
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect(e.getResponse()).toMatchObject({ code: 'vendor-unconfigured' });
  });

  it.each(['unauthenticated', 'adapter-unconfigured', 'adapter-error', 'bad-request'])('maps the deployment fault %s to 503 aws-adapter-unavailable', code => {
    for (const status of [400, 401, 403, 500, 503]) {
      const e = toNestException(status, { code, message: 'adapter text' });
      expect(e).toBeInstanceOf(ServiceUnavailableException);
      expect(e.getResponse()).toMatchObject({ code: 'aws-adapter-unavailable' });
      expect(JSON.stringify(e.getResponse())).not.toContain('adapter text');
    }
  });

  it.each([[{ code: 'surprise', message: 'x' }], [{ code: 5 }], [{}], [null], ['text'], [undefined]])('maps an unknown or missing code in %j to 503 aws-adapter-unavailable', body => {
    const e = toNestException(500, body);
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect(e.getResponse()).toMatchObject({ code: 'aws-adapter-unavailable' });
  });

  it('does not echo a message longer than 200 characters', () => {
    const long = 'z'.repeat(201);
    const e = toNestException(403, { code: 'identity-binding-invalid', message: long });
    expect(JSON.stringify(e.getResponse())).not.toContain(long);
    expect(e.getResponse()).toMatchObject({ code: 'identity-binding-invalid', message: 'AWS adapter refused the request' });
  });

  it('echoes a message of exactly 200 characters', () => {
    const edge = 'z'.repeat(200);
    expect(toNestException(403, { code: 'identity-binding-invalid', message: edge }).getResponse()).toMatchObject({ message: edge });
  });
});

describe('AwsAdapterClient.namesTables', () => {
  it('asks /v1/names with the credential and returns the list', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(answer(200, { namesTables: [1, 2] }));
    await expect(clientWith(fetchImpl).namesTables()).resolves.toEqual([1, 2]);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://aws-adapter:8080/v1/names');
    expect(init.headers[AWS_ADAPTER_CREDENTIAL_HEADER]).toBe(CREDENTIAL);
    expect(init.redirect).toBe('error');
  });
  it('an adapter without the route is null, which is not a failure', async () => {
    await expect(clientWith(jest.fn().mockResolvedValue(answer(404, undefined))).namesTables()).resolves.toBeNull();
  });
  it.each([
    ['a refusal', answer(503, { error: { code: 'adapter-unconfigured' }, namesTables: [1, 2] })], ['a wrong credential', answer(401, {})],
    ['a list of text', answer(200, { namesTables: ['2'] })], ['no list', answer(200, { namesTables: 2 })], ['no field', answer(200, {})], ['an empty body', answer(200, null)],
  ])('%s throws', async (_name, res) => {
    expect((await failure(() => clientWith(jest.fn().mockResolvedValue(res)).namesTables())).getStatus()).toBe(503);
  });
  it('no connection throws', async () => {
    expect((await failure(() => clientWith(jest.fn().mockRejectedValue(new Error('ECONNREFUSED'))).namesTables())).getStatus()).toBe(503);
  });
});
