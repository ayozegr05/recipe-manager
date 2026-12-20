import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { applyServerTimeouts } from '../src/core/bootstrap';

/**
 * `applyServerTimeouts` — the socket-level bounded lifecycle. The
 * in-flight tracking must survive HTTP/1.1 keep-alive request
 * sequences (per-socket counter, not a set): the idle bound may only
 * reap a socket with NO request in flight.
 */

const IDLE_MS = 100; // tiny headersTimeout — idle sockets die fast

const makeServer = (handler: http.RequestListener) => {
  const server = http.createServer(handler);
  applyServerTimeouts(server, { headersTimeout: IDLE_MS, requestTimeout: 60_000 });
  // Node replaces the socket timeout with keepAliveTimeout for the
  // inter-request idle period — shrink it so the reaping is testable.
  server.keepAliveTimeout = IDLE_MS;
  return server;
};

const listen = (server: http.Server) =>
  new Promise<number>((resolve) => {
    server.listen(0, () => resolve((server.address() as AddressInfo).port));
  });

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('applyServerTimeouts — idle bound vs in-flight tracking', () => {
  it('destroys a socket that never sends a request', async () => {
    const server = makeServer((_req, res) => res.end('never'));
    const port = await listen(server);
    try {
      const socket = net.connect(port, '127.0.0.1');
      const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
      await closed; // no bytes sent — idle bound reaps it
      expect(socket.destroyed).toBe(true);
    } finally {
      server.close();
    }
  });

  it('does NOT destroy the socket while a request is still being processed', async () => {
    let finishResponse: (() => void) | undefined;
    const server = makeServer((_req, res) => {
      finishResponse = () => res.end('done'); // handler parks the response
    });
    const port = await listen(server);
    try {
      const socket = net.connect(port, '127.0.0.1');
      socket.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n');
      // Wait well past the idle bound — socket must survive because a
      // request is in flight (responseTimeout middleware owns it).
      await wait(IDLE_MS * 3);
      expect(socket.destroyed).toBe(false);
      finishResponse!();
      await wait(30);
      socket.destroy();
    } finally {
      server.close();
    }
  });

  it('sequential keep-alive requests keep the socket alive until truly idle', async () => {
    const server = makeServer((_req, res) => res.end('ok'));
    const port = await listen(server);
    try {
      const socket = net.connect(port, '127.0.0.1');
      const readResponse = () =>
        new Promise<void>((resolve) => {
          const onData = () => {
            socket.off('data', onData);
            resolve();
          };
          socket.on('data', onData);
        });
      const req = 'GET / HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n';
      socket.write(req);
      await readResponse();
      socket.write(req); // second request on the SAME socket
      await readResponse();
      socket.write(req); // third — proves no stale in-flight mark poisons it
      await readResponse();
      await wait(30);
      expect(socket.destroyed).toBe(false);
      // Post-response keep-alive idle is reaped by Node's keepAliveTimeout
      // machinery, not by the 'timeout' event path — out of scope here.
      socket.destroy();
    } finally {
      server.close();
    }
  });

  it('pipelined requests: first response finishing must NOT unmark the socket', async () => {
    // Two requests in one write; the second parks. If finishing the
    // first cleared the in-flight mark, the idle bound would kill the
    // socket while the second request is still processing.
    let finishSecond: (() => void) | undefined;
    let count = 0;
    const server = makeServer((_req, res) => {
      count += 1;
      if (count === 1) res.end('first');
      else finishSecond = () => res.end('second');
    });
    const port = await listen(server);
    try {
      const socket = net.connect(port, '127.0.0.1');
      const req = 'GET / HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n';
      socket.write(req + req); // true HTTP/1.1 pipelining
      await wait(IDLE_MS * 3); // past the idle bound with request #2 in flight
      expect(socket.destroyed).toBe(false);
      finishSecond?.();
      await wait(50);
      socket.destroy();
    } finally {
      server.close();
    }
  });
});
