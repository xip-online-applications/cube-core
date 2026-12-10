import crypto from 'crypto';
import { DefaultEventEmitter } from '@cubejs-backend/event-emitter';
import { testLogger } from '@cubejs-backend/shared';
import { ResultArrayWrapper, ResultWrapper } from '@cubejs-backend/native';

import { ApiGateway } from '../../src';
import type { SQLServer } from '../../src/sql-server';
import { compilerApi, AdapterApiMock, DataSourceStorageMock } from '../mocks';

class TestApiGateway extends ApiGateway {
  // The SQL server needs the native binary, which subscribe() doesn't touch.
  protected createSQLServerInstance(): SQLServer {
    return {} as unknown as SQLServer;
  }

  public subscriptionResultHash(result: { message: any, opts: any }): string {
    return super.subscriptionResultHash(result);
  }
}

const regularResult = (rows: unknown[]) => new ResultArrayWrapper([new ResultWrapper(rows)]);

describe('ApiGateway.subscribe result dedupe', () => {
  let gw: TestApiGateway;
  let state: any;
  let res: jest.Mock;

  const subscriptionState = async () => state;
  const subscribe = async (s: any) => {
    state = s;
  };

  const tick = () => gw.subscribe({
    query: {},
    context: {},
    res,
    subscribe,
    subscriptionState,
    queryType: 'regularQuery' as any,
    apiType: 'ws' as any,
  });

  const stubLoad = (message: any, opts?: any) => {
    jest.spyOn(gw, 'load').mockImplementation(async ({ res: loadRes }: any) => {
      await loadRes(message, opts);
    });
  };

  beforeEach(() => {
    state = undefined;
    res = jest.fn();
    gw = new TestApiGateway('secret', compilerApi, async () => new AdapterApiMock(), testLogger, new DefaultEventEmitter(), {
      standalone: true,
      dataSourceStorage: new DataSourceStorageMock(),
      basePath: '/cubejs-api',
      refreshScheduler: {},
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('sends the first result and stores only its hash', async () => {
    stubLoad(new ResultWrapper([{ a: 1 }]));
    await tick();

    expect(res).toHaveBeenCalledTimes(1);
    expect(Object.keys(state)).toEqual(['resultHash']);
    expect(state.resultHash).toMatch(/^[0-9a-f]{40}$/);
  });

  test('hash equals sha1 of the previous comparison string', () => {
    const r = { message: new ResultWrapper([{ a: 1 }]), opts: undefined };

    expect(gw.subscriptionResultHash(r))
      .toEqual(crypto.createHash('sha1').update(JSON.stringify(r)).digest('hex'));
  });

  test('does not resend an unchanged result', async () => {
    stubLoad(regularResult([{ a: 1 }]));
    await tick();
    stubLoad(regularResult([{ a: 1 }]));
    await tick();

    expect(res).toHaveBeenCalledTimes(1);
  });

  test('resends when rows change', async () => {
    stubLoad(regularResult([{ a: 1 }]));
    await tick();
    const firstHash = state.resultHash;
    stubLoad(regularResult([{ a: 2 }]));
    await tick();

    expect(res).toHaveBeenCalledTimes(2);
    expect(state.resultHash).not.toEqual(firstHash);
  });

  test('resends when only opts.status changes', async () => {
    stubLoad(new ResultWrapper([{ a: 1 }]), { status: 200 });
    await tick();
    stubLoad(new ResultWrapper([{ a: 1 }]), { status: 202 });
    await tick();

    expect(res).toHaveBeenCalledTimes(2);
  });

  test('always sends errors and does not store a hash for them', async () => {
    stubLoad({ error: 'boom' }, { status: 400 });
    await tick();
    await tick();

    expect(res).toHaveBeenCalledTimes(2);
    expect(state.resultHash).toBeUndefined();
  });

  test('a load that started earlier and finishes last does not overwrite a newer result', async () => {
    // Client re-sends are not held back by a load in flight, so two loads of one subscription can
    // overlap. The one that started first read the data from before the change; it ends last.
    stubLoad(regularResult([{ a: 1 }]));
    await tick();
    res.mockClear();

    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    jest.spyOn(gw, 'load')
      .mockImplementationOnce(async ({ res: loadRes }: any) => {
        const message = regularResult([{ a: 1 }]);
        await staleGate;
        await loadRes(message);
      })
      .mockImplementationOnce(async ({ res: loadRes }: any) => {
        await loadRes(regularResult([{ a: 2 }]));
      });

    const stale = tick();
    await tick();
    releaseStale();
    await stale;

    const sentRows = res.mock.calls.map(([message]) => JSON.parse(JSON.stringify(message)));
    // The client must end on the newer rows, and the stored hash must match what it was sent last
    expect(sentRows[sentRows.length - 1]).toEqual(JSON.parse(JSON.stringify(regularResult([{ a: 2 }]))));
    expect(state.resultHash).toEqual(gw.subscriptionResultHash({ message: regularResult([{ a: 2 }]), opts: undefined }));
  });

  test('sends the first good result after an error, even if it equals the pre-error result', async () => {
    stubLoad(new ResultWrapper([{ a: 1 }]));
    await tick();
    stubLoad({ error: 'boom' }, { status: 400 });
    await tick();
    stubLoad(new ResultWrapper([{ a: 1 }]));
    await tick();

    expect(res).toHaveBeenCalledTimes(3);
  });
});
