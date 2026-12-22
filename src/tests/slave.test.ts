import { describe, it, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import sinon from 'sinon';
import {
  App,
  AppCustomOption,
  AppInstanceType,
  AppOption,
  Worker,
  WorkerStatic,
} from '../index';
import { MemoryAdaptor } from '../adaptor/MemoryAdaptor';
import { DeviceInfo } from '../types/device';
import { wait } from '../utils/common';
import { DummyObniz } from './util/DummyObniz';

const SEC = 1000;

/**
 * Worker whose onStart() is decided by each test.
 */
class TestWorker extends Worker<DummyObniz> {
  /** Every instance ever created, including the ones already stopped. */
  static created: TestWorker[] = [];
  static onStartOf: {
    [id: string]: (worker: TestWorker) => Promise<void>;
  } = {};

  readonly events: string[] = [];
  private _lastLoopAt = -Infinity;

  constructor(...args: ConstructorParameters<WorkerStatic<DummyObniz>>) {
    super(...args);
    TestWorker.created.push(this);
  }

  /** Working right now, judged from outside: onLoop() is called every second. */
  get isRunning(): boolean {
    return Date.now() - this._lastLoopAt <= SEC;
  }

  get obnizEvents(): string[] {
    return this.obniz.__logs.map((log) => log.eventType);
  }

  async onStart(): Promise<void> {
    this.events.push('onStart');
    await TestWorker.onStartOf[this.deviceInfo.id]?.(this);
    this.events.push('onStart finished');
  }

  async onLoop(): Promise<void> {
    this._lastLoopAt = Date.now();
  }

  async onEnd(): Promise<void> {
    this.events.push('onEnd');
  }

  connectByItself(): void {
    this.obniz.connect();
  }
}

const install = (id: string, configs = '{}') =>
  ({ id, hardware: 'obnizb1', configs }) as DeviceInfo;

const created = (id: string) =>
  TestWorker.created.filter((worker) => worker.deviceInfo.id === id);

/** Ids of the workers working right now. An id running twice is listed twice. */
const running = () =>
  TestWorker.created
    .filter((worker) => worker.isRunning)
    .map((worker) => worker.deviceInfo.id)
    .sort();

const neverFinish = () => new Promise<void>(() => {});

const failTimes = (count: number) => async () => {
  if (count-- > 0) throw new Error('onStart failed');
};

describe('slave', () => {
  let clock: sinon.SinonFakeTimers;
  let app: App<DummyObniz>;
  let unhandledRejections: unknown[];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };

  beforeEach(() => {
    TestWorker.onStartOf = {};
    unhandledRejections = [];
    process.on('unhandledRejection', onUnhandledRejection);
    clock = sinon.useFakeTimers({
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'Date',
      ],
    });
  });

  afterEach(async () => {
    clock.restore();
    // Unhandled rejections are reported after the microtasks are done.
    await new Promise((resolve) => setImmediate(resolve));
    process.off('unhandledRejection', onUnhandledRejection);
    expect(unhandledRejections).to.be.deep.equal([]);
  });

  /** By default a Slave without a Manager. The tests send synchronize instead. */
  async function startApp(
    option: Partial<
      AppOption<'memory', DummyObniz> & AppCustomOption<'memory', DummyObniz>
    > = {}
  ) {
    TestWorker.created = [];
    MemoryAdaptor.memoryAdaptorList = [];
    app = new App<DummyObniz>({
      appToken: '',
      workerClass: TestWorker,
      instanceType: AppInstanceType.Slave,
      obnizClass: DummyObniz,
      ...option,
    });
    await app.startWait({ express: false });
  }

  async function synchronize(...installs: DeviceInfo[]) {
    await MemoryAdaptor.memoryAdaptorList[0].synchronizeRequest({
      syncType: 'list',
      installs,
    });
  }

  describe('onStart fails', () => {
    it('starts it again by the next full sync', async () => {
      TestWorker.onStartOf.A = failTimes(2);
      await startApp({
        instanceType: AppInstanceType.Master,
        fetcher: async () => [install('A'), install('B')],
      });
      await clock.tickAsync(5 * SEC);
      expect(running()).to.be.deep.equal(['B']);

      await clock.tickAsync(60 * SEC);
      expect(running()).to.be.deep.equal(['B']);
      expect(created('A').length).to.be.equal(2);

      await clock.tickAsync(60 * SEC);
      expect(running()).to.be.deep.equal(['A', 'B']);

      // Running now, so it is left alone.
      await clock.tickAsync(180 * SEC);
      expect(running()).to.be.deep.equal(['A', 'B']);
      expect(created('A').length).to.be.equal(3);
      expect(created('B').length).to.be.equal(1);
    });

    it('does not keep the other workers from starting and stopping', async () => {
      TestWorker.onStartOf.A = failTimes(1);
      await startApp();
      await synchronize(install('X'));
      await clock.tickAsync(5 * SEC);
      expect(running()).to.be.deep.equal(['X']);

      await synchronize(install('A'), install('B'), install('C'));
      await clock.tickAsync(5 * SEC);
      expect(running()).to.be.deep.equal(['B', 'C']);
    });

    it('releases the failed worker', async () => {
      TestWorker.onStartOf.A = failTimes(1);
      await startApp();
      await synchronize(install('A'));
      await clock.tickAsync(5 * SEC);

      const [failed] = created('A');
      expect(failed.events).to.be.deep.equal(['onStart', 'onEnd']);
      expect(failed.obnizEvents).to.be.deep.equal(['close']);
      expect(failed.state).to.be.equal('stopped');
    });

    it('starts it again when it could not even be created', async () => {
      let failures = 1;
      await startApp({
        workerClassFunction: (deviceInfo) => {
          if (deviceInfo.id === 'A' && failures-- > 0) {
            throw new Error('workerClassFunction failed');
          }
          return TestWorker;
        },
      });
      await synchronize(install('A'), install('B'));
      await clock.tickAsync(5 * SEC);
      expect(running()).to.be.deep.equal(['B']);

      await synchronize(install('A'), install('B'));
      await clock.tickAsync(5 * SEC);
      expect(running()).to.be.deep.equal(['A', 'B']);
    });

    it('rejects restart(), and starts it again by the next sync', async () => {
      await startApp();
      await synchronize(install('A'));
      await clock.tickAsync(5 * SEC);

      TestWorker.onStartOf.A = failTimes(1);
      let error: unknown;
      await created('A')[0]
        .restart()
        .catch((e: unknown) => {
          error = e;
        });
      expect(error).to.be.instanceOf(Error);
      await clock.tickAsync(5 * SEC);
      expect(running()).to.be.deep.equal([]);

      await synchronize(install('A'));
      await clock.tickAsync(5 * SEC);
      expect(running()).to.be.deep.equal(['A']);
    });
  });

  describe('onStart does not finish', () => {
    it('does not keep the other workers from starting and stopping', async () => {
      TestWorker.onStartOf.A = neverFinish;
      await startApp();
      await synchronize(install('X'));
      await clock.tickAsync(5 * SEC);

      await synchronize(install('A'), install('B'));
      await clock.tickAsync(10 * SEC);
      expect(running()).to.be.deep.equal(['B']);

      // Later syncs work as well.
      await synchronize(install('A'), install('C'));
      await clock.tickAsync(10 * SEC);
      expect(running()).to.be.deep.equal(['C']);

      // It may be intentional, so it is neither stopped nor started twice.
      expect(created('A').length).to.be.equal(1);
      expect(created('A')[0].state).to.be.equal('starting');
    });

    it('does not start it twice while onStart is running', async () => {
      TestWorker.onStartOf.A = () => wait(30 * SEC);
      await startApp();
      for (let i = 0; i < 10; i++) {
        await synchronize(install('A'));
        await clock.tickAsync(2 * SEC);
      }
      expect(running()).to.be.deep.equal([]);

      await clock.tickAsync(20 * SEC);
      expect(running()).to.be.deep.equal(['A']);
      expect(created('A').length).to.be.equal(1);
    });

    it('stays stopped when it is removed while onStart is running', async () => {
      TestWorker.onStartOf.A = () => wait(20 * SEC);
      await startApp();
      await synchronize(install('A'));
      await clock.tickAsync(5 * SEC);
      await synchronize();
      await clock.tickAsync(60 * SEC);

      expect(running()).to.be.deep.equal([]);
      const [worker] = created('A');
      expect(worker.state).to.be.equal('stopped');
      expect(worker.obnizEvents).to.not.include('connect');
      // onEnd() comes last, so that it can release what onStart() has set up.
      expect(worker.events).to.be.deep.equal([
        'onStart',
        'onStart finished',
        'onEnd',
      ]);
    });

    it('closes the connection made by onStart after it is removed', async () => {
      TestWorker.onStartOf.A = async (worker) => {
        await wait(20 * SEC);
        worker.connectByItself();
      };
      await startApp();
      await synchronize(install('A'));
      await clock.tickAsync(5 * SEC);
      await synchronize();
      await clock.tickAsync(60 * SEC);

      const obnizEvents = created('A')[0].obnizEvents;
      expect(obnizEvents).to.include('connect');
      expect(obnizEvents.pop()).to.be.equal('close');
    });

    it('runs only the new one when its config changes while onStart is running', async () => {
      TestWorker.onStartOf.A = () => wait(20 * SEC);
      await startApp();
      await synchronize(install('A', '{"version":1}'));
      await clock.tickAsync(5 * SEC);
      await synchronize(install('A', '{"version":2}'));
      await clock.tickAsync(60 * SEC);

      expect(running()).to.be.deep.equal(['A']);
      const [oldWorker, newWorker] = created('A');
      expect(created('A').length).to.be.equal(2);
      expect(oldWorker.isRunning).to.be.equal(false);
      expect(oldWorker.obnizEvents).to.not.include('connect');
      expect(newWorker.isRunning).to.be.equal(true);
      expect(newWorker.deviceInfo.configs).to.be.equal('{"version":2}');
    });

    it('calls onEnd after a while when it is removed but onStart never finishes', async () => {
      TestWorker.onStartOf.A = neverFinish;
      await startApp();
      await synchronize(install('A'));
      await clock.tickAsync(5 * SEC);
      await synchronize();
      await clock.tickAsync(120 * SEC);

      expect(created('A')[0].events).to.be.deep.equal(['onStart', 'onEnd']);
      expect(created('A')[0].state).to.be.equal('stopped');
    });
  });

  describe('synchronize arrives during another one', () => {
    it('is applied after the current one', async () => {
      TestWorker.onStartOf.A = () => wait(0.5 * SEC);
      await startApp();
      await synchronize(install('A'), install('B'));
      await clock.tickAsync(0.1 * SEC);
      await synchronize(install('A'), install('C'));
      await clock.tickAsync(5 * SEC);
      expect(running()).to.be.deep.equal(['A', 'C']);
      expect(created('A').length).to.be.equal(1);
    });

    it('applies only the latest one when there are several', async () => {
      TestWorker.onStartOf.A = () => wait(0.5 * SEC);
      await startApp();
      await synchronize(install('A'));
      await clock.tickAsync(0.1 * SEC);
      await synchronize(install('A'), install('B'));
      await synchronize(install('A'), install('C'));
      await synchronize(install('A'), install('D'));
      await clock.tickAsync(5 * SEC);
      expect(running()).to.be.deep.equal(['A', 'D']);
      expect(created('B').length).to.be.equal(0);
      expect(created('C').length).to.be.equal(0);
    });
  });

  describe('restart() during a synchronize', () => {
    it('does not start it twice', async () => {
      // It depends on the exact order of the microtasks, so try every timing.
      for (let ticks = 0; ticks < 50; ticks++) {
        await startApp();
        await synchronize(install('A'), install('B'));
        await clock.tickAsync(5 * SEC);

        const [worker] = created('B');
        const sent = synchronize(install('C'), install('A'), install('B'));
        for (let i = 0; i < ticks; i++) await null;
        await Promise.all([sent, worker.restart()]);
        await clock.tickAsync(5 * SEC);
        expect(running(), `ticks=${ticks}`).to.be.deep.equal(['A', 'B', 'C']);
      }
    });
  });

  describe('shutdown', () => {
    it('does not start anything after shutdown', async () => {
      TestWorker.onStartOf.A = () => wait(0.5 * SEC);
      await startApp();
      await synchronize(install('A'), install('B'));
      await clock.tickAsync(0.1 * SEC);
      await synchronize(install('A'), install('C'));

      await app.shutdown();
      const createdCount = TestWorker.created.length;
      await clock.tickAsync(120 * SEC);
      expect(running()).to.be.deep.equal([]);
      expect(TestWorker.created.length).to.be.equal(createdCount);
      for (const worker of TestWorker.created) {
        expect(worker.state).to.be.equal('stopped');
      }
    });
  });
});
