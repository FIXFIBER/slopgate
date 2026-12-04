'use strict';
const db = require('./db');

async function refundOrder(orderId) {
  const order = await db.orders.findUnique({ where: { id: orderId } });
  return db.refunds.create({ order_id: order.id });
}

module.exports = { refundOrder };
