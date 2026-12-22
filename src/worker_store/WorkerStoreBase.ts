/**
 * A worker is regarded as lost once its last heartbeat is older than this.
 */
export const WORKER_HEARTBEAT_TIMEOUT_MS = 30 * 1000;

export interface WorkerInstance {
  name: string;
  installIds: string[];
  updatedMillisecond: number;
}

export type WorkerProperties = Pick<
  WorkerInstance,
  'installIds' | 'updatedMillisecond'
>;

export abstract class WorkerStoreBase {
  public abstract getWorkerInstance(
    instanceName: string
  ): Promise<WorkerInstance | undefined>;

  /**
   * Get every known worker, including lost ones that still hold assignments.
   */
  public abstract getAllWorkerInstances(): Promise<{
    [instanceName: string]: WorkerInstance;
  }>;

  /**
   * Get only the workers that are currently running.
   */
  public async getLiveWorkerInstances(): Promise<{
    [instanceName: string]: WorkerInstance;
  }> {
    const instances = await this.getAllWorkerInstances();
    const liveInstances: { [instanceName: string]: WorkerInstance } = {};
    for (const [name, instance] of Object.entries(instances)) {
      if (this.isLive(instance)) liveInstances[name] = instance;
    }
    return liveInstances;
  }

  protected abstract isLive(instance: WorkerInstance): boolean;
}
