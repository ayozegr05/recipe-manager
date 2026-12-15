import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createShutdown, installShutdownHandlers } from '../src/core/shutdown';

/** Real listening socket + stubbed exit/db-close — exercises the drain path end to end. */
function makeServer() {
  return http.createServer((_req, res) => res.end('ok'));
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, () => resolve((server.address() as AddressInfo).port));
  });
}

describe('graceful shutdown', () => {
  it('stops the server, closes the db hook and exits 0', async () => {
    const server = makeServer();
    const port = await listen(server);
    const exit = jest.fn();
    const onDbClose = jest.fn().mockResolvedValue(undefined);
    const shutdown = createShutdown(server, { exit, onDbClose, timeoutMs: 5_000 });
    await shutdown('SIGTERM');
    expect(exit).toHaveBeenCalledWith(0);
    expect(onDbClose).toHaveBeenCalledTimes(1);
    // Server no longer accepts connections:
    await expect(
      new Promise((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${port}`, resolve);
        req.on('error', reject);
      }),
    ).rejects.toThrow();
  });

  it('exits 1 and forces connections when draining exceeds the timeout', async () => {
    jest.useFakeTimers();
    const server = makeServer();
    await listen(server);
    const exit = jest.fn();
    const closeAllSpy = jest.spyOn(server, 'closeAllConnections');
    // Stalled drain: server.close() never invokes its callback.
    const stalled = Object.create(server);
    stalled.close = () => undefined;
    const shutdown = createShutdown(stalled as http.Server, {
      exit,
      onDbClose: jest.fn(),
      timeoutMs: 1_000,
    });
    void shutdown('SIGINT'); // never resolves — real process would exit here
    jest.advanceTimersByTime(1_500);
    expect(closeAllSpy).toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
    jest.useRealTimers();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('ignores a second signal while draining', async () => {
    const server = makeServer();
    await listen(server);
    const onDbClose = jest.fn().mockResolvedValue(undefined);
    const shutdown = createShutdown(server, { exit: jest.fn(), onDbClose });
    await Promise.all([shutdown('SIGTERM'), shutdown('SIGTERM')]);
    expect(onDbClose).toHaveBeenCalledTimes(1);
  });

  it('wires process signal handlers via installShutdownHandlers', async () => {
    const server = makeServer();
    await listen(server);
    const exit = jest.fn();
    installShutdownHandlers(server, { exit, onDbClose: jest.fn().mockResolvedValue(undefined) });
    process.emit('SIGTERM');
    for (let i = 0; i < 50 && exit.mock.calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(exit).toHaveBeenCalledWith(0);
  });
});
