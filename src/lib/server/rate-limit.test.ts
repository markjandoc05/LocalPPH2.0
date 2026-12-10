import assert from 'node:assert/strict';
import test from 'node:test';
import { consumeRateLimit, getRequestClientIp } from './rate-limit';

test('rate limit blocks requests above the fixed-window allowance and then resets', () => {
  const key = `test-${Math.random()}`;

  assert.equal(consumeRateLimit(key, 2, 1_000, 100).allowed, true);
  assert.equal(consumeRateLimit(key, 2, 1_000, 200).allowed, true);
  assert.equal(consumeRateLimit(key, 2, 1_000, 300).allowed, false);
  assert.equal(consumeRateLimit(key, 2, 1_000, 1_101).allowed, true);
});

const requestWith = (headers: Record<string, string>) =>
  new Request('https://localpages.ph/api/public/data', { headers });

test('client IP prefers the proxy-set X-Real-Ip', () => {
  const request = requestWith({
    'x-real-ip': '198.51.100.7',
    'x-forwarded-for': '203.0.113.10, 198.51.100.7',
  });

  assert.equal(getRequestClientIp(request, ''), '198.51.100.7');
});

test('client IP uses the proxy-appended last X-Forwarded-For entry, not the spoofable first one', () => {
  const request = requestWith({ 'x-forwarded-for': '203.0.113.10, 198.51.100.7' });

  assert.equal(getRequestClientIp(request, ''), '198.51.100.7');
});

test('client IP ignores a client-sent CF-Connecting-IP unless configured', () => {
  const request = requestWith({ 'cf-connecting-ip': '203.0.113.99', 'x-real-ip': '198.51.100.7' });

  assert.equal(getRequestClientIp(request, ''), '198.51.100.7');
  assert.equal(getRequestClientIp(request, 'CF-Connecting-IP'), '203.0.113.99');
});
