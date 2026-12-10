import crypto from 'crypto';
import type { QueryKeyHash, QueueDriverConnectionInterface, QueueId } from '@cubejs-backend/base-driver';
import { QueuePriority } from '@cubejs-backend/base-driver';

import { factoryQueueDriver, QueryQueue, queuePriorityTag } from '../../src/orchestrator/QueryQueue';
import { QueryQueueTest } from './QueryQueue.abstract';

QueryQueueTest('Local', {
  cacheAndQueueDriver: 'memory',
});

describe('queuePriorityTag', () => {
  test('maps each rung to its tag', () => {
    expect(queuePriorityTag(QueuePriority.Interactive)).toBe('interactive');
    expect(queuePriorityTag(QueuePriority.Warmup)).toBe('warmup');
    expect(queuePriorityTag(QueuePriority.Background)).toBe('background');
    expect(queuePriorityTag(QueuePriority.Scheduled)).toBe('scheduled');
  });

  test('maps a priority between rungs to the rung below it', () => {
    expect(queuePriorityTag(10000)).toBe('interactive');
    expect(queuePriorityTag(5)).toBe('warmup');
    expect(queuePriorityTag(-500)).toBe('scheduled');
  });

  test('tags a missing priority as unknown', () => {
    expect(queuePriorityTag(undefined)).toBe('unknown');
    expect(queuePriorityTag('10')).toBe('unknown');
    expect(queuePriorityTag(NaN)).toBe('unknown');
  });
});

describe('QueryQueue result left from an earlier execution', () => {
  // Cube Store keeps an executed query's result for minutes after its waiters got it, and
  // `QUEUE RESULT <path>` hands it to the first caller that asks, whatever its request. The memory
  // driver drops it once consumed, so this replays the stored result the way Cube Store returns it.
  let runs: number;
  let stored: unknown;
  let queue: QueryQueue;

  const withStoredResult = (connection: QueueDriverConnectionInterface): QueueDriverConnectionInterface => new Proxy(connection, {
    get: (target, prop, receiver) => {
      if (prop === 'setResultAndRemoveQuery') {
        return async (hash: QueryKeyHash, executionResult: unknown, queueId: QueueId) => {
          stored = executionResult;
          return target.setResultAndRemoveQuery(hash, executionResult, queueId);
        };
      }

      if (prop === 'getResult') {
        return async () => stored;
      }

      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  beforeEach(() => {
    runs = 0;
    stored = null;

    queue = new QueryQueue(`leftover_${crypto.randomBytes(6).toString('hex')}`, {
      cacheAndQueueDriver: 'memory',
      queryHandlers: {
        query: async () => {
          runs++;
          return `run-${runs}`;
        },
      },
      cancelHandlers: {},
      continueWaitTimeout: 1,
      logger: () => undefined,
      queueDriverFactory: (driverType, driverOptions) => {
        const driver = factoryQueueDriver(driverType, driverOptions);
        const createConnection = driver.createConnection.bind(driver);
        driver.createConnection = async () => withStoredResult(await createConnection());
        return driver;
      },
    });
  });

  const execute = (renewalKey: string, requestUUID: string) => queue.executeInQueue(
    'query',
    ['SELECT 1', []],
    { queryKey: ['SELECT 1', []], query: 'SELECT 1', values: [], renewalKey },
    QueuePriority.Interactive,
    { requestId: `${requestUUID}-span-1` },
  );

  test('a caller with a newer renewal key does not take a result produced under an older one', async () => {
    expect(await execute('refresh-key-1', 'request-a')).toBe('run-1');

    // The data changed: the refresh key moved, and a subscription re-run asks again
    expect(await execute('refresh-key-2', 'request-b')).toBe('run-2');
    expect(runs).toBe(2);
  });

  test('a caller with the same renewal key shares the earlier result without running the query', async () => {
    expect(await execute('refresh-key-1', 'request-a')).toBe('run-1');

    expect(await execute('refresh-key-1', 'request-b')).toBe('run-1');
    expect(runs).toBe(1);
  });

  test('a continue-wait poll of the request that queued it takes the result, even after the key moved', async () => {
    expect(await execute('refresh-key-1', 'request-a')).toBe('run-1');

    expect(await execute('refresh-key-2', 'request-a')).toBe('run-1');
    expect(runs).toBe(1);
  });
});
