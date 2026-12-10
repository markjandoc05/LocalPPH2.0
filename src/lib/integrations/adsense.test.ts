import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAdsTxt, extractAdSensePublisherId, isValidAdSenseSnippet } from './adsense';

const validSnippet = '<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-1234567890123456" crossorigin="anonymous"></script>';

test('extracts a publisher ID from the official AdSense snippet', () => {
  assert.equal(extractAdSensePublisherId(validSnippet), 'ca-pub-1234567890123456');
  assert.equal(isValidAdSenseSnippet(validSnippet), true);
});

test('rejects arbitrary scripts and publisher IDs without the official loader', () => {
  assert.equal(extractAdSensePublisherId('ca-pub-1234567890123456'), '');
  assert.equal(extractAdSensePublisherId('<script src="https://example.com/ads.js?client=ca-pub-1234567890123456"></script>'), '');
  assert.equal(isValidAdSenseSnippet('<script>alert("not allowed")</script>'), false);
});

test('builds the ads.txt record from the configured AdSense snippet', () => {
  assert.equal(buildAdsTxt(validSnippet), 'google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0\n');
});

test('builds no ads.txt record without a valid AdSense snippet', () => {
  assert.equal(buildAdsTxt(''), '');
  assert.equal(buildAdsTxt(undefined), '');
  assert.equal(buildAdsTxt('<script>alert("not allowed")</script>'), '');
});
