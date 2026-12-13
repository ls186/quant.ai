#!/usr/bin/env node
import http from 'node:http';
import https from 'node:https';
import { promises as dns } from 'node:dns';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

function request(protocol, host, domain, path, headers = {}) {
  return new Promise((resolveResult, reject) => {
    const transport = protocol === 'https:' ? https : http;
    const req = transport.get({ host, port: protocol === 'https:' ? 443 : 80,
      servername: domain, path, headers: { Host: domain, ...headers }, timeout: 15000 }, response => {
      const certificate = response.socket.getPeerCertificate?.();
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; if (body.length > 2 * 1024 * 1024) req.destroy(new Error('Response too large')); });
      response.on('end', () => resolveResult({ status: response.statusCode, location: response.headers.location,
        validTo: certificate?.valid_to, body }));
    });
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
  });
}

export async function verifyHttps(host = 'YOUR_SERVER_IP', domain = 'your-domain.example.com') {
  const redirect = await request('http:', host, domain, '/');
  if (redirect.status !== 308 || redirect.location !== `https://${domain}/`) throw new Error('HTTP redirect failed');
  const home = await request('https:', host, domain, '/');
  if (home.status !== 200 || !/<html[\s>]/i.test(home.body)) throw new Error('HTTPS homepage failed');
  const response = await request('https:', host, domain, '/api/healthz');
  const health = JSON.parse(response.body);
  if (response.status !== 200 || health.ok !== true) throw new Error('HTTPS health failed');
  const forbidden = await request('https:', host, domain, '/.env');
  if (forbidden.status !== 404) throw new Error('Sensitive path not blocked');
  // Check that an incoming forwarding header does not break the public request.
  const forwarded = await request('https:', host, domain, '/api/healthz', { 'X-Forwarded-For': '127.0.0.1' });
  if (forwarded.status !== 200) throw new Error('Forwarded header handling failed');
  let addresses = [], dnsError;
  try { addresses = (await dns.lookup(domain, { family: 4, all: true })).map(entry => entry.address); }
  catch (error) { dnsError = error.code; }
  return { directHttps: 'passed', redirect: redirect.status, homepage: home.status, health: response.status,
    sensitivePath: forbidden.status, certificateValidTo: response.validTo, pid: health.pid,
    build: health.build, dns: { addresses, error: dnsError, matches: addresses.includes(host) } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  verifyHttps(process.argv[2], process.argv[3]).then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
