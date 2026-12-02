import { emitLog, getPodName } from '@cubejs-backend/shared';
import { Tracer } from '@cubejs-backend/tracer';

interface LocalSubscriptionStoreOptions {
  heartBeatInterval?: number;
}

export type LocalSubscriptionStoreSubscription = {
  message: any,
  state: any,
  timestamp: Date,
  cubes: string[],
  // Upstream stores a subscription inactive until its first load stores a result. This fork's
  // SubscriptionServer tracks in-flight loads instead and always stores subscriptions active.
  isActive: boolean,
};

export class LocalSubscriptionStoreConnection {
  public readonly subscriptions: Map<string, LocalSubscriptionStoreSubscription> = new Map();

  public authContext?: any;

  protected authorizing: boolean = false;

  protected closed: boolean = false;

  public isAuthorizing(): boolean {
    return this.authorizing;
  }

  public async trackAuth<T>(fn: () => Promise<T>): Promise<T> {
    this.authorizing = true;

    try {
      return await fn();
    } finally {
      this.authorizing = false;
    }
  }

  public isClosed(): boolean {
    return this.closed;
  }

  public close(): void {
    this.closed = true;
  }
}

const haveCommonElement = (arr1: string[], arr2: string[]): boolean => arr1.some(element => arr2.includes(element));

// TODO: Check whether this is the correct way to get cube names
const getCubeNames = (query) => {
  if (!query) {
    return [];
  }

  const allColumns = [
    ...(query.measures || []).map(m => m.split('.')[0]),
    ...(query.dimensions || []).map(d => d.split('.')[0]),
  ];

  return Array.from(new Set(allColumns));
};

const getNumberOfSubscriptionsPerTenant = (connections: Map<string, LocalSubscriptionStoreConnection>): Record<string, number> => {
  const result: Record<string, number> = {};

  for (const [, connection] of connections) {
    const tenantId = connection.authContext?.securityContext?.tenantId;
    if (tenantId) {
      result[tenantId] = (result[tenantId] || 0) + connection.subscriptions.size;
    }
  }

  return result;
};

export class LocalSubscriptionStore {
  protected readonly connections: Map<string, LocalSubscriptionStoreConnection> = new Map();

  protected readonly heartBeatInterval: number;

  private unsubscribeUnknownCount = 0;

  private refreshCount = 0;

  private renewCount = 0;

  private readonly summaryTimer: NodeJS.Timeout;

  public constructor(options: LocalSubscriptionStoreOptions = {}) {
    Tracer.init();
    this.heartBeatInterval = options.heartBeatInterval || 60;

    this.summaryTimer = setInterval(() => {
      this.logConnections();
    }, 60 * 1000);
    this.summaryTimer.unref();
  }

  /**
   * Stops the periodic subscription summary. Optional: the timer is unref'd, so it never keeps
   * the process alive; this is for owners (and tests) that discard the store.
   */
  public close() {
    clearInterval(this.summaryTimer);
  }

  /**
   * Records that subscriptions were renewed (called by the SubscriptionServer).
   */
  public recordRenew(count: number, tenant?: string, cubes?: string[]) {
    this.renewCount++;
    emitLog('debug', 'cube.ws.renew', { tenant, count, cubes });
  }

  public connect(connectionId: string): LocalSubscriptionStoreConnection {
    const existing = this.getConnection(connectionId);
    if (existing) {
      return existing;
    }

    const connection = new LocalSubscriptionStoreConnection();
    this.connections.set(connectionId, connection);

    return connection;
  }

  public async getSubscription(connectionId: string, subscriptionId: string): Promise<LocalSubscriptionStoreSubscription | undefined> {
    // only get subscription, do not create connection if it doesn't exist
    const connection = this.getConnection(connectionId);
    if (!connection) {
      return undefined;
    }

    return connection.subscriptions.get(subscriptionId);
  }

  public subscribe(
    connectionId: string,
    subscriptionId: string,
    subscription: { message: any, state: any, isActive?: boolean }
  ): void {
    // A subscribe that finishes after the disconnect must not bring the connection back
    const connection = this.getConnection(connectionId);
    if (!connection) {
      return;
    }

    connection.subscriptions.set(subscriptionId, {
      isActive: true,
      ...subscription,
      cubes: getCubeNames(subscription.message?.params?.query),
      timestamp: new Date()
    });
  }

  /**
   * Stores the result of a load, unless the subscription is gone: an unsubscribe while the load was running wins over it
   */
  public updateSubscription(connectionId: string, subscriptionId: string, state: any): void {
    const subscription = this.getConnection(connectionId)?.subscriptions.get(subscriptionId);
    if (!subscription) {
      return;
    }

    subscription.state = state;
    subscription.isActive = true;
    subscription.timestamp = new Date();
  }

  public unsubscribe(connectionId: string, subscriptionId: string): void {
    const connection = this.getConnection(connectionId);
    if (!connection) {
      return;
    }

    if (!connection.subscriptions.has(subscriptionId)) {
      this.unsubscribeUnknownCount++;
      emitLog('debug', 'cube.ws.unsubscribe_unknown', {
        connectionId,
        idType: typeof subscriptionId,
        activeCount: connection.subscriptions.size,
      });

      try {
        Tracer.init().get().increment('ws.unsubscribe_unknown', 1, { pod: getPodName() });
      } catch {
        // metrics must never break unsubscribe
      }
      return;
    }

    connection.subscriptions.delete(subscriptionId);
  }

  public getAllSubscriptions() {
    const now = Date.now();
    const staleThreshold = this.heartBeatInterval * 4 * 1000;
    const result: Array<{ connectionId: string } & LocalSubscriptionStoreSubscription> = [];

    for (const [connectionId, connection] of this.connections) {
      for (const [subscriptionId, subscription] of connection.subscriptions) {
        // Also drops an inactive subscription whose first load never stored a result
        if (now - subscription.timestamp.getTime() > staleThreshold) {
          connection.subscriptions.delete(subscriptionId);
        } else if (subscription.isActive) {
          result.push({ connectionId, ...subscription });
        }
      }
    }

    return result;
  }

  public getTenantSubscriptions(tenantId: string) {
    const now = Date.now();
    const staleThreshold = this.heartBeatInterval * 4 * 1000;
    const result: Array<{ connectionId: string } & LocalSubscriptionStoreSubscription> = [];

    for (const [connectionId, connection] of this.connections) {
      for (const [subscriptionId, subscription] of connection.subscriptions) {
        if (now - subscription.timestamp.getTime() > staleThreshold) {
          connection.subscriptions.delete(subscriptionId);
        }
      }

      if (connection.authContext?.securityContext?.tenantId === tenantId) {
        for (const [, subscription] of connection.subscriptions) {
          result.push({ connectionId, ...subscription });
        }
      }
    }

    return result;
  }

  public getSubscriptionsByCubeName(tenantId: string, cubes: Array<string>) {
    const subs = this.getTenantSubscriptions(tenantId).filter(subscription => haveCommonElement(cubes, subscription.cubes));
    if (subs.length > 0) {
      this.refreshCount++;
      emitLog('debug', 'cube.ws.refresh', { tenant: tenantId, count: subs.length, cubes });
    }
    return subs;
  }

  public async disconnect(connectionId: string) {
    const connection = this.getConnection(connectionId);
    if (!connection) {
      return;
    }

    connection.close();
    this.connections.delete(connectionId);
  }

  public async getAuthContext(connectionId: string) {
    return this.getConnection(connectionId)?.authContext;
  }

  public async setAuthContext(connectionId: string, authContext) {
    const connection = this.getConnection(connectionId);
    if (!connection) {
      return;
    }

    connection.authContext = authContext;
  }

  protected getConnection(connectionId: string): LocalSubscriptionStoreConnection | undefined {
    return this.connections.get(connectionId);
  }

  public clear() {
    for (const connection of this.connections.values()) {
      connection.close();
    }

    this.connections.clear();
  }

  /**
   * The 60 s interval callback. Never throws: an exception here would be uncaught.
   */
  private logConnections() {
    try {
      this.logConnectionsUnsafe();
    } catch {
      // metrics and logging must never crash the process
    } finally {
      this.unsubscribeUnknownCount = 0;
      this.refreshCount = 0;
      this.renewCount = 0;
    }
  }

  private logConnectionsUnsafe() {
    const subsPerTenant = getNumberOfSubscriptionsPerTenant(this.connections);
    const tenants = Object.keys(subsPerTenant);

    tenants.forEach(tenantIdentifier => {
      Tracer.init().get().gauge('subscriptions', subsPerTenant[tenantIdentifier], {
        pod: getPodName(),
        tenant: tenantIdentifier,
      });
    });

    const total = tenants.reduce((sum, t) => sum + subsPerTenant[t], 0);
    if (this.unsubscribeUnknownCount || this.refreshCount || this.renewCount || total > 0) {
      emitLog('info', 'cube.ws.summary', {
        subscriptionsByTenant: subsPerTenant,
        unsubscribeUnknown: this.unsubscribeUnknownCount,
        refreshes: this.refreshCount,
        renews: this.renewCount,
      });
    }
  }
}
