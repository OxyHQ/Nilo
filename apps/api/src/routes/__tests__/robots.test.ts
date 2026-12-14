import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import robotsRouter, { ROBOTS_TXT } from '../robots.js';

const webRobots = readFileSync(resolve(__dirname, '../../../../app/public/robots.txt'), 'utf8');

describe('GET /robots.txt', () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    server = express().use(robotsRouter).listen(0, '127.0.0.1');
    await new Promise((done) => server.once('listening', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/robots.txt`;
  });
  afterAll(() => {
    server.close();
  });

  it('answers anyone with the policy as plain text', async () => {
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await response.text()).toBe(ROBOTS_TXT);
    expect((await fetch(url, { method: 'HEAD' })).status).toBe(200);
  });

  it('is the policy nilo.so states, without the web app paths', () => {
    const between = (from: string, to: string) =>
      webRobots.slice(webRobots.indexOf(from), webRobots.indexOf(to));
    const signals = webRobots.slice(0, webRobots.indexOf('# Nilo\n'));
    const training = between('# Training crawlers', '# SEO-tool crawlers.').trimEnd();
    expect(ROBOTS_TXT).toBe(
      `${signals}User-agent: *\nContent-Signal: search=yes,ai-train=no,use=reference\nAllow: /\n\n${training}\n`,
    );
  });

  it('allows Google-Extended and names neither Baiduspider nor PetalBot', () => {
    expect(ROBOTS_TXT).toContain('User-agent: Google-Extended\nAllow: /\n');
    expect(ROBOTS_TXT).toContain('User-agent: GPTBot\nDisallow: /\n');
    expect(ROBOTS_TXT).not.toMatch(/Baiduspider|PetalBot/i);
  });
});
