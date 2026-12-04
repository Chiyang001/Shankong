'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
require('../client/session.js');
const { stunFallbackUrls } = require('../windows-signaling-route.cjs');

test('adds the packaged IP only for plain STUN on the built-in signaling host', () => {
  const config = { url: 'wss://signal.example.com', directHost: '192.0.2.7' };
  const url = config.url + '/ws';
  const servers = [{ urls: ['stun:signal.example.com:3478', 'stuns:signal.example.com:5349',
    'stun:other.example.com:8888', 'turn:signal.example.com:3478'] }];
  assert.deepEqual(stunFallbackUrls(config, url, servers), ['stun:192.0.2.7:3478']);
  assert.deepEqual(stunFallbackUrls(config, url + '/other', servers), []);
  assert.deepEqual(stunFallbackUrls(config, url, [...servers, { urls: 'stun:192.0.2.7:3478' }]), []);
  assert.deepEqual(stunFallbackUrls({ ...config, directHost: '' }, url, servers), []);
  assert.deepEqual(stunFallbackUrls({ ...config, directHost: '2001:db8::1' }, url,
    [{ urls: 'stun:signal.example.com' }]), ['stun:[2001:db8::1]']);
});

test('gives on-link host UDP candidates a head start, then releases the other direct paths', async () => {
  const remote = '192.0.2.23';
  const lan = 'candidate:1 1 udp 2122260223 ' + remote + ' 51000 typ host';
  const mobileLan = 'candidate:4 1 udp 2122260223 fixture.local 51001 typ host';
  const publicPath = 'candidate:2 1 udp 1677729536 203.0.113.18 51001 typ srflx';
  const relay = 'candidate:3 1 udp 12345 203.0.113.19 51002 typ relay';
  const applied = [];
  const phase = { pc: {
    async setRemoteDescription({ sdp }) { assert.doesNotMatch(sdp, /a=candidate/); },
    async addIceCandidate(candidate) { applied.push(candidate.candidate); }
  } };
  const local = '192.0.2.101';
  const native = { lanPaths: async () => ({ local: [local], matches: { [remote]: [local] } }) };
  const session = new FlashSession({ native });
  session.peerMobileVideo = true;
  session.phase = phase;
  await session.setPeerDescription(phase, 'offer', { sdp: ['m=application 9 UDP/DTLS/SCTP webrtc-datachannel', ...[publicPath, relay, lan, mobileLan].map(c => 'a=' + c)].join('\r\n') });
  assert.deepEqual(applied, [lan, mobileLan]);
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.deepEqual(applied, [lan, mobileLan, publicPath]);
});
