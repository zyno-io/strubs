import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import net, { type AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import tls from 'tls';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/log', () => ({ createLogger: () => Object.assign(vi.fn(), { error: vi.fn() }) }));
vi.mock('../lib/database', () => ({ database: {} }));
vi.mock('../lib/server/http/object-authz', () => ({ authorizeObjectRequest: async () => ({ allow: true }) }));
vi.mock('../lib/server/http/helpers', () => ({ HttpHelpers: { getObjectMeta: async () => ({ id: 'file', isFile: true, size: 1, dataVolumes: [1], parityVolumes: [], chunkSize: 1 }) } }));
const { mgmtHandle } = vi.hoisted(() => ({ mgmtHandle: vi.fn(async (): Promise<unknown> => ({ ok: true })) }));
vi.mock('../lib/server/http/mgmt', () => ({ HttpMgmt: { handle: mgmtHandle } }));

import { HttpServer } from '../lib/server/http/server';

type Handler = (res: http.ServerResponse) => Promise<void>;

const GET = 'GET /file HTTP/1.1\r\nHost: x\r\n\r\n';
const ADMIN_GET = 'GET /$/ui/ HTTP/1.1\r\nHost: x\r\n\r\n';

const sockets: net.Socket[] = [];
let tlsMaterial: { key: Buffer; cert: Buffer };

beforeAll(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strubs-stop-'));
    const key = path.join(dir, 'key.pem');
    const cert = path.join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    tlsMaterial = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
    fs.rmSync(dir, { recursive: true });
});

afterEach(() => {
    for (const socket of sockets.splice(0))
        socket.destroy();
});

const listen = async (server: HttpServer): Promise<number> => {
    const inner = (server as unknown as { _server: http.Server })._server;
    const listening = new Promise(resolve => inner.once('listening', resolve));
    server.start();
    await listening;
    return (inner.address() as AddressInfo).port;
};

const startObjectServer = async (handler: Handler) => {
    class GetRequest {
        constructor(_id: number, _object: unknown, _req: unknown, private readonly res: http.ServerResponse) {}
        process = () => handler(this.res);
    }
    const server = new HttpServer(0, undefined, { ObjectGetRequest: GetRequest as any }, { role: 'object' });
    return { server, port: await listen(server) };
};

const startAdminServer = async () => {
    const server = new HttpServer(0, undefined, undefined, { role: 'admin', tls: tlsMaterial });
    return { server, port: await listen(server) };
};

// Records what the server sent, and when it hung up.
const open = async (socket: net.Socket, ready: string) => {
    sockets.push(socket);
    const client = { socket, received: '', closed: new Promise<void>(resolve => socket.once('close', () => resolve())) };
    socket.on('error', () => undefined);
    socket.on('data', data => { client.received += data; });
    await new Promise(resolve => socket.once(ready, resolve));
    return client;
};
const connect = (port: number) => open(net.connect(port, '127.0.0.1'), 'connect');
const connectTls = (port: number) => open(tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }), 'secureConnect');

const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>(resolve => { open = resolve; });
    return { open, opened };
};

const settlesWithin = (promise: Promise<unknown>, ms: number) => Promise.race([
    promise.then(() => true),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))
]);

describe('HttpServer.stop', () => {
    it('is not held up by an admin page that keeps polling on an open connection', async () => {
        const { server, port } = await startAdminServer();
        // A browser opens spare connections. One with no request on it yet is not "idle" to server.close().
        const page = await connectTls(port);
        await new Promise(resolve => setTimeout(resolve, 50));

        const stopped = server.stop();
        const poll = setInterval(() => page.socket.writable && page.socket.write(ADMIN_GET), 50);
        try {
            expect(await settlesWithin(stopped, 2000)).toBe(true);
        }
        finally {
            clearInterval(poll);
        }
    });

    it('lets a response in progress finish, then closes its connection', async () => {
        const started = gate();
        const finish = gate();
        const { server, port } = await startObjectServer(async res => {
            res.writeHead(200, { 'Content-Length': 10 });
            res.write('first');
            started.open();
            await finish.opened;
            res.end('final');
        });
        const client = await connect(port);
        client.socket.write(GET);
        await started.opened;

        const stopped = server.stop();
        expect(await settlesWithin(stopped, 200)).toBe(false);
        finish.open();
        expect(await settlesWithin(Promise.all([stopped, client.closed]), 2000)).toBe(true);
        expect(client.received.endsWith('firstfinal')).toBe(true);
    });

    it('cuts a response that is still unfinished once the grace period is over', async () => {
        const started = gate();
        const { server, port } = await startObjectServer(async res => {
            res.writeHead(200);
            res.write('never finished');
            started.open();
            await new Promise(resolve => res.once('close', resolve));
        });
        const client = await connect(port);
        client.socket.write(GET);
        await started.opened;

        expect(await settlesWithin(Promise.all([server.stop(200), client.closed]), 2000)).toBe(true);
    });

    it('cuts a TCP connection to the TLS port that never completes a handshake', async () => {
        const { server, port } = await startAdminServer();
        await connect(port);
        await new Promise(resolve => setTimeout(resolve, 50));

        expect(await settlesWithin(server.stop(200), 2000)).toBe(true);
    });

    it('waits for work that outlives its connection', async () => {
        // An upload can still be committing after its client has gone. Its journal and volumes must stay up.
        const started = gate();
        const commit = gate();
        const { server, port } = await startObjectServer(async () => {
            started.open();
            await commit.opened;
        });
        const client = await connect(port);
        client.socket.write(GET);
        await started.opened;

        client.socket.destroy();
        const stopped = server.stop(100);
        expect(await settlesWithin(stopped, 400)).toBe(false);
        commit.open();
        expect(await settlesWithin(stopped, 2000)).toBe(true);
    });

    it('still answers a client whose request takes longer than the grace period', async () => {
        const started = gate();
        const commit = gate();
        mgmtHandle.mockImplementation(async () => {
            started.open();
            await commit.opened;
            return { committed: true };
        });
        const { server, port } = await startAdminServer();
        const client = await connectTls(port);
        client.socket.write(ADMIN_GET);
        await started.opened;

        const stopped = server.stop(100);
        expect(await settlesWithin(client.closed, 400)).toBe(false);
        commit.open();
        expect(await settlesWithin(Promise.all([stopped, client.closed]), 2000)).toBe(true);
        expect(client.received).toContain('"committed":true');
    });

    it('reports an error when it is not running', async () => {
        const { server } = await startAdminServer();
        await server.stop();
        await expect(server.stop()).rejects.toMatchObject({ code: 'ERR_SERVER_NOT_RUNNING' });
    });
});
