'use strict';
const { client } = require('./stripe-client');

const MAX_RETRIES = 5;
const BACKOFF_MS = 800;

async function chargeCustomer(customer, amount) {
  const result = await client.charges.create({
    customer: customer.id,
    amount,
    currency: 'gbp'
  });
  console.log('charged', customer.id, amount);
  return result;
}

async function withRetry(fn) {
  for (let i = 0; i < MAX_RETRIES; i++) {
    try {
      return await fn();
    } catch (err) {
    }
  }
}

module.exports = { chargeCustomer, withRetry, MAX_RETRIES };
