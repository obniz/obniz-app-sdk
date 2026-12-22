import { RedisAdaptor } from '../adaptor/RedisAdaptor';
import { WorkerInstance, WorkerStoreBase } from './WorkerStoreBase';

export class RedisWorkerStore extends WorkerStoreBase {
  private _redisAdaptor: RedisAdaptor;

  constructor(adaptor: RedisAdaptor) {
    super();
    this._redisAdaptor = adaptor;
  }

  public async getWorkerInstance(
    instanceName: string
  ): Promise<WorkerInstance | undefined> {
    const redis = this._redisAdaptor.getRedisInstance();
    const heartbeat = await redis.get(`slave:${instanceName}:heartbeat`);
    const installIds = await redis.hkeys(`workers:${instanceName}`);
    if (heartbeat === null && installIds === null) return undefined;
    return {
      name: instanceName,
      installIds: installIds ?? [],
      updatedMillisecond: heartbeat === null ? Number(heartbeat) : 1,
    };
  }

  public async getAllWorkerInstances(): Promise<{
    [instanceName: string]: WorkerInstance;
  }> {
    const redis = this._redisAdaptor.getRedisInstance();
    const workingKeys = await redis.keys('slave:*:heartbeat');
    const assignedKeys = await redis.keys('workers:*');
    const instancePartials: {
      [instanceName: string]: Partial<WorkerInstance>;
    } = {};
    for await (const workingKey of workingKeys) {
      const match = workingKey.match(/slave:(?<name>.+):heartbeat/);
      if (match === null || match.groups?.name === undefined) continue;
      const workerName = match.groups.name;
      if (instancePartials[workerName] === undefined)
        instancePartials[workerName] = {};
      const heartbeat = await redis.get(`slave:${workerName}:heartbeat`);
      if (heartbeat === null) continue;
      instancePartials[workerName].updatedMillisecond = Number(heartbeat);
    }
    for await (const assignKey of assignedKeys) {
      const match = assignKey.match(/workers:(?<name>.+)/);
      if (match === null || match.groups?.name === undefined) continue;
      const workerName = match.groups.name;
      if (instancePartials[workerName] === undefined)
        instancePartials[workerName] = {};
      instancePartials[workerName].installIds = await redis.hkeys(
        `workers:${workerName}`
      );
    }
    const instances: {
      [instanceName: string]: WorkerInstance;
    } = {};
    for (const name in instancePartials) {
      const instancePartial = instancePartials[name];
      instances[name] = {
        name,
        installIds: instancePartial.installIds ?? [],
        updatedMillisecond: instancePartial.updatedMillisecond ?? 0,
      };
    }
    return instances;
  }

  protected isLive(instance: WorkerInstance): boolean {
    // The heartbeat expires by TTL and is reported as 0 once it is gone. Its age
    // is not checked because it was written with the clock of another machine.
    return instance.updatedMillisecond > 0;
  }
}
