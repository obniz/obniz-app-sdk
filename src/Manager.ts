import { logger } from './logger';
import { obnizCloudClientInstance, AppEvent } from './ObnizCloudClient';
import { Adaptor } from './adaptor/Adaptor';
import express from 'express';
import { AppStartOption } from './App';
import { SdkOption } from 'obniz-cloud-sdk';
import { wait } from './utils/common';
import {
  ObnizAppIdNotFoundError,
  ObnizAppMasterSlaveCommunicationError,
  ObnizAppTimeoutError,
} from './Errors';
import { MemoryWorkerStore } from './worker_store/MemoryWorkerStore';
import {
  WORKER_HEARTBEAT_TIMEOUT_MS,
  WorkerInstance,
  WorkerStoreBase,
} from './worker_store/WorkerStoreBase';
import { RedisAdaptor } from './adaptor/RedisAdaptor';
import { RedisWorkerStore } from './worker_store/RedisWorkerStore';
import {
  InstallStoreBase,
  ManagedInstall,
} from './install_store/InstallStoreBase';
import { RedisInstallStore } from './install_store/RedisInstallStore';
import { MemoryInstallStore } from './install_store/MemoryInstallStore';
import { deepEqual } from 'fast-equals';
import { DeviceInfo } from './types/device';
import { FetcherFunction } from './types/fetcher';

interface AppStartOptionInternal extends AppStartOption {
  express: express.Express;
  webhookUrl: string;
  port: number;
}

interface KeyRequestExecute {
  requestId: string;
  returnedInstanceCount: number;
  waitingInstanceCount: number;
  results: { [key: string]: string };
  reject: (reason?: any) => void;
  resolve: (
    value: { [key: string]: string } | PromiseLike<{ [key: string]: string }>
  ) => void;
}

export interface ManagerOptions {
  appToken: string;
  instanceName: string;
  adaptor: Adaptor;
  obnizSdkOption: SdkOption;
  customObnizFetcher?: FetcherFunction;
}

export class Manager {
  public adaptor: Adaptor;

  private readonly _appToken: string;
  private readonly _obnizSdkOption: SdkOption;
  private _startOptions?: AppStartOptionInternal;
  private _instanceName: string;
  private _syncing = false;
  private _syncTimeout?: any;
  private _healthCheckTimeout?: any;
  private _workerStore: WorkerStoreBase;
  private _installStore: InstallStoreBase;
  private _express?: ReturnType<ReturnType<typeof express>['listen']>;
  private customFetcher?: FetcherFunction;

  /** Workers that were running at the previous health check. */
  private _liveWorkerNames: Set<string> = new Set();
  /**
   * Set once no worker is running, until the retained installs have been handed
   * out again. The workers are not notified in the meantime.
   */
  private _outage?: 'noWorker' | 'waiting' | 'recovering';

  // Note: moved to _installStore
  // private _allInstalls: { [key: string]: ManagedInstall } = {};

  // Note: moved to _workerStore
  // private _allWorkerInstances: { [key: string]: WorkerInstance } = {};

  private _keyRequestExecutes: { [key: string]: KeyRequestExecute } = {};

  private _currentAppEventsSequenceNo = 0;

  constructor({
    appToken,
    adaptor,
    instanceName,
    obnizSdkOption,
    customObnizFetcher: customFetcher,
  }: ManagerOptions) {
    this._appToken = appToken;
    this._obnizSdkOption = obnizSdkOption;
    this._instanceName = instanceName;
    this.adaptor = adaptor;
    this.customFetcher = customFetcher;

    /**
     * Workerのうちいずれかから状況報告をもらった
     * これが初回連絡の場合、onInstanceAttached()が呼ばれる
     */
    this.adaptor.onReported = async (
      reportInstanceName: string,
      installIds: string[]
    ) => {
      if (!(this._workerStore instanceof MemoryWorkerStore)) return;
      const exist =
        await this._workerStore.getWorkerInstance(reportInstanceName);
      if (exist) {
        this._workerStore.updateWorkerInstance(reportInstanceName, {
          installIds,
          updatedMillisecond: Date.now(),
        });
      } else {
        this._workerStore.addWorkerInstance(reportInstanceName, {
          installIds,
          updatedMillisecond: Date.now(),
        });
        this.onInstanceAttached(reportInstanceName);
      }
      await this.onInstanceReported(reportInstanceName);
    };

    this.adaptor.onKeyRequestResponse = async (
      requestId: string,
      fromInstanceName: string,
      results: { [key: string]: string }
    ) => {
      if (this._keyRequestExecutes[requestId]) {
        this._keyRequestExecutes[requestId].results = {
          ...this._keyRequestExecutes[requestId].results,
          ...results,
        };
        this._keyRequestExecutes[requestId].returnedInstanceCount++;
        if (
          this._keyRequestExecutes[requestId].returnedInstanceCount ===
          this._keyRequestExecutes[requestId].waitingInstanceCount
        ) {
          this._keyRequestExecutes[requestId].resolve(
            this._keyRequestExecutes[requestId].results
          );
          delete this._keyRequestExecutes[requestId];
        }
      }
    };

    if (this.adaptor instanceof RedisAdaptor) {
      this._workerStore = new RedisWorkerStore(this.adaptor);
      this._installStore = new RedisInstallStore(this.adaptor);
    } else {
      const workerStore = new MemoryWorkerStore();
      this._workerStore = workerStore;
      this._installStore = new MemoryInstallStore(workerStore);
    }
  }

  public start(option?: AppStartOption): void {
    this._startWeb(option);
    this._startSyncing();
    this._startHealthCheck();
    setTimeout(async () => {
      await this._writeSelfHeartbeat();
    }, 0);
  }

  public async startWait(option?: AppStartOption): Promise<void> {
    this._startWeb(option);
    this._startSyncing();
    this._startHealthCheck();
    await this._writeSelfHeartbeat();
  }

  private _startWeb(option?: AppStartOption): void {
    option = option || {};
    if (option.express === false) {
      // nothing
      return;
    }
    this._startOptions = {
      express: option.express || express(),
      webhookUrl: option.webhookUrl || '/webhook',
      port: option.port || 3333,
    };
    this._startOptions.express.get(this._startOptions.webhookUrl, this.webhook);
    this._startOptions.express.post(
      this._startOptions.webhookUrl,
      this.webhook
    );

    if (!option.express) {
      this._express = this._startOptions.express.listen(
        this._startOptions.port,
        () => {
          logger.debug(
            `App listening on http://localhost:${
              (this._startOptions || {}).port
            } `
          );
        }
      );
    }
  }

  webhook = this._webhook.bind(this);

  private async _webhook(req: express.Request, res: express.Response) {
    // TODO : check Instance and start
    try {
      await this._syncInstalls(true);
    } catch (e) {
      logger.error(e);
      res.status(500).json({});
      return;
    }
    res.json({});
  }

  /**
   * instanceId がidのWorkerが新たに参加した
   * @param id
   */
  private onInstanceAttached(instanceName: string): void {
    // const worker: WorkerInstance = this._allWorkerInstances[instanceName];
    // TODO: Overloadのinstanceがあれば引っ越しさせる
    logger.info(`new worker recognized ${instanceName}`);
  }

  /**
   * instanceId がidのWorkerが喪失した
   * @param id
   */
  private async onInstanceMissed(instanceName: string) {
    logger.info(`worker lost ${instanceName}`);
    // Every autoRelocate would fail without a live destination; the retained
    // assignments are retried by the next health check once a worker returns.
    if (!(await this._hasLiveWorker())) {
      logger.warn(`relocation of ${instanceName} deferred: no live worker`);
      return;
    }

    await this._relocateInstalls(instanceName);

    // synchronize
    this.synchronize()
      .then()
      .catch((e) => {
        logger.error(e);
      });
  }

  /**
   * Move the installs of a lost worker to the live ones.
   */
  private async _relocateInstalls(instanceName: string) {
    const inactiveBefore = Date.now() - WORKER_HEARTBEAT_TIMEOUT_MS;
    const diedWorker = await this._workerStore.getWorkerInstance(instanceName);
    if (!diedWorker) throw new Error('Failed get diedWorker status');

    // Replacing missed instance workers.
    const missedInstalls = await this._installStore.getByWorker(
      diedWorker.name
    );
    for await (const install of Object.keys(missedInstalls)) {
      try {
        await this._installStore.autoRelocate(install, false);
      } catch (e) {
        if (e instanceof Error) {
          switch (e.message) {
            case 'NO_NEED_TO_RELOCATE':
              logger.info(
                `${install} relocation skipped: current worker is available.`
              );
              break;
            default:
              logger.error(`Failed autoRelocate: ${e.message} (${e.name})`);
              break;
          }
        } else {
          logger.error(e);
        }
      }
    }

    await this._installStore.finalizeWorkerRelocation(
      instanceName,
      inactiveBefore
    );
  }

  /**
   * instanceId がidのWorkerから新しい情報が届いた（定期的に届く）
   * @param id
   */
  private async onInstanceReported(instanceName: string) {
    const worker = await this._workerStore.getWorkerInstance(instanceName);
    if (worker) {
      for (const existId of worker.installIds) {
        const managedInstall = await this._installStore.get(existId);
        if (managedInstall) {
          managedInstall.updatedMillisecond = Date.now();
        } else {
          // ghost
          logger.debug(`Ignore ghost instance=${instanceName} id=${existId}`);
        }
      }
    }
  }

  private _startSyncing(timeout?: number) {
    // every minutes
    if (!this._syncTimeout) {
      this._syncTimeout = setTimeout(async () => {
        this._syncTimeout = undefined;
        let success = false;
        try {
          success = await this._syncInstalls();
        } catch (e) {
          logger.error(e);
        } finally {
          this._startSyncing(success ? 60 * 1000 : 3 * 1000);
        }
      }, timeout || 0);
    }
  }

  private _startHealthCheck() {
    this._healthCheckTimeout = setInterval(async () => {
      try {
        await this._writeSelfHeartbeat();
        await this._healthCheck();
      } catch (e) {
        logger.error(e);
      }
    }, 10 * 1000);
  }

  private async _syncInstalls(diffOnly = false) {
    if (this._syncing || !this.adaptor.isReady) {
      return false;
    }
    let success = false;
    try {
      this._syncing = true;

      if (this.customFetcher) {
        await this._checkCustomFetcherInstalls();
      } else {
        if (diffOnly) {
          await this._checkDiffInstalls();
        } else {
          await this._checkAllInstalls();
        }
      }

      // Without a live worker nothing could be assigned, and after an outage the
      // installs are handed out first. The health check notifies the workers then.
      if (!this._outage && (await this._hasLiveWorker())) {
        await this.synchronize();
      }
      success = true;
    } catch (e) {
      console.error(e);
    }
    this._syncing = false;
    return success;
  }

  private async _checkCustomFetcherInstalls() {
    if (!this.customFetcher) return;
    const startedTime = Date.now();
    logger.debug('CustomFetcher Sync Start');

    const adds: DeviceInfo[] = [];
    const deletes: DeviceInfo[] = [];

    try {
      const devices = await this.customFetcher();
      const currentAllInstalls = await this._installStore.getAll();

      for (const device of devices) {
        const install = currentAllInstalls[device.id];
        if (!install) {
          adds.push(device);
        }
      }

      for (const cid in currentAllInstalls) {
        const install = currentAllInstalls[cid];
        if (!devices.find((device) => device.id === install.install.id)) {
          deletes.push(install.install);
        }
      }

      if (adds.length + deletes.length > 0) {
        const allNum =
          Object.keys(currentAllInstalls).length + adds.length - deletes.length;
        logger.debug(`all \t| added \t| deleted`);
        logger.debug(`${allNum} \t| ${adds.length} \t| ${deletes.length}`);
      }

      for await (const delDevice of deletes) {
        await this._deleteDevice(delDevice.id);
      }

      for await (const addDevice of adds) {
        await this._addDevice(addDevice.id, addDevice);
      }
    } catch (e) {
      logger.error(
        `CustomFetcher Sync failed duration=${Date.now() - startedTime}msec`
      );
      console.error(e);
      return;
    }

    logger.debug(
      `CustomFetcher Sync Finished duration=${Date.now() - startedTime}msec`
    );
  }

  private async _checkAllInstalls() {
    const startedTime = Date.now();
    logger.debug('API Sync Start');
    const installsApi: DeviceInfo[] = [];
    try {
      // set current id before getting data
      this._currentAppEventsSequenceNo =
        await obnizCloudClientInstance.getCurrentEventNo(
          this._appToken,
          this._obnizSdkOption
        );

      installsApi.push(
        ...(await obnizCloudClientInstance.getListFromObnizCloud(
          this._appToken,
          this._obnizSdkOption
        ))
      );
    } catch (e) {
      logger.error(`API Sync failed duration=${Date.now() - startedTime}msec`);
      console.error(e);
      return;
    }

    logger.debug(
      `API Sync Finished Count=${installsApi.length} duration=${
        Date.now() - startedTime
      }msec`
    );

    /**
     * Compare with currents
     */
    const mustAdds: DeviceInfo[] = [];
    const updated: DeviceInfo[] = [];
    const deleted: ManagedInstall[] = [];
    const ids = installsApi.map((d) => d.id);
    const devices = await this._installStore.getMany(ids);
    for (const device of installsApi) {
      const install = devices[device.id];
      if (!install) {
        mustAdds.push(device);
      } else {
        // deviceLiveInfoだけは別にする（offline毎に更新するわけには行かないので）
        const copyDevice = { ...device, deviceLiveInfo: {} };
        const copyInstall = { ...install.install, deviceLiveInfo: {} };

        if (!deepEqual(copyDevice, copyInstall)) updated.push(device);
      }
    }
    const installs = await this._installStore.getAll();
    for (const id in installs) {
      let found = false;
      for (const install of installsApi) {
        if (id === install.id) {
          found = true;
          break;
        }
      }
      if (!found) {
        deleted.push(installs[id]);
      }
    }

    if (mustAdds.length + updated.length + deleted.length > 0) {
      const allNum =
        Object.keys(installs).length + mustAdds.length - deleted.length;
      logger.debug(`all \t| added \t| updated \t| deleted`);
      logger.debug(
        `${allNum} \t| ${mustAdds.length} \t| ${updated.length} \t| ${deleted.length}`
      );
    }

    for await (const updDevice of updated) {
      await this._updateDevice(updDevice.id, updDevice);
    }

    for await (const delInstall of deleted) {
      await this._deleteDevice(delInstall.install.id);
    }

    for await (const addDevice of mustAdds) {
      await this._addDevice(addDevice.id, addDevice);
    }
  }

  private async _checkDiffInstalls() {
    const startedTime = Date.now();
    logger.debug('API Diff Sync Start');
    const events: AppEvent[] = [];
    try {
      const { maxId, appEvents } =
        await obnizCloudClientInstance.getDiffListFromObnizCloud(
          this._appToken,
          this._obnizSdkOption,
          this._currentAppEventsSequenceNo
        );
      events.push(...appEvents);
      this._currentAppEventsSequenceNo = maxId;
    } catch (e) {
      logger.error(`API Sync failed duration=${Date.now() - startedTime}msec`);
      console.error(e);
      return;
    }

    logger.debug(
      `API Diff Sync Finished DiffCount=${events.length} duration=${
        Date.now() - startedTime
      }msec`
    );

    if (events.length > 0) {
      const addNum = events.filter((e) => e.type === 'install.create').length;
      const updateNum = events.filter(
        (e) => e.type === 'install.update'
      ).length;
      const deleteNum = events.filter(
        (e) => e.type === 'install.delete'
      ).length;
      const allNum =
        Object.keys(await this._installStore.getAll()).length +
        addNum -
        deleteNum;
      logger.debug(`all \t| added \t| updated \t| deleted`);
      logger.debug(`${allNum} \t| ${addNum} \t| ${updateNum} \t| ${deleteNum}`);
    }

    const list: { [id: string]: AppEvent } = {};

    // overwrite newer if device duplicate
    for (const one of events) {
      if (one.payload.device) {
        list[one.payload.device.id] = one;
      }
    }

    for await (const key of Object.keys(list)) {
      const one = list[key];
      if (one.type === 'install.update' && one.payload.device) {
        await this._updateDevice(
          one.payload.device.id,
          one.payload.device as DeviceInfo
        );
      } else if (one.type === 'install.delete' && one.payload.device) {
        await this._deleteDevice(one.payload.device.id);
      } else if (one.type === 'install.create' && one.payload.device) {
        await this._addDevice(
          one.payload.device.id,
          one.payload.device as DeviceInfo
        );
      }
    }
  }

  private async _addDevice(obnizId: string, deviceInfo: DeviceInfo) {
    try {
      const createdInstall = await this._installStore.autoCreate(
        obnizId,
        deviceInfo
      );
      return createdInstall;
    } catch (e) {
      if (e instanceof Error) {
        switch (e.message) {
          case 'ALREADY_INSTALLED':
            logger.info(`${obnizId} already created.`);
            break;
          default:
            logger.error(`Failed autoCreate: ${e.message} (${e.name})`);
            break;
        }
      } else {
        logger.error(e);
      }
    }
  }

  private async _updateDevice(obnizId: string, deviceInfo: DeviceInfo) {
    const install = await this._installStore.get(obnizId);
    if (!install) {
      return await this._addDevice(obnizId, deviceInfo);
    }
    const updatedInstall = await this._installStore.update(obnizId, {
      install: deviceInfo,
    });
    return updatedInstall;
  }

  private async _deleteDevice(obnizId: string) {
    await this._installStore.remove(obnizId);
  }

  private async synchronize() {
    const installsByInstanceName: { [key: string]: DeviceInfo[] } = {};
    const instances = await this._workerStore.getAllWorkerInstances();
    const instanceKeys = Object.keys(instances);
    if (this.adaptor instanceof RedisAdaptor) {
      logger.debug(`Sent sync request via Redis to all instance.`);
      await this.adaptor.synchronizeRequest({
        syncType: 'redis',
      });
    } else {
      for (const instanceName in instances) {
        installsByInstanceName[instanceName] = [];
      }
      const installs = await this._installStore.getAll();
      for (const id in installs) {
        const managedInstall: ManagedInstall = installs[id];
        const instanceName = managedInstall.instanceName;
        installsByInstanceName[instanceName].push(managedInstall.install);
      }
      for await (const instanceName of instanceKeys) {
        logger.debug(
          `synchronize sent to ${instanceName} idsCount=${installsByInstanceName[instanceName].length}`
        );
        await this.adaptor.synchronizeRequest({
          syncType: 'list',
          installs: installsByInstanceName[instanceName],
        });
      }
    }
  }

  private async _writeSelfHeartbeat() {
    if (!(this.adaptor instanceof RedisAdaptor)) return;
    await this.adaptor.onManagerHeartbeat();
  }

  private async _healthCheck() {
    const workers = Object.values(
      await this._workerStore.getAllWorkerInstances()
    );
    // Handing out many installs can take longer than the interval.
    if (this._outage === 'recovering') return;

    const liveWorkers = workers.filter((w) => this._workerStore.isLive(w));
    const lostWorkers = workers.filter((w) => !this._workerStore.isLive(w));

    if (liveWorkers.length === 0) {
      this._liveWorkerNames.clear();
      if (lostWorkers.length > 0) {
        if (!this._outage) {
          logger.warn(
            'no live worker: installs are retained until one is back'
          );
        }
        this._outage = 'noWorker';
      }
      return;
    }

    if (this._outage) {
      // Workers rarely return together. Wait one interval for the others so that
      // the first one does not receive every install.
      if (this._outage === 'noWorker' && lostWorkers.length > 0) {
        this._outage = 'waiting';
        return;
      }
      await this._recoverFromOutage(lostWorkers);
      return;
    }

    for (const worker of lostWorkers) {
      this._onHealthCheckFailedWorkerInstance(worker);
    }

    // A worker that is back neither has to wait for the next full sync to start
    // its installs nor keeps running those that were relocated meanwhile.
    const isBack = liveWorkers.some((w) => !this._liveWorkerNames.has(w.name));
    if (isBack && lostWorkers.length === 0) await this._notifyWorkers();
    this._liveWorkerNames = new Set(liveWorkers.map((w) => w.name));
  }

  /**
   * Hand out the installs that were retained while no worker was running.
   * If this fails, the next health check still notifies the workers, because it
   * regards all of them as back.
   */
  private async _recoverFromOutage(lostWorkers: WorkerInstance[]) {
    this._outage = 'recovering';
    try {
      if (!(await this._claimRecovery())) return;
      logger.info('workers are back: handing out the retained installs');
      for (const worker of lostWorkers) {
        await this._relocateInstalls(worker.name);
      }
      // Heartbeats expire one after another, so installs were relocated to workers
      // that had stopped as well, and have piled up on the last ones.
      if (this._installStore instanceof RedisInstallStore) {
        await this._installStore.doAllRelocate();
      }
      await this._notifyWorkers();
    } finally {
      this._outage = undefined;
    }
  }

  /**
   * Only one of several managers may hand out the installs, or they would be moved
   * again right after they have started. The others try within one health check
   * interval, so the claim has to outlast that.
   */
  private async _claimRecovery(): Promise<boolean> {
    if (!(this.adaptor instanceof RedisAdaptor)) return true;
    const claimed = await this.adaptor
      .getRedisInstance()
      .set('recovery:manager', this._instanceName, 'EX', 15, 'NX');
    return claimed === 'OK';
  }

  /**
   * Let the workers apply their assignments without waiting for a full sync.
   * If Redis has lost the assignments, they would stop everything they run. The
   * next full sync creates the assignments again and notifies them.
   */
  private async _notifyWorkers() {
    const installs = await this._installStore.getAll();
    if (Object.keys(installs).length > 0) await this.synchronize();
  }

  private async _hasLiveWorker(): Promise<boolean> {
    const liveWorkers = await this._workerStore.getLiveWorkerInstances();
    return Object.keys(liveWorkers).length > 0;
  }

  // private _onHealthCheckFailedInstall(managedInstall: ManagedInstall) {
  //   logger.warn(`health check failed install ${managedInstall.install.id}`)
  // }

  private _onHealthCheckFailedWorkerInstance(workerInstance: WorkerInstance) {
    logger.warn(`health check failed worker ${workerInstance.name}`);
    this.onInstanceMissed(workerInstance.name).catch((e) => {
      logger.error(e);
    });
  }

  public async hasSubClusteredInstances(): Promise<boolean> {
    return (
      Object.keys(await this._workerStore.getAllWorkerInstances()).length > 1
    );
  }

  public async request(
    key: string,
    timeout: number
  ): Promise<{ [key: string]: string }> {
    const waitingInstanceCount = Object.keys(
      await this._workerStore.getLiveWorkerInstances()
    ).length;
    if (waitingInstanceCount === 0) {
      logger.info('There are no running worker instances.');
      return {};
    }
    return new Promise<{ [key: string]: string }>(async (resolve, reject) => {
      try {
        const requestId = `${Date.now()} - ${Math.random()
          .toString(36)
          .slice(-8)}`;
        const execute: KeyRequestExecute = {
          requestId,
          returnedInstanceCount: 0,
          waitingInstanceCount,
          results: {},
          resolve,
          reject,
        };
        this._keyRequestExecutes[requestId] = execute;
        await this.adaptor.keyRequest(key, requestId);
        await wait(timeout);
        if (this._keyRequestExecutes[requestId]) {
          delete this._keyRequestExecutes[requestId];
          reject(new ObnizAppTimeoutError('Request timed out.'));
        } else {
          reject(
            new ObnizAppMasterSlaveCommunicationError(
              'Could not get request data.'
            )
          );
        }
      } catch (e) {
        reject(e);
      }
    });
  }

  public async directRequest(
    obnizId: string,
    key: string,
    timeout: number
  ): Promise<{ [key: string]: string }> {
    const install = await this._installStore.get(obnizId);
    if (!install)
      throw new ObnizAppIdNotFoundError(`${obnizId}'s Worker is not running`);
    return new Promise<{ [key: string]: string }>(async (resolve, reject) => {
      try {
        const requestId = `${Date.now()} - ${Math.random()
          .toString(36)
          .slice(-8)}`;
        const execute: KeyRequestExecute = {
          requestId,
          returnedInstanceCount: 0,
          waitingInstanceCount: 1,
          results: {},
          resolve,
          reject,
        };
        this._keyRequestExecutes[requestId] = execute;
        await this.adaptor.directKeyRequest(
          obnizId,
          install.instanceName,
          key,
          requestId
        );
        await wait(timeout);
        if (this._keyRequestExecutes[requestId]) {
          delete this._keyRequestExecutes[requestId];
          reject(new ObnizAppTimeoutError('Request timed out.'));
        } else {
          reject(
            new ObnizAppMasterSlaveCommunicationError(
              'Could not get request data.'
            )
          );
        }
      } catch (e) {
        reject(e);
      }
    });
  }

  public isFirstMaster(): boolean {
    if (!(this.adaptor instanceof RedisAdaptor)) return true;
    const status = this.adaptor.getManagerStatus();
    if (!status.initialized)
      throw new Error(
        'init process has not been completed. Please delay a little longer before checking or start app using startWait().'
      );
    return status.isFirstManager;
  }

  public async doAllRelocate(): Promise<void> {
    if (!(this._installStore instanceof RedisInstallStore))
      throw new Error(
        'This function is currently only available when using redis.'
      );
    await this._installStore.doAllRelocate();
    await this.synchronize();
  }

  public async onShutdown() {
    if (this._express) this._express.close();
    if (this._syncTimeout) clearTimeout(this._syncTimeout);
    if (this._healthCheckTimeout) clearTimeout(this._healthCheckTimeout);
    await this.adaptor.shutdown();
  }
}
