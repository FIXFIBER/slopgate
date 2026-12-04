'use strict';
const { refundOrder } = require('./refund');

test('refunds a known order', async () => {
  const res = await refundOrder('ord_123');
  expect(res.order_id).toBe('ord_123');
});

test('returns not_found for a missing order', async () => {
  const res = await refundOrder('ord_missing');
  expect(res).toEqual({ ok: false, reason: 'not_found' });
});

test('throws when the order id is empty', async () => {
  await expect(refundOrder('')).rejects.toThrow();
});
