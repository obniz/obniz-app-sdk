import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { expect } from 'chai';
import { ObnizCloudClient } from '../ObnizCloudClient';

describe('diff of app events', () => {
  const eventCount = 12;
  const pageSize = 5;
  let server: Server;
  let requestedPositions: number[];

  // Answers like obniz Cloud: the ids are 1, 2, 3, ... and `skip` is the
  // position to continue from.
  beforeEach(async () => {
    requestedPositions = [];
    server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { skip } = JSON.parse(body).variables;
      requestedPositions.push(skip);

      const rest = Array.from({ length: eventCount - skip }, (_, i) => ({
        id: skip + i + 1,
      }));
      const appEvents = {
        totalCount: eventCount,
        pageInfo: {
          hasPreviousPage: skip > 0,
          hasNextPage: rest.length > pageSize,
        },
        events: rest.slice(0, pageSize),
      };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: { appEvents } }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
  });

  afterEach((done) => {
    server.close(done);
  });

  function readFrom(position: number) {
    const { port } = server.address() as AddressInfo;
    return new ObnizCloudClient().getDiffListFromObnizCloud(
      '',
      { baseUrl: `http://127.0.0.1:${port}` },
      position
    );
  }

  it('reads every event after the position', async () => {
    const { appEvents, maxId } = await readFrom(3);

    expect(appEvents.map(({ id }) => id)).to.deep.equal([
      4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(maxId).to.equal(12);
  });

  it('does not read the old events again after finding no new one', async () => {
    const { appEvents, maxId } = await readFrom(eventCount);
    expect(appEvents).to.deep.equal([]);

    // The Manager continues from maxId at the next webhook.
    await readFrom(maxId);
    expect(requestedPositions).to.deep.equal([eventCount, eventCount]);
  });
});
