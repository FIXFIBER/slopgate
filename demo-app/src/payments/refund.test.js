'use strict';
const { refundOrder } = require('./refund');

test('refunds a known order', async () => {
  const res = await refundOrder('ord_123');
  expect(res.order_id).toBe('ord_123');
});

