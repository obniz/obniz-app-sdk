import { after, afterEach, before, beforeEach, describe, it } from 'mocha';
import { expect } from 'chai';
import IORedis from 'ioredis';
import { Installed_Device } from 'obniz-cloud-sdk/sdk';
import sinon from 'sinon';
import '../App';
import { Manager } from '../Manager';
import { AppEvent, obnizCloudClientInstance } from '../ObnizCloudClient';
import { Adaptor } from '../adaptor/Adaptor';
import { MemoryAdaptor } from '../adaptor/MemoryAdaptor';
import { RedisAdaptor } from '../adaptor/RedisAdaptor';
import { MemoryInstallStore } from '../install_store/MemoryInstallStore';
import { RedisInstallStore } from '../install_store/RedisInstallStore';
import { DeviceInfo } from '../types/device';
import { MemoryWorkerStore } from '../worker_store/MemoryWorkerStore';
import { RedisWorkerStore } from '../worker_store/RedisWorkerStore';

interface ManagerInternals {
  adaptor: Adaptor;
  _workerStore: MemoryWorkerStore | RedisWorkerStore;
  _installStore: MemoryInstallStore | RedisInstallStore;
  onInstanceMissed(instanceName: string): Promise<void>;
  synchronize(): Promise<void>;
  request(key: string, timeout: number): Promise<{ [key: string]: string }>;
  _healthCheck(): Promise<void>;
  _syncInstalls(diffOnly?: boolean): Promise<boolean>;
}

const redisAddress = process.env.REDIS_URL;

const source = 'source';
const destination = 'destination';
const sourceHeartbeat = `slave:${source}:heartbeat`;
const sourceAssignments = `workers:${source}`;
const firstDevice: DeviceInfo = {
  id: '0000-0001',
  hardware: 'esp32w',
  configs: '{}',
};
const secondDevice: DeviceInfo = {
  id: '0000-0002',
  hardware: 'esp32w',
  configs: '{}',
};

function installEvent(
  type: 'install.update' | 'install.delete',
  device: DeviceInfo
): AppEvent {
  return { type, payload: { device } } as unknown as AppEvent;
}

/**
 * Mocha ignores unhandled rejections, but outside of tests one ends the process.
 */
async function collectUnhandledRejections(
  run: () => Promise<void>
): Promise<unknown[]> {
  const reasons: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => reasons.push(reason);
  process.on('unhandledRejection', onUnhandledRejection);
  try {
    await run();
    // The event is emitted only after the pending microtasks have run.
    await new Promise((r) => setImmediate(r));
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
  }
  return reasons;
}

function createManager(adaptor: Adaptor): ManagerInternals {
  adaptor.isReady = true;
  const manager = new Manager({
    appToken: '',
    instanceName: 'manager',
    adaptor,
    obnizSdkOption: {},
  }) as unknown as ManagerInternals;
  sinon.stub(manager, 'synchronize').resolves();
  return manager;
}

describe('manager lost worker cleanup', () => {
  afterEach(() => sinon.restore());

  describe('Redis assignments', () => {
    let redis: IORedis;
    let manager: ManagerInternals;
    let synchronize: sinon.SinonStub;

    async function startWorker(name: string): Promise<void> {
      await redis.set(`slave:${name}:heartbeat`, Date.now(), 'EX', 20);
    }

    async function installCounts(): Promise<{ [name: string]: number }> {
      const counts: { [name: string]: number } = {};
      for (const key of await redis.keys('workers:*')) {
        counts[key.replace('workers:', '')] = await redis.hlen(key);
      }
      return counts;
    }

    function stubInstallList(devices: DeviceInfo[]): void {
      sinon.stub(obnizCloudClientInstance, 'getCurrentEventNo').resolves(1);
      sinon
        .stub(obnizCloudClientInstance, 'getListFromObnizCloud')
        .resolves(devices as Installed_Device[]);
    }

    before(() => {
      // Checked here so that the in-memory tests can run without Redis.
      if (!redisAddress)
        throw new Error('REDIS_URL is required to run Redis manager tests');
      redis = new IORedis(redisAddress);
    });

    after(async () => {
      await redis?.quit();
    });

    beforeEach(async () => {
      await redis.flushdb();
      const adaptor = sinon.createStubInstance(RedisAdaptor);
      adaptor.getRedisInstance.returns(redis);
      manager = createManager(adaptor);
      synchronize = manager.synchronize as sinon.SinonStub;
      await startWorker(destination);
      for (const device of [firstDevice, secondDevice]) {
        await manager._installStore.manualCreate(device.id, {
          instanceName: source,
          install: device,
          updatedMillisecond: Date.now(),
        });
      }
    });

    it('preserves assignments and heartbeat when the worker has recovered', async () => {
      await redis.set(sourceHeartbeat, Date.now(), 'EX', 20);

      await manager.onInstanceMissed(source);

      expect(await redis.hkeys(sourceAssignments)).to.have.members([
        firstDevice.id,
        secondDevice.id,
      ]);
      expect(await redis.exists(sourceHeartbeat)).to.equal(1);
      expect(await redis.hlen(`workers:${destination}`)).to.equal(0);
      sinon.assert.calledOnce(manager.synchronize as sinon.SinonStub);
    });

    it('retains skipped assignments after recovering during relocation', async () => {
      const store = manager._installStore;
      const relocate = store.autoRelocate.bind(store);
      let calls = 0;
      sinon.stub(store, 'autoRelocate').callsFake(async (id, force) => {
        calls++;
        if (calls === 2) await redis.set(sourceHeartbeat, Date.now(), 'EX', 20);
        return relocate(id, force);
      });

      await manager.onInstanceMissed(source);

      const retained = await redis.hkeys(sourceAssignments);
      const moved = await redis.hkeys(`workers:${destination}`);
      expect(retained).to.have.length(1);
      expect(moved).to.have.length(1);
      expect([...retained, ...moved]).to.have.members([
        firstDevice.id,
        secondDevice.id,
      ]);
      expect(await redis.exists(sourceHeartbeat)).to.equal(1);
    });

    it('relocates every assignment when the worker stays offline', async () => {
      await manager.onInstanceMissed(source);

      expect(await redis.exists(sourceAssignments)).to.equal(0);
      expect(await redis.exists(sourceHeartbeat)).to.equal(0);
      expect(await redis.hkeys(`workers:${destination}`)).to.have.members([
        firstDevice.id,
        secondDevice.id,
      ]);
    });

    it('preserves a heartbeat renewed after the final relocation', async () => {
      const store = manager._installStore;
      const relocate = store.autoRelocate.bind(store);
      let calls = 0;
      sinon.stub(store, 'autoRelocate').callsFake(async (id, force) => {
        const result = await relocate(id, force);
        if (++calls === 2)
          await redis.set(sourceHeartbeat, Date.now(), 'EX', 20);
        return result;
      });

      await manager.onInstanceMissed(source);

      expect(await redis.hlen(`workers:${destination}`)).to.equal(2);
      expect(await redis.exists(sourceAssignments)).to.equal(0);
      expect(await redis.exists(sourceHeartbeat)).to.equal(1);
    });

    it('skips relocation and retains assignments when no live worker exists', async () => {
      await redis.del(`slave:${destination}:heartbeat`);
      const relocate = sinon.spy(manager._installStore, 'autoRelocate');

      await manager.onInstanceMissed(source);

      sinon.assert.notCalled(relocate);
      sinon.assert.notCalled(manager.synchronize as sinon.SinonStub);
      expect(await redis.hkeys(sourceAssignments)).to.have.members([
        firstDevice.id,
        secondDevice.id,
      ]);
    });

    it('retains skipped assignments even if the heartbeat disappears before cleanup', async () => {
      const store = manager._installStore;
      const relocate = store.autoRelocate.bind(store);
      let calls = 0;
      sinon.stub(store, 'autoRelocate').callsFake(async (id, force) => {
        if (++calls === 2) {
          await redis.set(sourceHeartbeat, Date.now(), 'EX', 20);
          try {
            return await relocate(id, force);
          } finally {
            await redis.del(sourceHeartbeat);
          }
        }
        return relocate(id, force);
      });

      await manager.onInstanceMissed(source);

      expect(await redis.exists(sourceHeartbeat)).to.equal(0);
      expect(await redis.hlen(sourceAssignments)).to.equal(1);
      expect(await redis.hlen(`workers:${destination}`)).to.equal(1);
      expect(Object.keys(await store.getAll())).to.have.members([
        firstDevice.id,
        secondDevice.id,
      ]);
    });

    it('preserves an assignment added after the final relocation', async () => {
      const store = manager._installStore;
      const relocate = store.autoRelocate.bind(store);
      const newDevice = { ...firstDevice, id: '0000-0003' };
      let calls = 0;
      sinon.stub(store, 'autoRelocate').callsFake(async (id, force) => {
        const result = await relocate(id, force);
        if (++calls === 2) {
          await store.manualCreate(newDevice.id, {
            instanceName: source,
            install: newDevice,
            updatedMillisecond: Date.now(),
          });
        }
        return result;
      });

      await manager.onInstanceMissed(source);

      expect(await redis.hkeys(sourceAssignments)).to.have.members([
        newDevice.id,
      ]);
      expect(await redis.hkeys(`workers:${destination}`)).to.have.members([
        firstDevice.id,
        secondDevice.id,
      ]);
    });

    it('relocates to a live worker whose clock is behind', async () => {
      // The key has not expired, so the worker is running whatever its clock says.
      const skewed = Date.now() - 10 * 60 * 1000;
      await redis.set(`slave:${destination}:heartbeat`, skewed, 'EX', 20);

      await manager.onInstanceMissed(source);

      expect(await redis.exists(sourceAssignments)).to.equal(0);
      expect(await redis.hkeys(`workers:${destination}`)).to.have.members([
        firstDevice.id,
        secondDevice.id,
      ]);
    });

    it('requests a key without waiting for a lost worker that holds assignments', async () => {
      const response = { [firstDevice.id]: 'pong' };
      (manager.adaptor.keyRequest as sinon.SinonStub).callsFake(
        async (key: string, requestId: string) => {
          await manager.adaptor.onKeyRequestResponse?.(
            requestId,
            destination,
            response
          );
        }
      );

      expect(await manager.request('ping', 100)).to.deep.equal(response);
    });

    describe('while no worker is running', () => {
      const updatedDevice = { ...firstDevice, configs: '{"interval":60}' };

      beforeEach(async () => {
        await redis.del(`slave:${destination}:heartbeat`);
      });

      it('applies a diff sync to the retained assignments', async () => {
        sinon
          .stub(obnizCloudClientInstance, 'getDiffListFromObnizCloud')
          .resolves({
            maxId: 2,
            appEvents: [
              installEvent('install.update', updatedDevice),
              installEvent('install.delete', secondDevice),
            ],
          });

        expect(await manager._syncInstalls(true)).to.equal(true);

        const retained = await manager._installStore.getByWorker(source);
        expect(retained).to.have.all.keys(firstDevice.id);
        expect(retained[firstDevice.id].install).to.deep.equal(updatedDevice);
        sinon.assert.notCalled(synchronize);
      });

      it('applies a full sync to the retained assignments', async () => {
        stubInstallList([updatedDevice]);

        expect(await manager._syncInstalls()).to.equal(true);

        const retained = await manager._installStore.getByWorker(source);
        expect(retained).to.have.all.keys(firstDevice.id);
        expect(retained[firstDevice.id].install).to.deep.equal(updatedDevice);
        sinon.assert.notCalled(synchronize);
      });

      it('answers a key request at once instead of timing out', async () => {
        expect(await manager.request('ping', 100)).to.deep.equal({});
        sinon.assert.notCalled(manager.adaptor.keyRequest as sinon.SinonStub);
      });
    });

    describe('once workers return after none was running', () => {
      const third = 'third';

      async function stubUnchangedInstallList(): Promise<void> {
        const installs = await manager._installStore.getAll();
        stubInstallList(Object.values(installs).map(({ install }) => install));
      }

      beforeEach(async () => {
        for (const id of ['0000-0003', '0000-0004']) {
          await manager._installStore.manualCreate(id, {
            instanceName: source,
            install: { ...firstDevice, id },
            updatedMillisecond: Date.now(),
          });
        }
        await startWorker(source);
        await manager._healthCheck();

        await redis.del(sourceHeartbeat, `slave:${destination}:heartbeat`);
        await manager._healthCheck();
        synchronize.resetHistory();
      });

      it('waits for the others before handing out the installs', async () => {
        await startWorker(destination);
        await manager._healthCheck();

        expect(await installCounts()).to.deep.equal({ [source]: 4 });
        sinon.assert.notCalled(synchronize);

        await startWorker(third);
        await manager._healthCheck();

        expect(await installCounts()).to.deep.equal({
          [destination]: 2,
          [third]: 2,
        });
        sinon.assert.calledOnce(synchronize);
      });

      it('spreads piled-up installs without waiting if every worker is back', async () => {
        await startWorker(source);
        await startWorker(destination);
        await manager._healthCheck();

        expect(await installCounts()).to.deep.equal({
          [source]: 2,
          [destination]: 2,
        });
        sinon.assert.calledOnce(synchronize);
      });

      it('does not notify the workers in a full sync until they are handed out', async () => {
        await stubUnchangedInstallList();
        await startWorker(source);

        expect(await manager._syncInstalls()).to.equal(true);
        sinon.assert.notCalled(synchronize);

        await manager._healthCheck();
        expect(await manager._syncInstalls()).to.equal(true);
        sinon.assert.calledTwice(synchronize);
      });

      it('keeps it that way if handing out takes longer than the interval', async () => {
        await stubUnchangedInstallList();
        await startWorker(source);
        await startWorker(destination);
        const store = manager._installStore as RedisInstallStore;
        const relocate = store.doAllRelocate.bind(store);
        sinon.stub(store, 'doAllRelocate').callsFake(async () => {
          await manager._healthCheck();
          expect(await manager._syncInstalls()).to.equal(true);
          sinon.assert.notCalled(synchronize);
          await relocate();
        });

        await manager._healthCheck();

        sinon.assert.calledOnce(synchronize);
      });

      it('lets only one manager hand out the installs', async () => {
        const other = createManager(manager.adaptor);
        await other._healthCheck();
        await startWorker(source);
        await startWorker(destination);
        const relocate = sinon.spy(
          RedisInstallStore.prototype,
          'doAllRelocate'
        );

        await manager._healthCheck();
        await other._healthCheck();

        sinon.assert.calledOnce(relocate);
      });

      it('notifies the workers at the next check if handing out has failed', async () => {
        await startWorker(source);
        await startWorker(destination);
        sinon
          .stub(manager._installStore as RedisInstallStore, 'doAllRelocate')
          .rejects(new Error('connection lost'));

        const error = await manager._healthCheck().catch((e: unknown) => e);
        expect(error)
          .to.be.instanceOf(Error)
          .with.property('message', 'connection lost');
        sinon.assert.notCalled(synchronize);

        await manager._healthCheck();
        sinon.assert.calledOnce(synchronize);
      });
    });

    it('notifies a worker that is back at the next health check', async () => {
      const missed = sinon.spy(manager, 'onInstanceMissed');
      await manager._healthCheck();
      await missed.firstCall.returnValue;
      expect(await installCounts()).to.deep.equal({ [destination]: 2 });
      synchronize.resetHistory();

      await startWorker(source);
      await manager._healthCheck();
      sinon.assert.calledOnce(synchronize);

      await manager._healthCheck();
      sinon.assert.calledOnce(synchronize);
    });

    describe('after Redis has lost its data', () => {
      beforeEach(async () => {
        await startWorker(source);
        await manager._healthCheck();
        await redis.flushdb();
        synchronize.resetHistory();
      });

      // The workers would find no assignment and stop everything they run.
      it('does not notify the workers when their heartbeats are back', async () => {
        await manager._healthCheck();
        await startWorker(source);
        await startWorker(destination);
        await manager._healthCheck();

        sinon.assert.notCalled(synchronize);
      });

      it('does not notify the workers if no install could be assigned', async () => {
        stubInstallList([firstDevice]);

        expect(await manager._syncInstalls()).to.equal(true);

        expect(await installCounts()).to.deep.equal({});
        sinon.assert.notCalled(synchronize);
      });
    });
  });

  it('skips relocation and preserves an in-memory worker when no live worker exists', async () => {
    const manager = createManager(sinon.createStubInstance(MemoryAdaptor));
    const workers = manager._workerStore as MemoryWorkerStore;
    workers.addWorkerInstance(source, {
      installIds: [firstDevice.id],
      updatedMillisecond: 0,
    });
    await manager._installStore.manualCreate(firstDevice.id, {
      instanceName: source,
      install: firstDevice,
      updatedMillisecond: 0,
    });

    const relocate = sinon.spy(manager._installStore, 'autoRelocate');

    await manager.onInstanceMissed(source);

    sinon.assert.notCalled(relocate);
    sinon.assert.notCalled(manager.synchronize as sinon.SinonStub);
    expect(await workers.getWorkerInstance(source)).not.to.equal(undefined);
    expect(
      (await manager._installStore.get(firstDevice.id))?.instanceName
    ).to.equal(source);
  });

  it('preserves an in-memory heartbeat renewed during the final relocation', async () => {
    let now = 100000;
    sinon.stub(Date, 'now').callsFake(() => now);
    const manager = createManager(sinon.createStubInstance(MemoryAdaptor));
    const workers = manager._workerStore as MemoryWorkerStore;
    workers.addWorkerInstance(source, {
      installIds: [firstDevice.id],
      updatedMillisecond: 0,
    });
    workers.addWorkerInstance(destination, {
      installIds: [],
      updatedMillisecond: Date.now(),
    });
    const store = manager._installStore;
    await store.manualCreate(firstDevice.id, {
      instanceName: source,
      install: firstDevice,
      updatedMillisecond: 0,
    });
    const relocate = store.autoRelocate.bind(store);
    const heartbeat = Date.now();
    sinon.stub(store, 'autoRelocate').callsFake(async (id, force) => {
      const result = await relocate(id, force);
      workers.updateWorkerInstance(source, { updatedMillisecond: heartbeat });
      now += 60000;
      return result;
    });

    await manager.onInstanceMissed(source);

    expect(
      (await workers.getWorkerInstance(source))?.updatedMillisecond
    ).to.equal(heartbeat);
    expect((await store.get(firstDevice.id))?.instanceName).to.equal(
      destination
    );
  });

  it('still removes an offline in-memory worker after relocation', async () => {
    const manager = createManager(sinon.createStubInstance(MemoryAdaptor));
    const workers = manager._workerStore as MemoryWorkerStore;
    workers.addWorkerInstance(source, {
      installIds: [firstDevice.id],
      updatedMillisecond: 0,
    });
    workers.addWorkerInstance(destination, {
      installIds: [],
      updatedMillisecond: Date.now(),
    });
    await manager._installStore.manualCreate(firstDevice.id, {
      instanceName: source,
      install: firstDevice,
      updatedMillisecond: 0,
    });

    await manager.onInstanceMissed(source);

    expect(await workers.getWorkerInstance(source)).to.equal(undefined);
    expect(
      (await manager._installStore.get(firstDevice.id))?.instanceName
    ).to.equal(destination);
    sinon.assert.calledOnce(manager.synchronize as sinon.SinonStub);
  });

  it('handles a failure while processing a lost worker', async () => {
    const manager = createManager(sinon.createStubInstance(MemoryAdaptor));
    const workers = manager._workerStore as MemoryWorkerStore;
    workers.addWorkerInstance(source, {
      installIds: [],
      updatedMillisecond: 0,
    });
    workers.addWorkerInstance(destination, {
      installIds: [],
      updatedMillisecond: Date.now(),
    });
    const missed = sinon
      .stub(manager, 'onInstanceMissed')
      .rejects(new Error('connection lost'));

    const unhandled = await collectUnhandledRejections(() =>
      manager._healthCheck()
    );

    sinon.assert.calledOnceWithExactly(missed, source);
    expect(unhandled).to.deep.equal([]);
  });

  describe('in-memory assignments across several workers', () => {
    const lost = 'lost';
    let manager: ManagerInternals;
    let workers: MemoryWorkerStore;
    let installs: MemoryInstallStore;

    beforeEach(() => {
      manager = createManager(sinon.createStubInstance(MemoryAdaptor));
      workers = manager._workerStore as MemoryWorkerStore;
      installs = manager._installStore as MemoryInstallStore;
    });

    function addWorker(name: string, updatedMillisecond: number): void {
      workers.addWorkerInstance(name, { installIds: [], updatedMillisecond });
    }

    async function assign(instanceName: string, ids: string[]): Promise<void> {
      for (const id of ids) {
        await installs.manualCreate(id, {
          instanceName,
          install: { ...firstDevice, id },
          updatedMillisecond: 0,
        });
      }
    }

    async function assignedIds(instanceName: string): Promise<string[]> {
      return Object.keys(await installs.getByWorker(instanceName));
    }

    it('relocates only to a live worker when several workers are lost at once', async () => {
      addWorker(source, 0);
      addWorker(lost, 0);
      addWorker(destination, Date.now());
      await assign(source, ['s1']);
      await assign(lost, ['l1']);
      // The live worker is the busiest, so install counts alone favor a lost one.
      await assign(destination, ['d1', 'd2', 'd3']);

      // The health check does not wait for one lost worker before the next.
      await Promise.all([
        manager.onInstanceMissed(source),
        manager.onInstanceMissed(lost),
      ]);

      expect(await assignedIds(destination)).to.have.members([
        's1',
        'l1',
        'd1',
        'd2',
        'd3',
      ]);
      expect(await workers.getAllWorkerInstances()).to.have.all.keys(
        destination
      );
    });

    it('hands out retained installs one check after a worker has joined', async () => {
      addWorker(source, 0);
      await assign(source, ['s1', 's2']);
      await manager._healthCheck();

      addWorker(destination, Date.now());
      await manager._healthCheck();
      expect(await assignedIds(source)).to.have.members(['s1', 's2']);
      sinon.assert.notCalled(manager.synchronize as sinon.SinonStub);

      await manager._healthCheck();
      expect(await assignedIds(destination)).to.have.members(['s1', 's2']);
      expect(await workers.getAllWorkerInstances()).to.have.all.keys(
        destination
      );
      sinon.assert.calledOnce(manager.synchronize as sinon.SinonStub);
    });

    it('preserves assignments when the worker has recovered', async () => {
      addWorker(source, Date.now());
      addWorker(destination, Date.now());
      await assign(source, ['s1', 's2']);

      await manager.onInstanceMissed(source);

      expect(await assignedIds(source)).to.have.members(['s1', 's2']);
      expect(await assignedIds(destination)).to.have.length(0);
    });

    it('retains skipped assignments after recovering during relocation', async () => {
      addWorker(source, 0);
      addWorker(destination, Date.now());
      await assign(source, ['s1', 's2']);
      const relocate = installs.autoRelocate.bind(installs);
      let calls = 0;
      sinon.stub(installs, 'autoRelocate').callsFake(async (id, force) => {
        if (++calls === 2) addWorker(source, Date.now());
        return relocate(id, force);
      });

      await manager.onInstanceMissed(source);

      expect(await assignedIds(destination)).to.have.members(['s1']);
      expect(await assignedIds(source)).to.have.members(['s2']);
      expect(await workers.getWorkerInstance(source)).not.to.equal(undefined);
    });

    it('relocates from a live worker only when forced', async () => {
      addWorker(source, Date.now());
      addWorker(destination, Date.now());
      await assign(source, ['s1']);

      const error = await installs.autoRelocate('s1').catch((e: unknown) => e);
      expect(error)
        .to.be.instanceOf(Error)
        .with.property('message', 'NO_NEED_TO_RELOCATE');
      expect(await assignedIds(source)).to.have.members(['s1']);

      await installs.autoRelocate('s1', true);
      expect(await assignedIds(destination)).to.have.members(['s1']);
    });

    it('creates installs only on a live worker', async () => {
      addWorker(lost, 0);

      const error = await installs
        .autoCreate(firstDevice.id, firstDevice)
        .catch((e: unknown) => e);
      expect(error)
        .to.be.instanceOf(Error)
        .with.property('message', 'NO_ACCEPTABLE_WORKER');

      addWorker(destination, Date.now());
      await assign(destination, ['d1']);
      const install = await installs.autoCreate(firstDevice.id, firstDevice);
      expect(install.instanceName).to.equal(destination);
    });
  });

  describe('in-memory relocation finalization', () => {
    it('uses authoritative assignments even when the worker reports none', async () => {
      const workers = new MemoryWorkerStore();
      const installs = new MemoryInstallStore(workers);
      workers.addWorkerInstance(source, {
        installIds: [],
        updatedMillisecond: 0,
      });
      await installs.manualCreate(firstDevice.id, {
        instanceName: source,
        install: firstDevice,
        updatedMillisecond: 0,
      });

      await installs.finalizeWorkerRelocation(source, 1000);

      expect(await workers.getWorkerInstance(source)).not.to.equal(undefined);
      expect((await installs.get(firstDevice.id))?.instanceName).to.equal(
        source
      );
    });

    for (const heartbeat of [999, 1000, 1001]) {
      it(`only removes an unassigned worker whose heartbeat ${heartbeat} predates cutoff 1000`, async () => {
        const workers = new MemoryWorkerStore();
        const installs = new MemoryInstallStore(workers);
        // Reports can still list an install after its ownership has moved.
        workers.addWorkerInstance(source, {
          installIds: [firstDevice.id],
          updatedMillisecond: heartbeat,
        });

        await installs.finalizeWorkerRelocation(source, 1000);

        const worker = await workers.getWorkerInstance(source);
        if (heartbeat < 1000) {
          expect(worker).to.equal(undefined);
        } else {
          expect(worker?.updatedMillisecond).to.equal(heartbeat);
        }
      });
    }
  });
});
