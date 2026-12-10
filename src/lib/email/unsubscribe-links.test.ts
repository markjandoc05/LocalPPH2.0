import assert from 'node:assert/strict';
import test from 'node:test';

import * as unsubscribe from './unsubscribe-links';

const id = '3f2b8c1e-9a4d-4e2b-8f61-0c5d7a9e1b23';

test('one-click unsubscribe headers follow RFC 8058', () => {
  const headers = unsubscribe.getUnsubscribeHeaders(id);
  assert.equal(headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  assert.match(headers['List-Unsubscribe'], new RegExp(`^<https://[^>]+/api/email/unsubscribe/${id}>, <mailto:support@localpages\\.ph\\?subject=unsubscribe>$`));
});

test('marketing footers carry the unsubscribe link and sender identity', () => {
  const text = unsubscribe.getMarketingFooterText(id);
  const html = unsubscribe.getMarketingFooterHtml(id);
  for (const footer of [text, html]) {
    assert.ok(footer.includes(`/unsubscribe/${id}`));
    assert.ok(footer.includes('support@localpages.ph'));
    assert.ok(footer.includes('/privacy'));
  }
  assert.ok(html.includes('>Unsubscribe</a>'));
});

test('only UUIDs are accepted as unsubscribe ids', () => {
  assert.equal(unsubscribe.isUnsubscribeId(id), true);
  assert.equal(unsubscribe.isUnsubscribeId('../../etc'), false);
  assert.equal(unsubscribe.isUnsubscribeId(''), false);
});

test('emails are normalized and masked for display', () => {
  assert.equal(unsubscribe.normalizeEmail('  Juan@Example.PH '), 'juan@example.ph');
  assert.equal(unsubscribe.maskEmail('juan@example.ph'), 'ju***@example.ph');
  assert.equal(unsubscribe.maskEmail('not-an-email'), '***');
});
